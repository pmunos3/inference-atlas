import { test, expect } from "bun:test";
import { collectCpu } from "../src/collectors/cpu";
import { collectMem } from "../src/collectors/memory";
import { collectGpus, gpuRole } from "../src/collectors/gpu";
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
});

test("mem collector returns well-formed data", async () => {
  const m = await collectMem();
  expect(m.totalKb).toBeGreaterThan(0);
  expect(m.availableKb).toBeLessThanOrEqual(m.totalKb);
  expect(Array.isArray(m.dimms)).toBe(true);
  expect(["dmidecode", "unavailable"]).toContain(m.dimmSource);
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

test("storage collector returns well-formed disks", async () => {
  const disks = await collectDisks(["~/.ollama/models"]);
  expect(Array.isArray(disks)).toBe(true);
  for (const d of disks) {
    expect(d.sizeBytes).toBeGreaterThan(0);
    expect(typeof d.name).toBe("string");
    expect(typeof d.holdsModel).toBe("boolean");
  }
});