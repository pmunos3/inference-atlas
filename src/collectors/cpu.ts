// CPU collector: /proc/cpuinfo, /proc/stat deltas, hwmon temperature, RAPL package power.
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

// --- CPU package power via RAPL (powercap) ---------------------------------
// energy_uj is a wrapping microjoule counter, root-owned 0400 by default;
// share/99-inference-atlas-rapl.rules makes it world-readable so the unprivileged
// service can sample it (absent rule / no powercap -> null -> UI shows a dash).
// Power is not exposed directly: read the counter, wait a short window, read
// again, and divide. The window is deliberately far shorter than the counter
// period at max TDP (b550 package-0: 65.5 J range; a 76 W PPT part consumes
// ~23 J in 300 ms), so at most one wrap occurs per window and the range-based
// correction below is always exact. Only zones named "package*" are summed:
// sub-domains (core/uncore) and platform domains (psys on the Intel hub) would
// double-count or under-report.

const RAPL_WINDOW_MS = 300;

export type RaplSample = { energyUj: number; rangeUj: number };

/** Wrap-corrected counter delta -> watts. null when the sample pair is unusable. */
export function raplDeltaWatts(prev: RaplSample, cur: RaplSample, dtMs: number): number | null {
  if (!(dtMs > 50) || dtMs > 5000) return null; // window too short to trust / stale pair
  if (!(cur.rangeUj > 0)) return null; // unknown counter width: cannot correct wraps
  let d = cur.energyUj - prev.energyUj;
  if (d < 0) d += cur.rangeUj; // counter wrapped once mid-window
  if (d < 0 || d > cur.rangeUj) return null; // negative after correction / more than one period
  return d / (1000 * dtMs); // uJ over ms -> W
}

/** True for RAPL package domains ("package-0"); false for core/uncore/psys/dram. */
export function isPackageZoneName(name: string): boolean {
  return /^package/i.test(name.trim());
}

function readRaplZones(): Map<string, RaplSample> | null {
  const out = new Map<string, RaplSample>();
  let entries: string[];
  try {
    entries = readdirSync("/sys/class/powercap");
  } catch {
    return null; // no powercap subsystem at all
  }
  for (const entry of entries) {
    if (!/^intel-rapl:\d+$/.test(entry)) continue; // package-level zones only
    const dir = `/sys/class/powercap/${entry}`;
    try {
      const name = readFileSync(`${dir}/name`, "utf8").trim();
      if (!isPackageZoneName(name)) continue;
      const rawE = readFileSync(`${dir}/energy_uj`, "utf8").trim();
      const rawR = readFileSync(`${dir}/max_energy_range_uj`, "utf8").trim();
      if (!/^\d+$/.test(rawE)) continue; // unreadable (permissions) or malformed
      const energyUj = Number(rawE);
      const rangeUj = /^\d+$/.test(rawR) ? Number(rawR) : 0;
      out.set(dir, { energyUj, rangeUj });
    } catch {
      // zone unreadable or vanished between polls -> skip it
    }
  }
  return out;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function cpuPowerW(): Promise<number | null> {
  const t0 = Date.now();
  const first = readRaplZones();
  if (!first || first.size === 0) return null;
  await sleep(RAPL_WINDOW_MS);
  const second = readRaplZones();
  const dtMs = Date.now() - t0;
  if (!second || second.size === 0) return null;
  let watts = 0;
  let counted = 0;
  for (const [path, cur] of second) {
    const prev = first.get(path);
    if (!prev) continue;
    const w = raplDeltaWatts(prev, cur, dtMs);
    if (w !== null) {
      watts += w;
      counted++;
    }
  }
  if (counted === 0) return null;
  return Math.round(watts * 10) / 10;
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
    powerW: await cpuPowerW(),
  };
}