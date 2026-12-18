// Storage collector: lsblk + /sys/block stats + model-file detection.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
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

function ioStats(sysName: string): { rSector: number; wSector: number } | null {
  try {
    const f = readFileSync(`/sys/block/${sysName}/stat`, "utf8").trim().split(/\s+/);
    return { rSector: Number(f[0]), wSector: Number(f[8]) };
  } catch {
    return null;
  }
}

function nvmeTempMbSys(name: string): number | null {
  // NVMe composite temperature via hwmon symlink
  try {
    const p = `/sys/class/block/${name}/device/hwmon`;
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
      const dt = (now - prev.at) / 1000;
      readMBs = Math.max(0, Math.round(((io.rSector - prev.rSector) * 512 / dt) / 1e6 * 10) / 10);
      writeMBs = Math.max(0, Math.round(((io.wSector - prev.wSector) * 512 / dt) / 1e6 * 10) / 10);
    }
    prevIo.set(sysName, { at: now, ...io! });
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
      tempC: sysName.startsWith("nvme") ? nvmeTempMbSys(sysName) : null,
      holdsModel: holds.has(sysName),
    });
  }
  return out;
}