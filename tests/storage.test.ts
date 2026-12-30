// Storage collector tests (v0.6.6 disk-activity fix): fake sysfs tree +
// live-tree guards. Pins the /sys/block stat field mapping (f[2] sectors_read
// / f[6] sectors_written — NOT f[0] op count / f[8] in-progress gauge) and the
// class-hwmon NVMe temp mapping (controller nvmeX -> namespaces nvmeXn*,
// temp1_input milli-°C / 1000). Pattern: tests/network.test.ts.
import { test, expect } from "bun:test";
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { ioStats, nvmeTempC, nvmeTempHwmonC, sectorDeltaMBs } from "../src/collectors/storage";

const ROOT = `/tmp/atlas-storage-test-${process.pid}`;

// 20-field /proc/diskstats-style line with DISTINCT values per index, so a
// wrong field index can never coincidentally pass.
function fakeStat(): string {
  return Array.from({ length: 20 }, (_, i) => 1000 + i * 100).join(" ");
}

function mkBlockDev(root: string, name: string, statLine: string): string {
  const base = path.join(root, name);
  mkdirSync(base, { recursive: true });
  writeFileSync(path.join(base, "stat"), statLine);
  return base;
}

test("ioStats reads sectors_read/sectors_written (f[2]/f[6]), ignores op count (f[0]) and gauge (f[8])", () => {
  rmSync(ROOT, { recursive: true, force: true });
  mkBlockDev(ROOT, "nvme0n1", fakeStat());
  const f = fakeStat().split(" ").map(Number);
  const io = ioStats("nvme0n1", ROOT)!;
  expect(io).not.toBeNull();
  expect(io.rSector).toBe(f[2]); // 1200 — sectors read
  expect(io.wSector).toBe(f[6]); // 1600 — sectors written
  // Discrimination vs the old buggy mapping: op count and gauge must NOT leak in.
  expect(io.rSector).not.toBe(f[0]);
  expect(io.wSector).not.toBe(f[8]);
  rmSync(ROOT, { recursive: true, force: true });
});

test("ioStats rejects short/garbage stat files and missing devices", () => {
  rmSync(ROOT, { recursive: true, force: true });
  mkBlockDev(ROOT, "short", "1 2 3 4 5 6"); // 6 fields < 7 needed
  expect(ioStats("short", ROOT)).toBeNull();
  mkBlockDev(ROOT, "garbage", "a b c d e f g h");
  expect(ioStats("garbage", ROOT)).toBeNull();
  expect(ioStats("nope", ROOT)).toBeNull(); // missing stat file
  rmSync(ROOT, { recursive: true, force: true });
});

test("sectorDeltaMBs: sector math, reset clamp, degenerate windows", () => {
  // 411,648 sectors (= 200 MiB + 128 KiB... exactly 210,763,776 B) over 1 s.
  // 210,763,776 / 1e6 = 210.763776 MB/s -> 210.8 at 0.1 precision.
  expect(sectorDeltaMBs(0, 411648, 1000)).toBe(210.8);
  // 1 MiB over 2 s = 0.5 MB/s
  expect(sectorDeltaMBs(1000, 3048, 2000)).toBe(0.5);
  // Counter reset (delta < 0) -> 0 this tick, never negative garbage.
  expect(sectorDeltaMBs(5000, 100, 1000)).toBe(0);
  // Degenerate windows -> null (caller keeps null rates).
  expect(sectorDeltaMBs(0, 100, 0)).toBeNull();
  expect(sectorDeltaMBs(0, 100, -5)).toBeNull();
});

// hwmon fake tree: ROOT/hwmon/hwmonN/{name,temp1_input,device->symlink}
// with device symlinks resolving to dirs whose basename is the controller.
function mkHwmon(root: string, entry: string, hwName: string, milliC: number, controllerPath: string): void {
  const dir = path.join(root, entry);
  mkdirSync(dir, { recursive: true });
  mkdirSync(path.dirname(controllerPath), { recursive: true });
  mkdirSync(controllerPath, { recursive: true });
  writeFileSync(path.join(dir, "name"), `${hwName}\n`);
  writeFileSync(path.join(dir, "temp1_input"), String(milliC));
  symlinkSync(controllerPath, path.join(dir, "device"));
}

test("nvmeTempHwmonC maps controller hwmon -> namespaces with /1000 scaling", () => {
  rmSync(ROOT, { recursive: true, force: true });
  const hw = path.join(ROOT, "hwmon");
  mkHwmon(hw, "hwmon1", "nvme", 36850, path.join(ROOT, "devices", "pci0", "nvme", "nvme0"));
  mkHwmon(hw, "hwmon2", "nvme", 62850, path.join(ROOT, "devices", "pci1", "nvme", "nvme1"));
  // Decoy: right controller symlink, wrong sensor name -> must be skipped.
  mkHwmon(hw, "hwmon3", "k10temp", 99999, path.join(ROOT, "devices", "pci0", "nvme", "nvme0"));
  // Decoy: nvme-named but device resolves to a non-nvme controller.
  mkHwmon(hw, "hwmon4", "nvme", 11111, path.join(ROOT, "devices", "usb", "sda"));

  expect(nvmeTempHwmonC("nvme0n1", hw)).toBe(37); // 36.85 -> 37
  expect(nvmeTempHwmonC("nvme0n2", hw)).toBe(37); // any namespace of the controller
  expect(nvmeTempHwmonC("nvme1n1", hw)).toBe(63); // 62.85 -> 63
  expect(nvmeTempHwmonC("sda", hw)).toBeNull(); // non-nvme name
  expect(nvmeTempHwmonC("nvme9n1", hw)).toBeNull(); // no matching controller
  expect(nvmeTempHwmonC("nvme0n1", path.join(ROOT, "absent"))).toBeNull();
  rmSync(ROOT, { recursive: true, force: true });
});

test("nvmeTempC prefers class hwmon, falls back to block-device hwmon path", () => {
  rmSync(ROOT, { recursive: true, force: true });
  const hw = path.join(ROOT, "hwmon");
  mkHwmon(hw, "hwmon1", "nvme", 36850, path.join(ROOT, "devices", "pci0", "nvme", "nvme0"));
  // Class hwmon wins over a conflicting block-device probe.
  const cb = path.join(ROOT, "class-block");
  const bdHw = path.join(cb, "nvme0n1", "device", "hwmon", "hwmon0");
  mkdirSync(bdHw, { recursive: true });
  writeFileSync(path.join(bdHw, "temp1_input"), "99000");
  expect(nvmeTempC("nvme0n1", hw, cb)).toBe(37);
  // No class-hwmon entry -> block-device fallback serves the temp.
  mkBlockDev(ROOT, "nvme5n1", fakeStat());
  const cb5 = path.join(ROOT, "cb5");
  const bd5 = path.join(cb5, "nvme5n1", "device", "hwmon", "hwmon0");
  mkdirSync(bd5, { recursive: true });
  writeFileSync(path.join(bd5, "temp1_input"), "45123");
  expect(nvmeTempC("nvme5n1", path.join(ROOT, "absent-hwmon"), cb5)).toBe(45);
  // Neither path -> null.
  expect(nvmeTempC("nvme5n1", path.join(ROOT, "absent-hwmon"), path.join(ROOT, "absent-cb"))).toBeNull();
  rmSync(ROOT, { recursive: true, force: true });
});

test("real /sys/block tree: every stat file parses through ioStats (guards field indices)", () => {
  // Fake-tree tests can't catch a wrong stat FILE or FIELD INDEX because the
  // fixture writes whatever the code reads. This hits the live tree; trivially
  // passes on hosts with no block devices.
  let names: string[] = [];
  try {
    names = readdirSync("/sys/block");
  } catch {
    return;
  }
  let checked = 0;
  for (const n of names) {
    if (!existsSync(`/sys/block/${n}/stat`)) continue;
    const io = ioStats(n);
    expect(io, `${n} stat parses`).not.toBeNull();
    expect(Number.isFinite(io!.rSector), `${n} rSector finite`).toBe(true);
    expect(Number.isFinite(io!.wSector), `${n} wSector finite`).toBe(true);
    expect(io!.rSector).toBeGreaterThanOrEqual(0);
    expect(io!.wSector).toBeGreaterThanOrEqual(0);
    checked++;
  }
  // Sanity: on any real Linux host with disks, we must have checked something.
  if (names.length > 0) expect(checked).toBeGreaterThan(0);
});

test("real hwmon tree: every nvme sensor yields a plausible temp for its namespaces", () => {
  // Guards the v0.6.6 Bug-2 fix against the live tree (b550: hwmon1/hwmon2
  // name=nvme). Trivially passes on hosts with no nvme hwmon entries.
  let entries: string[] = [];
  try {
    entries = readdirSync("/sys/class/hwmon");
  } catch {
    return;
  }
  for (const e of entries) {
    let hwName = "";
    try {
      hwName = readFileSync(`/sys/class/hwmon/${e}/name`, "utf8").trim();
    } catch {
      continue;
    }
    if (hwName !== "nvme") continue;
    // Virtual/sentinel sensors (CI runners report -273 °C ≈ 0 K "absent"):
    // the guard only means something for real in-range sensors — on
    // b550-class hardware the assertions below stay fully active.
    let raw = NaN;
    try {
      raw = Number(readFileSync(`/sys/class/hwmon/${e}/temp1_input`, "utf8").trim());
    } catch {
      continue;
    }
    if (!Number.isFinite(raw) || raw < -50000 || raw > 150000) continue;
    let devReal = "";
    try {
      devReal = realpathSync(`/sys/class/hwmon/${e}/device`);
    } catch {
      continue;
    }
    const controller = path.basename(devReal); // nvme0 / nvme1
    const ns = `${controller}n1`;
    const t = nvmeTempC(ns);
    expect(t, `${ns} temp via ${e}`).not.toBeNull();
    expect(t!, `${ns} temp plausible`).toBeGreaterThan(-50);
    expect(t!, `${ns} temp plausible`).toBeLessThan(150);
  }
});