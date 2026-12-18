// Memory collector: /proc/meminfo + optional dmidecode (privileged, cached).
import { execFileSync } from "node:child_process";
import type { DimmSlot, MemInfo } from "../types";

const DMIDECODE_TTL_MS = 10 * 60 * 1000;
let dimmCache: { at: number; dimms: DimmSlot[] } | null = null;

function meminfo(): Record<string, number> {
  const out: Record<string, number> = {};
  try {
    // sync read keeps the collector simple; /proc is instant
    const { readFileSync } = require("node:fs");
    for (const line of readFileSync("/proc/meminfo", "utf8").split("\n")) {
      const m = line.match(/^(\w+):\s+(\d+)/);
      if (m) out[m[1]] = Number(m[2]);
    }
  } catch {
    // ignore
  }
  return out;
}

function dmidecodeDimms(): DimmSlot[] {
  const now = Date.now();
  if (dimmCache && now - dimmCache.at < DMIDECODE_TTL_MS) return dimmCache.dimms;
  try {
    const out = execFileSync("dmidecode", ["-t", "17"], { encoding: "utf8", timeout: 5000, stdio: ["ignore", "pipe", "ignore"] });
    const dimms: DimmSlot[] = [];
    let cur: Partial<DimmSlot> | null = null;
    for (const line of out.split("\n")) {
      if (line.startsWith("Memory Device")) {
        if (cur) dimms.push(finalize(cur));
        cur = { slot: "DIMM ?", populated: false };
      } else if (cur) {
        const m = line.match(/^\s*([\w ()/]+?):\s*(.*)$/);
        if (m) {
          const [, k, v] = m;
          if (k === "Locator") cur.slot = v.trim();
          if (k === "Size" && !v.startsWith("No")) {
            cur.populated = true;
            const gm = v.match(/(\d+)\s*(\w+)/);
            if (gm) cur.sizeMb = gm[2] === "GB" ? Number(gm[1]) * 1024 : Number(gm[1]);
          }
          if (k === "Speed") {
            const sm = v.match(/(\d+)/);
            if (sm) cur.speedMts = Number(sm[1]);
          }
          if (k === "Type" && v !== "Unknown") cur.type = v.trim();
        }
      }
    }
    if (cur) dimms.push(finalize(cur));
    dimmCache = { at: now, dimms };
    return dimms;
  } catch {
    return []; // dmidecode missing or not root
  }
}

function finalize(d: Partial<DimmSlot>): DimmSlot {
  return {
    slot: d.slot ?? "DIMM ?",
    sizeMb: d.sizeMb ?? null,
    speedMts: d.speedMts ?? null,
    type: d.type ?? null,
    populated: Boolean(d.populated),
  };
}

export async function collectMem(): Promise<MemInfo> {
  const mi = meminfo();
  const dimms = dmidecodeDimms();
  return {
    totalKb: mi.MemTotal ?? 0,
    freeKb: mi.MemFree ?? 0,
    availableKb: mi.MemAvailable ?? 0,
    cachedKb: (mi.Cached ?? 0) + (mi.SReclaimable ?? 0),
    buffersKb: mi.Buffers ?? 0,
    swapTotalKb: mi.SwapTotal ?? 0,
    swapFreeKb: mi.SwapFree ?? 0,
    dimms,
    dimmSource: dimms.length > 0 ? "dmidecode" : "unavailable",
  };
}