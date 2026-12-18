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

test("layout: produces cards for cpu/mem/gpu and a disk placeholder when empty", () => {
  const l = computeLayout(emptySnap);
  const kinds = l.cards.map((c) => c.kind);
  expect(kinds).toContain("gpu");
  expect(kinds).toContain("cpu");
  expect(kinds).toContain("mem");
  expect(kinds).toContain("disk");
});

test("layout: one disk card per detected disk", () => {
  const snap = demoSnapshot();
  const l = computeLayout(snap);
  expect(l.cards.filter((c) => c.kind === "disk").length).toBe(snap.disks.length);
});

test("layout: all cards stay inside the canvas width", () => {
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