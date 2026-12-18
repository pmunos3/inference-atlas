// GPU collector: NVIDIA via nvidia-smi, AMD via sysfs, Intel degrades gracefully.
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import type { GpuInfo } from "../types";

const NVMI_QUERY = [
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
].join(",");

function nvidiaGpus(): GpuInfo[] {
  try {
    const out = execFileSync("nvidia-smi", [`--query-gpu=${NVMI_QUERY}`, "--format=csv,noheader,nounits"], {
      encoding: "utf8",
      timeout: 5000,
      stdio: ["ignore", "pipe", "ignore"],
    });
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
        return {
          index: num(f[0]) ?? 0,
          vendor: "nvidia" as const,
          name: f[1] ?? "NVIDIA GPU",
          vramTotalMb: num(f[2]),
          vramUsedMb: num(f[3]),
          utilPct: num(f[4]),
          tempC: num(f[5]),
          powerDrawW: num(f[6]),
          powerLimitW: num(f[7]),
          pcieGen: num(f[8]),
          pcieWidth: num(f[9]),
        };
      });
  } catch {
    return [];
  }
}

function amdGpus(): GpuInfo[] {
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
      });
    }
  } catch {
    // ignore
  }
  return out;
}

export async function collectGpus(): Promise<GpuInfo[]> {
  const nv = nvidiaGpus();
  if (nv.length > 0) return nv;
  return amdGpus();
}