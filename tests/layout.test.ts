import { test, expect } from "bun:test";
import { computeLayout } from "../src/layout";
import { demoSnapshot } from "../src/demo";
import type { Snapshot } from "../src/types";

const emptySnap: Snapshot = {
  ts: 0,
  host: "test",
  demo: false,
  cpu: null,
  mem: null,
  gpus: [],
  disks: [],
  engines: [],
};

test("layout: empty snapshot still produces cpu/mem cards and a disk placeholder", () => {
  const l = computeLayout(emptySnap);
  const kinds = l.cards.map((c) => c.kind);
  expect(kinds).toContain("cpu");
  expect(kinds).toContain("mem");
  expect(kinds).toContain("disk");
  expect(kinds).not.toContain("gpu");
  expect(kinds).not.toContain("gpu-display");
});

test("layout: one disk card per detected disk", () => {
  const snap = demoSnapshot();
  const l = computeLayout(snap);
  expect(l.cards.filter((c) => c.kind === "disk").length).toBe(snap.disks.length);
});

test("layout: groups inference GPUs into a pool card, display GPU separately", () => {
  const snap = demoSnapshot(); // 2 inference + 1 display (T400)
  const l = computeLayout(snap);
  expect(l.cards.some((c) => c.id === "gpu-pool" && c.kind === "gpu")).toBe(true);
  expect(l.cards.some((c) => c.id === "gpu-display" && c.kind === "gpu-display")).toBe(true);
  // display card sits below the pool card, same column
  const pool = l.cards.find((c) => c.id === "gpu-pool")!;
  const disp = l.cards.find((c) => c.id === "gpu-display")!;
  expect(disp.y).toBeGreaterThan(pool.y + pool.h);
  expect(disp.x).toBe(pool.x);
});

test("layout: cards are sized to their content (more GPUs => taller pool)", () => {
  const snap = demoSnapshot();
  const small = computeLayout(snap);
  const big = demoSnapshot();
  big.gpus.push({ ...big.gpus[0], index: 9, name: "RTX 3090 (extra)" });
  const bigL = computeLayout(big);
  const poolSmall = small.cards.find((c) => c.id === "gpu-pool")!;
  const poolBig = bigL.cards.find((c) => c.id === "gpu-pool")!;
  expect(poolBig.h).toBeGreaterThan(poolSmall.h);
  expect(bigL.height).toBeGreaterThan(small.height);
});

test("layout: every disk gets its own lane to the CPU", () => {
  const snap = demoSnapshot();
  const l = computeLayout(snap);
  const diskTraces = l.traces.filter((t) => t.id.startsWith("trace-disk-"));
  expect(diskTraces.length).toBe(snap.disks.length);
  const ids = new Set(l.cards.map((c) => c.id));
  for (const t of diskTraces) {
    expect(t.from).toBe("cpu");
    expect(ids.has(t.to)).toBe(true);
    expect(l.cards.find((c) => c.id === t.to)!.kind).toBe("disk");
    // unique start x per lane so they don't overlap
  }
  const startXs = diskTraces.map((t) => Number(t.d.split(" ")[1]));
  expect(new Set(startXs).size).toBe(startXs.length);
});

test("layout: all cards stay inside the canvas", () => {
  const l = computeLayout(demoSnapshot());
  for (const c of l.cards) {
    expect(c.x).toBeGreaterThanOrEqual(0);
    expect(c.x + c.w).toBeLessThanOrEqual(l.width);
    expect(c.y + c.h).toBeLessThanOrEqual(l.height);
  }
});

test("layout: traces reference existing cards", () => {
  const l = computeLayout(demoSnapshot());
  const ids = new Set(l.cards.map((c) => c.id));
  for (const t of l.traces) {
    expect(ids.has(t.from)).toBe(true);
    expect(ids.has(t.to)).toBe(true);
    expect(t.d.startsWith("M ")).toBe(true);
  }
});

test("layout: active trace speed scales with gpu util", () => {
  const snap = demoSnapshot();
  snap.gpus[0].utilPct = 100;
  const l = computeLayout(snap);
  const pcie = l.traces.find((t) => t.id === "trace-pcie-gpu")!;
  expect(pcie.active).toBe(true);
  expect(pcie.speed).toBeGreaterThan(0.5);
});

test("layout: cpu card is content-sized and vertically centered in the band", () => {
  const l = computeLayout(demoSnapshot());
  const cpu = l.cards.find((c) => c.id === "cpu")!;
  const mem = l.cards.find((c) => c.id === "mem")!;
  // content-sized: shorter than the mem card (both are content-fit now)
  expect(cpu.h).toBeLessThan(mem.h);
  // vertically centered: equal margins above and below within the band
  const above = cpu.y - mem.y;
  const below = mem.y + mem.h - (cpu.y + cpu.h);
  expect(Math.abs(above - below)).toBeLessThanOrEqual(1);
});

test("layout: top-row bus channels are wide enough for labeled traces", () => {
  const l = computeLayout(demoSnapshot());
  const gpu = l.cards.find((c) => c.id === "gpu-pool")!;
  const cpu = l.cards.find((c) => c.id === "cpu")!;
  const mem = l.cards.find((c) => c.id === "mem")!;
  // each channel must fit a trace pill (longest label "PCIe x16" renders ~67px)
  expect(cpu.x - (gpu.x + gpu.w)).toBeGreaterThanOrEqual(72);
  expect(mem.x - (cpu.x + cpu.w)).toBeGreaterThanOrEqual(72);
});

test("demo: snapshot is well-formed", () => {
  const s = demoSnapshot();
  expect(s.demo).toBe(true);
  expect(s.gpus.length).toBeGreaterThan(0);
  expect(s.cpu!.perCore.length).toBe(32);
  expect(s.engines[0].models[0].quant).toBe("Q4_K_M");
});

test("layout: gpu pool + display cards are content-fit", () => {
  const l = computeLayout(demoSnapshot());
  const pool = l.cards.find((c) => c.id === "gpu-pool")!;
  const disp = l.cards.find((c) => c.id === "gpu-display")!;
  // drawCard geometry: 62 title zone + 48/row + 32 row tail + 14 padding (2 GPUs)
  expect(pool.h).toBe(62 + 48 + 32 + 14);
  // display card: 58 title zone + 19 row tail + 14 padding (1 GPU)
  expect(disp.h).toBe(58 + 19 + 14);
});

test("layout: mem card is content-fit with doubled DIMM tiles and centered", () => {
  const l = computeLayout(demoSnapshot());
  const mem = l.cards.find((c) => c.id === "mem")!;
  const cpu = l.cards.find((c) => c.id === "cpu")!;
  // 62 title zone + 68px DIMM tiles (doubled) + 60 label/bar/stat/slack
  expect(mem.h).toBe(62 + 68 + 60);
  // content-fit: shorter than the GPU column band it sits beside
  const pool = l.cards.find((c) => c.id === "gpu-pool")!;
  const disp = l.cards.find((c) => c.id === "gpu-display")!;
  expect(mem.h).toBeLessThan(pool.h + 14 + disp.h);
  // centered in the band: equal margins relative to the cpu card (±1px)
  const above = cpu.y - mem.y;
  const below = mem.y + mem.h - (cpu.y + cpu.h);
  expect(Math.abs(above - below)).toBeLessThanOrEqual(1);
});

test("layout: display GPU card gets a back trace to the cpu", () => {
  const l = computeLayout(demoSnapshot());
  const t = l.traces.find((x) => x.id === "trace-pcie-display");
  expect(t).toBeTruthy();
  expect(t!.from).toBe("gpu-display");
  expect(t!.to).toBe("cpu");
  const disp = l.cards.find((c) => c.id === "gpu-display")!;
  const cpu = l.cards.find((c) => c.id === "cpu")!;
  const nums = t!.d.match(/-?\d+(?:\.\d+)?/g)!.map(Number);
  expect(nums[0]).toBe(disp.x + disp.w); // starts on the display card's right edge
  expect(nums[nums.length - 2]).toBe(cpu.x); // ends on the cpu's left edge
  const entryY = nums[nums.length - 1];
  expect(entryY).toBeGreaterThan(cpu.y);
  expect(entryY).toBeLessThan(cpu.y + cpu.h);
  // enters below the PCIe pool trace line so the two never overlap
  const pcie = l.traces.find((x) => x.id === "trace-pcie-gpu")!;
  const pcieY = Number(pcie.d.split(" ")[2]);
  expect(entryY).toBeGreaterThan(pcieY);
});