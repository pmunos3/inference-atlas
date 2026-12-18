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

/** Classify a GPU: display-driving or display-class name => "display", else "inference". */
export function gpuRole(name: string, displayActive: boolean | null, extraDisplayNames: string[] = []): GpuRole {
  if (displayActive === true) return "display";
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

function amdGpus(extraDisplayNames: string[] = []): GpuInfo[] {
  const out: GpuInfo[] = [];
  try {
    for (const card of readdirSync("/sys/class/drm")) {
      const m = card.match(/^card(\d+)$/);
      if (!m) continue;
      const dev = `/sys/class/drm/card${m[1]}/device`;
      if (!existsSync(`${dev}/mem_info_vram_total`)) continue; // not amdgpu
      const read = (p: string): number | null => {
        try {
          const n = Number(readFileSync(`${dev}/${p}`, "utf8").trim());
          return Number.isFinite(n) ? n : null;
        } catch {
          return null;
        }
      };
      const total = read("mem_info_vram_total");
      const used = read("mem_info_vram_used");
      let name = "AMD GPU";
      try {
        name = readFileSync(`${dev}/product_name`, "utf8").trim();
      } catch {
        // product_name may not exist; keep generic
      }
      out.push({
        index: Number(m[1]),
        vendor: "amd",
        name,
        vramTotalMb: total !== null ? Math.round(total / 1024 / 1024) : null,
        vramUsedMb: used !== null ? Math.round(used / 1024 / 1024) : null,
        utilPct: read("gpu_busy_percent"),
        tempC: null,
        powerDrawW: null,
        powerLimitW: null,
        pcieGen: null,
        pcieWidth: null,
        displayActive: null,
        role: gpuRole(name, null, extraDisplayNames),
      });
    }
  } catch {
    // ignore
  }
  return out;
}

export async function collectGpus(extraDisplayNames: string[] = []): Promise<GpuInfo[]> {
  const nv = nvidiaGpus(extraDisplayNames);
  if (nv.length > 0) return nv;
  return amdGpus(extraDisplayNames);
}