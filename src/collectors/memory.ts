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
    const opts = { encoding: "utf8", timeout: 5000, stdio: ["ignore", "pipe", "ignore"] } as const;
    let out: string;
    try {
      out = execFileSync("dmidecode", ["-t", "17"], opts);
    } catch {
      // dmidecode reads the SMBIOS table and needs root; fall back to
      // passwordless sudo when the operator has it configured.
      out = execFileSync("sudo", ["-n", "dmidecode", "-t", "17"], opts);
    }
    const dimms: DimmSlot[] = [];
    const seenLocators = new Map<string, number>();
    let cur: Partial<DimmSlot> | null = null;
    for (const line of out.split("\n")) {
      if (line.startsWith("Memory Device")) {
        if (cur) dimms.push(finalize(cur));
        cur = { slot: "DIMM ?", populated: false };
      } else if (cur) {
        const m = line.match(/^\s*([\w ()/]+?):\s*(.*)$/);
        if (m) {
          const [, k, v] = m;
          if (k === "Locator") {
            // some firmwares repeat Locator values across devices; make labels unique
            const lab = v.trim();
            const n = seenLocators.get(lab) ?? 0;
            seenLocators.set(lab, n + 1);
            cur.slot = n === 0 ? lab : `${lab} #${n + 1}`;
          }
          if (k === "Size" && !v.startsWith("No")) {
            cur.populated = true;
            const gm = v.match(/(\d+)\s*(\w+)/);
            if (gm) cur.sizeMb = /^G/i.test(gm[2]) ? Number(gm[1]) * 1024 : Number(gm[1]);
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
  // Firmware exports no per-DIMM usage counters; estimate each populated
  // module's share of system-wide usage proportionally to its capacity.
  const popTotalMb = dimms.reduce((s, d) => s + (d.populated && d.sizeMb ? d.sizeMb : 0), 0);
  // v0.6.5 F1: "used" = total − free − buffers − cache (free(1)/GNOME
  // semantics), matching the UI's used+cached bar. The old total−available
  // double-counted reclaimable cache against cachedKb (used+cached could
  // exceed total → clamped bar segment + self-contradicting stat line).
  // MemAvailable stays availableKb for the "avail" stat.
  const usedMb = Math.max(0, Math.round(((mi.MemTotal ?? 0) - (mi.MemFree ?? 0) - (mi.Buffers ?? 0) - (mi.Cached ?? 0) - (mi.SReclaimable ?? 0)) / 1024));
  for (const d of dimms) {
    d.usedMb = d.populated && d.sizeMb && popTotalMb > 0 ? Math.round(usedMb * (d.sizeMb / popTotalMb)) : null;
  }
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