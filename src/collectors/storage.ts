// Storage collector: lsblk + /sys/block stats + model-file detection.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import type { DiskInfo } from "../types";

interface LsblkRow {
  name: string;
  size: number;
  type: string;
  model: string;
  mountpoint: string;
  tran: string;
}

let prevIo: Map<string, { at: number; rSector: number; wSector: number }> = new Map();

function lsblkRows(): LsblkRow[] {
  try {
    const out = execFileSync(
      "lsblk",
      ["-b", "-o", "NAME,SIZE,TYPE,MODEL,MOUNTPOINT,TRAN", "-J", "-p"],
      { encoding: "utf8", timeout: 5000, stdio: ["ignore", "pipe", "ignore"] },
    );
    const j = JSON.parse(out);
    const rows: LsblkRow[] = [];
    const walk = (n: any) => {
      if (n.type === "disk" || n.type === "part") {
        rows.push({
          name: String(n.kname ?? n.name ?? ""),
          size: Number(n.size ?? 0),
          type: String(n.type ?? ""),
          model: String(n.model ?? "").trim(),
          mountpoint: String(n.mountpoint ?? "").trim(),
          tran: String(n.tran ?? "").trim(),
        });
      }
      for (const c of n.children ?? []) walk(c);
    };
    for (const d of j.blockdevices ?? []) walk(d);
    // inherit mountpoints from partitions up to their parent disk
    const partMounts = new Map<string, string>();
    for (const r of rows) {
      if (r.type === "part" && r.mountpoint) {
        const base = r.name.split("/").pop() ?? r.name;
        const disk = base.replace(/p?\d+$/, "");
        if (!partMounts.has(disk)) partMounts.set(disk, r.mountpoint);
      }
    }
    for (const r of rows) {
      if (r.type === "disk" && !r.mountpoint) {
        const disk = r.name.split("/").pop() ?? "";
        const mp = partMounts.get(disk);
        if (mp) r.mountpoint = mp;
      }
    }
    return rows;
  } catch {
    return [];
  }
}

const DEFAULT_BLOCK_ROOT = "/sys/block";
const DEFAULT_CLASS_BLOCK_ROOT = "/sys/class/block";
const DEFAULT_HWMON_ROOT = "/sys/class/hwmon";

/** Read sector counters for one block device. Roots injectable for tests.
 *  /sys/block/X/stat mirrors /proc/diskstats (0-indexed):
 *    f[0] = reads completed (OP COUNT),  f[2] = sectors read,
 *    f[6] = sectors written,             f[8] = I/Os in progress (gauge).
 *  v0.6.6 fix: was f[0]/f[8] — op count + gauge made writeMBs ~0 always and
 *  undercounted readMBs by sectors-per-op (proven with 200 MiB O_DIRECT delta
 *  test on nvme0n1, 2026-12-29: f[2]/f[6] track data volume exactly). */
export function ioStats(sysName: string, blockRoot: string = DEFAULT_BLOCK_ROOT): { rSector: number; wSector: number } | null {
  try {
    const f = readFileSync(`${blockRoot}/${sysName}/stat`, "utf8").trim().split(/\s+/);
    if (f.length < 7) return null;
    const rSector = Number(f[2]);
    const wSector = Number(f[6]);
    if (!Number.isFinite(rSector) || !Number.isFinite(wSector)) return null;
    return { rSector, wSector };
  } catch {
    return null;
  }
}

/** Sector delta -> MB/s (512 B sectors, 1e6 B/MB, 0.1 precision, clamped >= 0). */
export function sectorDeltaMBs(prevSectors: number, curSectors: number, dtMs: number): number | null {
  if (!(dtMs > 0)) return null;
  const delta = curSectors - prevSectors;
  if (!Number.isFinite(delta)) return null;
  if (delta < 0) return 0; // counter reset: this tick reads 0, baseline re-seeds
  return Math.round(((delta * 512) / (dtMs / 1000) / 1e6) * 10) / 10;
}

/** NVMe composite temp via /sys/class/hwmon: name=="nvme" entries only, mapped
 *  controller -> namespace (the hwmon `device` symlink resolves to
 *  .../nvme/nvmeX, so it serves every namespace nvmeXnY of that controller).
 *  temp1_input is milli-°C. This fleet exposes NO block-device hwmon dirs —
 *  the class-hwmon path is the only one that works here (v0.6.6 Bug 2). */
export function nvmeTempHwmonC(name: string, hwmonRoot: string = DEFAULT_HWMON_ROOT): number | null {
  const m = /^nvme(\d+)n\d+$/.exec(name);
  if (!m) return null;
  const controller = `nvme${m[1]}`;
  try {
    for (const hw of readdirSync(hwmonRoot)) {
      const dir = path.join(hwmonRoot, hw);
      let hwName = "";
      try { hwName = readFileSync(path.join(dir, "name"), "utf8").trim(); } catch { continue; }
      if (hwName !== "nvme") continue;
      let devReal = "";
      try { devReal = realpathSync(path.join(dir, "device")); } catch { continue; }
      if (path.basename(devReal) !== controller) continue;
      const t = path.join(dir, "temp1_input");
      if (!existsSync(t)) continue;
      const v = Number(readFileSync(t, "utf8").trim());
      if (Number.isFinite(v)) return Math.round(v / 1000);
    }
  } catch {
    // ignore
  }
  return null;
}

export function nvmeTempC(name: string, hwmonRoot: string = DEFAULT_HWMON_ROOT, classBlockRoot: string = DEFAULT_CLASS_BLOCK_ROOT): number | null {
  const viaClass = nvmeTempHwmonC(name, hwmonRoot);
  if (viaClass !== null) return viaClass;
  // Fallback for hardware that does expose hwmon under the block device.
  try {
    const p = `${classBlockRoot}/${name}/device/hwmon`;
    if (!existsSync(p)) return null;
    for (const hw of readdirSync(p)) {
      const t = `${p}/${hw}/temp1_input`;
      if (existsSync(t)) return Math.round(Number(readFileSync(t, "utf8").trim()) / 1000);
    }
  } catch {
    // ignore
  }
  return null;
}

function usedBytes(mountpoint: string): number | null {
  if (!mountpoint || !existsSync(mountpoint)) return null;
  try {
    const st = statSync(mountpoint);
    void st;
    const out = execFileSync("df", ["-B1", "--output=used,size", mountpoint], {
      encoding: "utf8",
      timeout: 3000,
      stdio: ["ignore", "pipe", "ignore"],
    });
    const lines = out.trim().split("\n").slice(1);
    if (lines.length === 0) return null;
    const [used, size] = lines[0].trim().split(/\s+/).map(Number);
    if (!Number.isFinite(used)) return null;
    void size;
    return used;
  } catch {
    return null;
  }
}

// Detect which disk holds model files by walking model dirs and matching mountpoints.
let modelDiskNames: Set<string> = new Set();
let modelScanAt = 0;

export function scanModelDisks(modelDirs: string[], ttlMs = 60_000): Set<string> {
  const now = Date.now();
  if (now - modelScanAt < ttlMs) return modelDiskNames;
  modelScanAt = now;
  const found = new Set<string>();
  const mounts: { mp: string; sysName: string }[] = [];
  for (const row of lsblkRows()) {
    if (row.mountpoint && row.type === "part") {
      // /dev/nvme1n1p1 -> nvme1n1 ; /dev/sda1 -> sda
      const sysName = path.basename(row.name).replace(/p?\d+$/, "");
      mounts.push({ mp: row.mountpoint, sysName });
    }
  }
  for (const dir of modelDirs) {
    const expanded = dir === "~" || dir.startsWith("~/") ? path.join(process.env.HOME ?? "", dir.slice(1)) : dir;
    if (!existsSync(expanded)) continue;
    let largestFile = "";
    let largestSize = 0;
    const walk = (d: string, depth: number) => {
      if (depth > 4) return;
      let entries: string[];
      try {
        entries = readdirSync(d);
      } catch {
        return;
      }
      for (const e of entries) {
        const full = path.join(d, e);
        let st;
        try {
          st = statSync(full);
        } catch {
          continue;
        }
        if (st.isDirectory()) walk(full, depth + 1);
        else if (st.size > largestSize) {
          largestSize = st.size;
          largestFile = full;
        }
      }
    };
    walk(expanded, 0);
    if (largestFile) {
      for (const m of mounts) {
        if (largestFile.startsWith(m.mp)) found.add(m.sysName);
      }
    }
  }
  modelDiskNames = found;
  return found;
}

export async function collectDisks(modelDirs: string[]): Promise<DiskInfo[]> {
  const holds = scanModelDisks(modelDirs);
  const rows = lsblkRows().filter((r) => {
    if (r.type !== "disk" || r.size <= 1 << 30) return false;
    const base = r.name.split("/").pop() ?? r.name; // lsblk -p gives /dev/zram0
    return !/^(zram|loop|ram|sr)\d*$/.test(base); // skip compressed/loop/optical
  });
  const now = Date.now();
  const out: DiskInfo[] = [];
  for (const row of rows) {
    const sysName = path.basename(row.name);
    const io = ioStats(sysName);
    let readMBs: number | null = null;
    let writeMBs: number | null = null;
    const prev = prevIo.get(sysName);
    if (io && prev && now > prev.at) {
      const dtMs = now - prev.at;
      readMBs = sectorDeltaMBs(prev.rSector, io.rSector, dtMs);
      writeMBs = sectorDeltaMBs(prev.wSector, io.wSector, dtMs);
    }
    // v0.6.6: null guard — the old unconditional `...io!` spread left
    // undefined baselines when a stat read failed, yielding NaN rates next tick.
    if (io) prevIo.set(sysName, { at: now, ...io });
    const mount = row.mountpoint || null;
    out.push({
      name: sysName,
      model: row.model || row.tran || sysName,
      transport: row.tran || (sysName.startsWith("nvme") ? "nvme" : "sata"),
      sizeBytes: row.size,
      mountpoint: mount,
      usedBytes: mount ? usedBytes(mount) : null,
      readMBs,
      writeMBs,
      tempC: sysName.startsWith("nvme") ? nvmeTempC(sysName) : null,
      holdsModel: holds.has(sysName),
    });
  }
  return out;
}