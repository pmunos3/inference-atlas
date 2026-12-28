// GPU collector: NVIDIA via nvidia-smi, AMD via sysfs, Intel degrades gracefully.
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import type { GpuInfo, GpuRole } from "../types";

export const NVMI_QUERY = [
  "index",
  "name",
  "memory.total",
  "memory.used",
  "utilization.gpu",
  "temperature.gpu",
  "power.draw",
  "power.limit",
  "pcie.link.gen.current",
  "pcie.link.width.current",
  "pcie.link.width.max",
  "display_active",
].join(",");

// Workstation/display-class chips that are never the LLM workload even when
// display_active is unknown (headless X config, missing field, AMD/Intel).
const DISPLAY_NAME_RE = /\b(quadro|rtx a\d|radeon pro|uhd|hd graphics|iris|vega)\b|\bt\d{3}\b/i;

// AMD PCI device ids whose ASIC predates HIP — never an LLM workload, even
// headless. Identity is a hardware id, not a marketing string: "Radeon RX
// 550" matches no display-class regex but is Polaris 12 (0x699f), the b550
// display card. Mirrors inference-atlas-probe's _EXCLUDED_DEVICE_IDS
// (github.com/pmunos3/inference-atlas-probe, src/inference_atlas/amd.py);
// keep the two lists in sync when ROCm drops/adds families.
const AMD_DISPLAY_CLASS_DEVICE_IDS = new Set([
  "67df", // Polaris 10 (RX 480/580)
  "67ef", // Polaris 11 (RX 460/560)
  "699f", // Polaris 12 (RX 540/550) — b550's display card
  "6981", // WX 3200 (Polaris 12)
  "67b0", "67b1", // Hawaii
  "6939", "6938", // Tonga
  "7300", // Fiji
]);

/** Read a sysfs numeric file; null when missing/unreadable/non-numeric. */
function readSysfsNumber(path: string): number | null {
  try {
    const n = Number(readFileSync(path, "utf8").trim());
    return Number.isFinite(n) ? n : null;
  } catch {
    return null;
  }
}

/** hwmon unit conversions (mirrors inference-atlas-probe). Exported for tests. */
export function milliCelsiusToCelsius(milliC: number): number {
  return Math.round(milliC) / 1000;
}
export function microWattsToWatts(microW: number): number {
  return Math.round(microW) / 1e6;
}

/** Classify a GPU: display-driving or display-class name => "display", else "inference".
 *  pciDeviceId (hex, no 0x) wins over the name regex for AMD: hardware identity,
 *  not marketing strings (see AMD_DISPLAY_CLASS_DEVICE_IDS). */
export function gpuRole(
  name: string,
  displayActive: boolean | null,
  extraDisplayNames: string[] = [],
  pciDeviceId: string | null = null,
): GpuRole {
  if (displayActive === true) return "display";
  if (pciDeviceId !== null && AMD_DISPLAY_CLASS_DEVICE_IDS.has(pciDeviceId.toLowerCase().replace(/^0x/, ""))) return "display";
  const lower = name.toLowerCase();
  if (extraDisplayNames.some((p) => p.length > 0 && lower.includes(p.toLowerCase()))) return "display";
  if (DISPLAY_NAME_RE.test(name)) return "display";
  return "inference";
}

/** Parse nvidia-smi CSV output into GpuInfo rows (shared with the remote collector). */
export function parseNvidiaSmi(out: string, extraDisplayNames: string[] = [], host: string | null = null): GpuInfo[] {
  return out
    .trim()
    .split("\n")
    .filter((l) => l.length > 0)
    .map((line) => {
      const f = line.split(",").map((s) => s.trim());
      const num = (s: string) => {
        const n = Number(s);
        return Number.isFinite(n) && s !== "[N/A]" && s !== "[Not Supported]" ? n : null;
      };
      const displayActive = f[11] === undefined ? null : f[11].toLowerCase() === "enabled";
      const name = f[1] ?? "NVIDIA GPU";
      return {
        index: num(f[0]) ?? 0,
        vendor: "nvidia" as const,
        name,
        vramTotalMb: num(f[2]),
        vramUsedMb: num(f[3]),
        utilPct: num(f[4]),
        tempC: num(f[5]),
        powerDrawW: num(f[6]),
        powerLimitW: num(f[7]),
        pcieGen: num(f[8]),
        // capability (max) drives the PCIe label; current idles down to x1
        pcieWidth: num(f[10]) ?? num(f[9]),
        displayActive,
        role: gpuRole(name, displayActive, extraDisplayNames),
        host,
      };
    });
}

function nvidiaGpus(extraDisplayNames: string[] = []): GpuInfo[] {
  try {
    const out = execFileSync("nvidia-smi", [`--query-gpu=${NVMI_QUERY}`, "--format=csv,noheader,nounits"], {
      encoding: "utf8",
      timeout: 5000,
      stdio: ["ignore", "pipe", "ignore"],
    });
    return parseNvidiaSmi(out, extraDisplayNames);
  } catch {
    return [];
  }
}

/** True when any connector of this DRM card reports a connected monitor.
 *  sysfs truth beats the name regex for "is this the display GPU".
 *  Returns null when the card has NO connector entries at all (state
 *  genuinely unknown); false only when connectors exist and none is
 *  connected. Downstream gpuRole treats both identically (only `true`
 *  short-circuits), but the UI can distinguish unknown from no. */
function cardHasConnectedDisplay(cardNum: string): boolean | null {
  try {
    let seen = 0;
    for (const entry of readdirSync(`/sys/class/drm`)) {
      if (!entry.startsWith(`card${cardNum}-`)) continue;
      seen++;
      try {
        if (readFileSync(`/sys/class/drm/${entry}/status`, "utf8").trim() === "connected") return true;
      } catch {
        continue; // no status file on this connector
      }
    }
    return seen > 0 ? false : null;
  } catch {
    return null; // card dir unreadable — unknown
  }
}

/** First hwmon dir under the card's device (amdgpu exposes device/hwmon/hwmonN). */
function hwmonDir(devPath: string): string | null {
  try {
    for (const e of readdirSync(`${devPath}/hwmon`)) {
      if (e.startsWith("hwmon")) return `${devPath}/hwmon/${e}`;
    }
  } catch {
    // fall through
  }
  return null;
}

function amdGpus(extraDisplayNames: string[] = []): GpuInfo[] {
  const out: GpuInfo[] = [];
  try {
    for (const card of readdirSync("/sys/class/drm")) {
      const m = card.match(/^card(\d+)$/);
      if (!m) continue;
      const dev = `/sys/class/drm/card${m[1]}/device`;
      if (!existsSync(`${dev}/mem_info_vram_total`)) continue; // not amdgpu
      const read = (p: string): number | null => readSysfsNumber(`${dev}/${p}`);
      const total = read("mem_info_vram_total");
      const used = read("mem_info_vram_used");
      let name = "AMD GPU";
      try {
        name = readFileSync(`${dev}/product_name`, "utf8").trim();
      } catch {
        // product_name may not exist; keep generic
      }
      // PCI device id (hex, no 0x) — hardware identity for role classification.
      let pciDeviceId: string | null = null;
      try {
        pciDeviceId = readFileSync(`${dev}/device`, "utf8").trim().replace(/^0x/i, "").toLowerCase();
      } catch {
        // unreadable — fall back to name-based classification
      }
      // hwmon temp/power (mirrors inference-atlas-probe: temp1_input is
      // milli-C, power1_average preferred else power1_input in microwatts).
      const hw = hwmonDir(dev);
      const tempRaw = hw ? readSysfsNumber(`${hw}/temp1_input`) : null;
      const powerRaw = (hw && readSysfsNumber(`${hw}/power1_average`)) ?? (hw ? readSysfsNumber(`${hw}/power1_input`) : null);
      const displayActive = cardHasConnectedDisplay(m[1]);
      out.push({
        index: Number(m[1]),
        vendor: "amd",
        name,
        vramTotalMb: total !== null ? Math.round(total / 1024 / 1024) : null,
        vramUsedMb: used !== null ? Math.round(used / 1024 / 1024) : null,
        utilPct: read("gpu_busy_percent"),
        tempC: tempRaw !== null ? milliCelsiusToCelsius(tempRaw) : null,
        powerDrawW: powerRaw !== null ? microWattsToWatts(powerRaw) : null,
        powerLimitW: null,
        pcieGen: null,
        pcieWidth: null,
        displayActive,
        role: gpuRole(name, displayActive, extraDisplayNames, pciDeviceId),
      });
    }
  } catch {
    // ignore
  }
  return out;
}

export async function collectGpus(extraDisplayNames: string[] = []): Promise<GpuInfo[]> {
  // Mixed-vendor hosts: report BOTH vendors. The old early-return on any
  // NVIDIA GPU hid the AMD display card on hosts like b550 (3x RTX 3060 +
  // RX 550 LP driving the monitor).
  const nv = nvidiaGpus(extraDisplayNames);
  const amd = amdGpus(extraDisplayNames);
  return [...nv, ...amd];
}