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
  // canvas height tracks the pool only when the right column doesn't dominate:
  // with a net card present, the top-aligned mem+net stack pins botY (A3), so
  // assert the growth contract on a no-network snapshot instead.
  const smallNoNet = computeLayout(Object.assign(demoSnapshot(), { network: null }));
  const bigNoNet = computeLayout(Object.assign(big, { network: null }));
  expect(bigNoNet.height).toBeGreaterThan(smallNoNet.height);
  // with the net card, both canvases are pinned by the fixed right column
  expect(bigL.height).toBe(small.height);
});

test("layout: every disk gets its own TX/RX lane pair to the CPU", () => {
  const snap = demoSnapshot();
  const l = computeLayout(snap);
  const diskTraces = l.traces.filter((t) => t.id.startsWith("trace-disk-"));
  expect(diskTraces.length).toBe(snap.disks.length * 2); // tx + rx per disk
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

test("layout: every link emits exactly one tx and one rx wire", () => {
  const l = computeLayout(demoSnapshot());
  const byLink = new Map();
  for (const t of l.traces) {
    if (!byLink.has(t.link)) byLink.set(t.link, []);
    byLink.get(t.link).push(t);
  }
  expect(byLink.size).toBeGreaterThan(0);
  for (const [link, pair] of byLink) {
    expect(pair.length).toBe(2);
    const dirs = pair.map((t) => t.dir).sort();
    expect(dirs).toEqual(["rx", "tx"]);
    expect(pair[0].id).toBe(`${link}-${pair[0].dir}`);
    expect(pair[1].id).toBe(`${link}-${pair[1].dir}`);
    // the two wires must be geometrically distinct (parallel, not coincident)
    expect(pair[0].d).not.toBe(pair[1].d);
    expect(pair[0].label).toBe(pair[1].label);
    expect(pair[0].from).toBe(pair[1].from);
    expect(pair[0].to).toBe(pair[1].to);
  }
});

test("layout: disk lanes are direction-aware (tx=writes, rx=reads)", () => {
  const snap = demoSnapshot();
  snap.disks[0].readMBs = 0;
  snap.disks[0].writeMBs = 800;
  const l = computeLayout(snap);
  const tx = l.traces.find((t) => t.id === "trace-disk-0-tx")!;
  const rx = l.traces.find((t) => t.id === "trace-disk-0-rx")!;
  expect(tx).toBeTruthy();
  expect(rx).toBeTruthy();
  expect(tx.active).toBe(true); // writing
  expect(rx.active).toBe(false); // no reads
  expect(tx.speed).toBeGreaterThan(rx.speed);
  // reverse the traffic: now rx lights, tx stays idle
  snap.disks[0].readMBs = 800;
  snap.disks[0].writeMBs = 0;
  const l2 = computeLayout(snap);
  expect(l2.traces.find((t) => t.id === "trace-disk-0-tx")!.active).toBe(false);
  expect(l2.traces.find((t) => t.id === "trace-disk-0-rx")!.active).toBe(true);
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
  const pcie = l.traces.find((t) => t.id === "trace-pcie-gpu-tx")!;
  expect(pcie.active).toBe(true);
  expect(pcie.speed).toBeGreaterThan(0.5);
  // both wires of the link share aggregate-util activity
  const rx = l.traces.find((t) => t.id === "trace-pcie-gpu-rx")!;
  expect(rx.active).toBe(true);
  expect(rx.speed).toBe(pcie.speed);
});

test("layout: cpu stays band-centered while mem top-aligns with the left column (A3)", () => {
  const l = computeLayout(demoSnapshot());
  const cpu = l.cards.find((c) => c.id === "cpu")!;
  const mem = l.cards.find((c) => c.id === "mem")!;
  const pool = l.cards.find((c) => c.id === "gpu-pool")!;
  const disp = l.cards.find((c) => c.id === "gpu-display")!;
  // content-sized: shorter than the mem card (both are content-fit now)
  expect(cpu.h).toBeLessThan(mem.h);
  // A3: the right column top-aligns with the left column — the user's annotated
  // screenshot ("move this side up to level with left side") retired band centering.
  expect(mem.y).toBe(pool.y);
  // cpu remains vertically centered within the band (topY..topY+topH); mirror
  // layout.ts: topH = max(leftH, CARD_MIN_H=208, cpuH, memH), leftH = pool+14+disp.
  const leftH = pool.h + 14 + disp.h;
  const topH = Math.max(leftH, 208, cpu.h, mem.h);
  const above = cpu.y - pool.y;
  const below = (pool.y + topH) - (cpu.y + cpu.h);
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

test("layout: mem card is content-fit with doubled DIMM tiles and top-aligned (A3)", () => {
  const l = computeLayout(demoSnapshot());
  const mem = l.cards.find((c) => c.id === "mem")!;
  // 62 title zone + 68px DIMM tiles (doubled) + 60 label/bar/stat/slack
  expect(mem.h).toBe(62 + 68 + 60);
  // content-fit: shorter than the GPU column band it sits beside
  const pool = l.cards.find((c) => c.id === "gpu-pool")!;
  const disp = l.cards.find((c) => c.id === "gpu-display")!;
  expect(mem.h).toBeLessThan(pool.h + 14 + disp.h);
  // A3: top-aligned with the left column (was band-centered vs cpu — user annotation)
  expect(mem.y).toBe(pool.y);
});

test("layout: display GPU card gets a back trace pair to the cpu", () => {
  const l = computeLayout(demoSnapshot());
  const t = l.traces.find((x) => x.id === "trace-pcie-display-tx");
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
  const pcie = l.traces.find((x) => x.id === "trace-pcie-gpu-tx")!;
  const pcieY = Number(pcie.d.split(" ")[2]);
  expect(entryY).toBeGreaterThan(pcieY);
  // the rx wire mirrors the tx wire across the base route (opposite offset)
  const rx = l.traces.find((x) => x.id === "trace-pcie-display-rx")!;
  expect(rx.d).not.toBe(t!.d);
  const rxNums = rx.d.match(/-?\d+(?:\.\d+)?/g)!.map(Number);
  expect(rxNums[rxNums.length - 1]).not.toBe(entryY);
});
test("layout: net card stacks under the DRAM card in the right column", () => {
  const snap = demoSnapshot(); // demo includes wifi + eth ifaces
  const l = computeLayout(snap);
  const net = l.cards.find((c) => c.id === "net");
  const mem = l.cards.find((c) => c.id === "mem")!;
  expect(net).toBeTruthy();
  expect(net!.kind).toBe("net");
  // v0.6.5 A1: column-width card under mem (opposite the display card),
  // not a full-width strip below the disk row
  expect(net!.x).toBe(mem.x);
  expect(net!.w).toBe(mem.w);
  expect(net!.w).toBeLessThan(l.width);
  expect(net!.y).toBe(mem.y + mem.h + 14); // CARD_GAP below the mem card
  // the disk row shifts below the net card — no collision with disk-2's cell
  const diskTop = Math.min(...l.cards.filter((c) => c.kind === "disk").map((c) => c.y));
  expect(diskTop).toBeGreaterThanOrEqual(net!.y + net!.h);
  // routed cpu→net link pair (replaces the old uplink stub)
  const netTraces = l.traces.filter((t) => t.link === "trace-net");
  expect(netTraces.length).toBe(2);
  expect(netTraces[0].from).toBe("cpu");
  expect(netTraces[0].to).toBe("net");
  // canvas contains the net card
  expect(l.height).toBeGreaterThanOrEqual(net!.y + net!.h);
});

test("layout: A3 — disk row tightens under the net card and lanes pass below it", () => {
  const l = computeLayout(demoSnapshot());
  const net = l.cards.find((c) => c.id === "net")!;
  const diskTop = Math.min(...l.cards.filter((c) => c.kind === "disk").map((c) => c.y));
  // lane zone starts directly below the net card (CARD_GAP dropped — A3)
  expect(diskTop).toBe(net.y + net.h + 44); // TRACE_BAND_H
  // every disk lane's horizontal channel runs below the net card bottom
  for (const t of l.traces.filter((t) => t.link?.startsWith("trace-disk"))) {
    const ys = t.d.match(/-?\d+(?:\.\d+)?/g)!.map(Number);
    expect(ys[3]).toBeGreaterThan(net.y + net.h); // laneMidY ± 5 miter
    expect(ys[5]).toBeGreaterThan(net.y + net.h);
  }
  // canvas height follows the tightened stack
  expect(l.height).toBe(diskTop + 120 + 16);
});

test("layout: no net card or stub when the snapshot has no network data", () => {
  const snap = demoSnapshot();
  snap.network = null;
  const l = computeLayout(snap);
  expect(l.cards.some((c) => c.kind === "net")).toBe(false);
  expect(l.traces.some((t) => t.link === "trace-net")).toBe(false);
});
