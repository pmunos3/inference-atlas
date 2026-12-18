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

test("demo: snapshot is well-formed", () => {
  const s = demoSnapshot();
  expect(s.demo).toBe(true);
  expect(s.gpus.length).toBeGreaterThan(0);
  expect(s.cpu!.perCore.length).toBe(32);
  expect(s.engines[0].models[0].quant).toBe("Q4_K_M");
});