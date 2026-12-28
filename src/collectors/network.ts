// Network collector: sysfs counters for PHYSICAL ethernet + wireless interfaces.
// v0.6.4 task 5 — "probe any ethernet / wireless connection available".
//
// Selection rule: an interface is included when it has a `wireless/` dir
// (wifi) or a `device/` symlink (physical NIC backing). That keeps lo,
// docker0, tailscale0, veth*, br-* and friends out without a name blocklist.
// Rates are counter deltas over the collection interval (same pattern as
// storage.ts); first sample and counter resets report null, never garbage.
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import type { NetworkIfaceInfo } from "../types";

const DEFAULT_ROOT = "/sys/class/net";

let prevCounters: Map<string, { at: number; rx: number; tx: number }> = new Map();

function readNum(p: string): number | null {
  try {
    const v = readFileSync(p, "utf8").trim();
    if (v === "") return null;
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  } catch {
    return null;
  }
}

function readStr(p: string): string | null {
  try {
    const v = readFileSync(p, "utf8").trim();
    return v === "" ? null : v;
  } catch {
    return null;
  }
}

/** Physical interface names under a sysfs net root, sorted. Injectable for tests. */
export function physicalIfaces(root: string = DEFAULT_ROOT): string[] {
  let names: string[];
  try {
    names = readdirSync(root);
  } catch {
    return [];
  }
  return names
    .filter((n) => {
      if (n === "lo") return false;
      const base = path.join(root, n);
      try {
        if (!statSync(base).isDirectory()) return false;
      } catch {
        return false;
      }
      return existsSync(path.join(base, "wireless")) || existsSync(path.join(base, "device"));
    })
    .sort();
}

/** Collect one NetworkIfaceInfo per physical interface. `root`/`nowMs` injectable for tests. */
export function collectNetwork(root: string = DEFAULT_ROOT, nowMs: number = Date.now()): NetworkIfaceInfo[] {
  const out: NetworkIfaceInfo[] = [];
  for (const name of physicalIfaces(root)) {
    const base = path.join(root, name);
    const st = path.join(base, "statistics");
    const rx = readNum(path.join(st, "rx_bytes"));
    const tx = readNum(path.join(st, "tx_bytes")); // sysfs name is tx_bytes (NOT transmit_bytes)
    const type: "eth" | "wifi" = existsSync(path.join(base, "wireless")) ? "wifi" : "eth";

    let rxMBs: number | null = null;
    let txMBs: number | null = null;
    const prev = prevCounters.get(name);
    if (rx != null && tx != null && prev && nowMs > prev.at) {
      // counter reset/wrap (delta < 0) => skip this tick's rate, keep counting
      if (rx >= prev.rx && tx >= prev.tx) {
        const dt = (nowMs - prev.at) / 1000;
        rxMBs = Math.round(((rx - prev.rx) / dt / 1e6) * 10) / 10;
        txMBs = Math.round(((tx - prev.tx) / dt / 1e6) * 10) / 10;
      }
    }
    if (rx != null && tx != null) prevCounters.set(name, { at: nowMs, rx, tx });

    const speed = readNum(path.join(base, "speed"));
    out.push({
      name,
      type,
      state: readStr(path.join(base, "operstate")) ?? "unknown",
      carrier: readNum(path.join(base, "carrier")) === 1,
      mac: readStr(path.join(base, "address")),
      speedMbps: speed != null && speed > 0 ? speed : null, // sysfs reports -1 when down/unknown
      rxBytes: rx,
      txBytes: tx,
      rxMBs,
      txMBs,
    });
  }
  // prune stale entries so a removed interface can't resurrect old baselines
  const live = new Set(out.map((n) => n.name));
  for (const k of [...prevCounters.keys()]) if (!live.has(k)) prevCounters.delete(k);
  return out;
}