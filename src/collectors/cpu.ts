// CPU collector: /proc/cpuinfo, /proc/stat deltas, hwmon temperature.
import { readFileSync, existsSync, readdirSync } from "node:fs";
import type { CpuInfo, CoreLoad } from "../types";

let prevStat: number[] | null = null;

function readProcStat(): number[] | null {
  try {
    const line = readFileSync("/proc/stat", "utf8").split("\n")[0];
    const f = line.trim().split(/\s+/).slice(1).map(Number);
    return f.every((n) => !Number.isNaN(n)) ? f : null;
  } catch {
    return null;
  }
}

function perCoreStat(): number[][] {
  const out: number[][] = [];
  try {
    for (const line of readFileSync("/proc/stat", "utf8").split("\n")) {
      const m = line.match(/^cpu(\d+)\s+(.*)$/);
      if (m) out.push(m[2].trim().split(/\s+/).map(Number));
    }
  } catch {
    // ignore
  }
  return out;
}

let prevCore: number[][] = [];

function pctFromDelta(prev: number[], cur: number[]): number | null {
  if (!prev || prev.length < 4) return null;
  const dTotal = cur.slice(0, 8).reduce((a, b, i) => a + (b - (prev[i] ?? 0)), 0);
  const dIdle = cur[3] + (cur[4] ?? 0) - (prev[3] + (prev[4] ?? 0));
  if (dTotal <= 0) return 0;
  return Math.round((100 * (dTotal - dIdle)) / dTotal);
}

function cpuModel(): string {
  try {
    const m = readFileSync("/proc/cpuinfo", "utf8").match(/model name\s*:\s*(.+)/);
    if (m) return m[1].trim();
  } catch {
    // ignore
  }
  return "Unknown CPU";
}

function coreCounts(): { cores: number; threads: number } {
  try {
    const txt = readFileSync("/proc/cpuinfo", "utf8");
    const threads = (txt.match(/^processor\s*:/gm) ?? []).length;
    const cores = new Set(txt.match(/^core id\s*:\s*(\d+)/gm)?.map((s) => s.trim())).size || threads;
    return { cores: Math.min(cores, threads) || threads, threads };
  } catch {
    return { cores: 0, threads: 0 };
  }
}

function cpuClockMHz(): number | null {
  try {
    const dir = "/sys/devices/system/cpu/cpu0/cpufreq";
    if (existsSync(`${dir}/scaling_cur_freq`)) {
      return Math.round(Number(readFileSync(`${dir}/scaling_cur_freq`, "utf8").trim()) / 1000);
    }
  } catch {
    // ignore
  }
  return null;
}

function cpuTempC(): number | null {
  // k10temp for AMD, coretemp for Intel
  try {
    for (const hw of readdirSync("/sys/class/hwmon")) {
      const namePath = `/sys/class/hwmon/${hw}/name`;
      if (!existsSync(namePath)) continue;
      const name = readFileSync(namePath, "utf8").trim();
      if (name === "k10temp" || name === "coretemp") {
        const t = readFileSync(`/sys/class/hwmon/${hw}/temp1_input`, "utf8").trim();
        const v = Number(t) / 1000;
        if (!Number.isNaN(v)) return Math.round(v * 10) / 10;
      }
    }
  } catch {
    // ignore
  }
  return null;
}

export async function collectCpu(): Promise<CpuInfo> {
  const { cores, threads } = coreCounts();
  const total = readProcStat();
  const coresNow = perCoreStat();
  let loadPct: number | null = null;
  let perCore: CoreLoad[] = [];
  if (total && prevStat) loadPct = pctFromDelta(prevStat, total);
  if (coresNow.length > 0 && prevCore.length === coresNow.length) {
    perCore = coresNow.map((cur, i) => ({ idx: i, pct: pctFromDelta(prevCore[i], cur) ?? 0 }));
  } else {
    perCore = coresNow.map((_, i) => ({ idx: i, pct: 0 }));
  }
  prevStat = total;
  prevCore = coresNow;
  return {
    model: cpuModel(),
    cores,
    threads,
    loadPct,
    perCore,
    clockMHz: cpuClockMHz(),
    tempC: cpuTempC(),
  };
}