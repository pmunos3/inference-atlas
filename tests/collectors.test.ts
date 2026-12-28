import { test, expect } from "bun:test";
import { collectCpu, raplDeltaWatts, isPackageZoneName } from "../src/collectors/cpu";
import { collectMem } from "../src/collectors/memory";
import { collectGpus, gpuRole, parseNvidiaSmi, milliCelsiusToCelsius, microWattsToWatts } from "../src/collectors/gpu.ts";
import { collectDisks } from "../src/collectors/storage";

// These tests run on a real Linux host; they assert well-formedness,
// not specific values (CI runners differ from Omega's machine).

test("cpu collector returns well-formed data", async () => {
  const cpu = await collectCpu();
  await new Promise((r) => setTimeout(r, 250));
  const cpu2 = await collectCpu(); // second sample yields deltas
  expect(typeof cpu.model).toBe("string");
  expect(cpu.threads).toBeGreaterThan(0);
  expect(Array.isArray(cpu2.perCore)).toBe(true);
  if (cpu2.loadPct !== null) {
    expect(cpu2.loadPct).toBeGreaterThanOrEqual(0);
    expect(cpu2.loadPct).toBeLessThanOrEqual(100);
  }
  expect(cpu.powerW === null || typeof cpu.powerW === "number").toBe(true);
  if (cpu.powerW !== null) {
    expect(cpu.powerW).toBeGreaterThanOrEqual(0);
    expect(cpu.powerW).toBeLessThan(1000); // sanity: no desktop package exceeds 1 kW
  }
});

test("mem collector returns well-formed data", async () => {
  const m = await collectMem();
  expect(m.totalKb).toBeGreaterThan(0);
  expect(m.availableKb).toBeLessThanOrEqual(m.totalKb);
  expect(Array.isArray(m.dimms)).toBe(true);
  expect(["dmidecode", "unavailable"]).toContain(m.dimmSource);
  // v0.6.5 F1 invariant: the UI computes used = total − free − buffers −
  // cache (free(1) semantics); used + cached must never exceed total, or
  // the bar's cached segment clamps and the stat line contradicts itself.
  // Guards against regressing to total−available.
  const usedKb = m.totalKb - m.freeKb - m.buffersKb - m.cachedKb;
  expect(usedKb).toBeGreaterThanOrEqual(0);
  expect(usedKb + m.cachedKb).toBeLessThanOrEqual(m.totalKb);
  for (const d of m.dimms) {
    if (d.usedMb != null) expect(d.usedMb).toBeGreaterThanOrEqual(0);
  }
});

test("gpu collector degrades gracefully and classifies roles", async () => {
  const gpus = await collectGpus();
  expect(Array.isArray(gpus)).toBe(true);
  for (const g of gpus) {
    expect(["nvidia", "amd", "intel", "unknown"]).toContain(g.vendor);
    expect(typeof g.name).toBe("string");
    expect(["inference", "display"]).toContain(g.role);
  }
});

test("gpuRole: display_active wins, display-class names are OS-only", () => {
  expect(gpuRole("NVIDIA GeForce RTX 3060", false)).toBe("inference");
  expect(gpuRole("NVIDIA GeForce RTX 3060", true)).toBe("display");
  expect(gpuRole("Quadro T400 Mobile", null)).toBe("display");
  expect(gpuRole("NVIDIA T400", null)).toBe("display");
  expect(gpuRole("NVIDIA T400", false, [])).toBe("display");
  expect(gpuRole("AMD Radeon Pro W6800", null)).toBe("display");
  expect(gpuRole("NVIDIA GeForce RTX 3060", null, ["3060"])).toBe("display"); // explicit override
});

test("gpuRole: AMD PCI device id beats the name regex (pre-HIP ASICs)", () => {
  // "Radeon RX 550" matches no display-class name regex — but 0x699f is
  // Polaris 12, the b550 display card. Hardware id wins (mirrors the
  // inference-atlas-probe excluded-ASIC list).
  expect(gpuRole("Radeon RX 550", null, [], "699f")).toBe("display");
  expect(gpuRole("AMD Radeon RX 580", null, [], "67df")).toBe("display"); // Polaris 10
  expect(gpuRole("Radeon RX 550", null, [], "0X699F")).toBe("display"); // case + 0x normalized upstream
  // Non-excluded ASICs stay inference even with a name that looks displayy.
  expect(gpuRole("Radeon RX 7900 XTX", null, [], "744c")).toBe("inference");
  // Null device id (unreadable sysfs) falls back to name behavior — unchanged.
  expect(gpuRole("Radeon RX 550", null)).toBe("inference");
  expect(gpuRole("AMD Radeon Pro W6800", null, [], "73A0")).toBe("display"); // name regex still applies
  // display_active still outranks everything.
  expect(gpuRole("Radeon RX 7900 XTX", true, [], "744c")).toBe("display");
});

test("hwmon unit conversions match probe math (temp1_input m°C, power µW)", () => {
  // Live b550 card4 values from the 2026-12-27 smoke.
  expect(milliCelsiusToCelsius(34123)).toBe(34.123);
  expect(milliCelsiusToCelsius(51000)).toBe(51);
  expect(microWattsToWatts(4293000)).toBe(4.293);
  expect(microWattsToWatts(16148000)).toBe(16.148);
  expect(microWattsToWatts(0)).toBe(0); // valid 0 draw stays 0, not null-ish
});

test("storage collector returns well-formed disks", async () => {
  const disks = await collectDisks(["~/.ollama/models"]);
  expect(Array.isArray(disks)).toBe(true);
  for (const d of disks) {
    expect(d.sizeBytes).toBeGreaterThan(0);
    expect(typeof d.name).toBe("string");
    expect(typeof d.holdsModel).toBe("boolean");
  }
});
test("raplDeltaWatts: plain counter delta converts to watts", () => {
  const range = 65_000_000_000;
  // 0.3 J over 300 ms = 1 W
  expect(raplDeltaWatts({ energyUj: 1_000_000, rangeUj: range }, { energyUj: 1_300_000, rangeUj: range }, 300)).toBeCloseTo(1.0, 6);
});

test("raplDeltaWatts: single counter wrap corrected via range", () => {
  const range = 65_532_610_987; // b550 package-0 real range
  // 0.5 J before the wrap + 0.4 J after = 0.9 J in 300 ms = 3 W
  const prev = { energyUj: range - 500_000, rangeUj: range };
  const cur = { energyUj: 400_000, rangeUj: range };
  expect(raplDeltaWatts(prev, cur, 300)).toBeCloseTo(3.0, 6);
});

test("raplDeltaWatts: unusable sample pairs return null", () => {
  const range = 65_532_610_987;
  const a = { energyUj: 0, rangeUj: range };
  const b = { energyUj: 1_000_000, rangeUj: range };
  expect(raplDeltaWatts(a, b, 10)).toBeNull(); // window too short to trust
  expect(raplDeltaWatts(a, b, 60_000)).toBeNull(); // stale pair
  expect(raplDeltaWatts({ energyUj: 0, rangeUj: 0 }, { energyUj: 1_000, rangeUj: 0 }, 300)).toBeNull(); // unknown range
  expect(raplDeltaWatts({ energyUj: 1_000, rangeUj: 400 }, { energyUj: 500, rangeUj: 400 }, 300)).toBeNull(); // negative after wrap correction
  expect(raplDeltaWatts({ energyUj: 0, rangeUj: 400 }, { energyUj: 1_400, rangeUj: 400 }, 300)).toBeNull(); // exceeds one counter period
});

test("isPackageZoneName: package domains only", () => {
  expect(isPackageZoneName("package-0")).toBe(true);
  expect(isPackageZoneName("package-1")).toBe(true);
  expect(isPackageZoneName(" psys ")).toBe(false);
  expect(isPackageZoneName("core")).toBe(false);
  expect(isPackageZoneName("dram")).toBe(false);
});
