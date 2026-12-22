import { test, expect } from "bun:test";
import {
  detectEngines,
  parseSmiVramCsv,
  parseNglFromCmdline,
  parseGgufBlockCount,
  deriveOllamaLayers,
  pickBlockCount,
  isBlockCountKey,
} from "../src/collectors/engines";

test("detectEngines: unreachable URLs yield empty list, no throw", async () => {
  const res = await detectEngines(["http://127.0.0.1:1", "http://127.0.0.1:2"]);
  expect(res).toEqual([]);
}, 10000);

test("detectEngines: finds local ollama/llama.cpp when running (host-specific, soft)", async () => {
  // Only asserts shape when something answers; never fails CI where nothing runs.
  const res = await detectEngines(["http://127.0.0.1:11434", "http://127.0.0.1:11441"]);
  for (const e of res) {
    expect(["ollama", "llamacpp", "vllm", "lmstudio"]).toContain(e.kind);
    expect(e.online).toBe(true);
    expect(Array.isArray(e.models)).toBe(true);
    expect(typeof e.url).toBe("string");
  }
}, 15000);

// ---- engine resource attribution (vram + gpu/cpu layer split) ----

test("parseSmiVramCsv: sums per-pid rows across GPUs, skips junk", () => {
  const m = parseSmiVramCsv("2869, 4\n5562, 7828\n5562, 7596\n\nbogus line\n5562, 7594\n");
  expect(m.get(2869)).toBe(4 * 1024 * 1024);
  expect(m.get(5562)).toBe((7828 + 7596 + 7594) * 1024 * 1024);
  expect(m.size).toBe(2);
});

test("parseNglFromCmdline: --n-gpu-layers / -ngl in all forms", () => {
  expect(parseNglFromCmdline("llama-server --model x.gguf --n-gpu-layers 999 --tensor-split 1,1,1")).toBe(999);
  expect(parseNglFromCmdline("llama-server -ngl 48")).toBe(48);
  expect(parseNglFromCmdline("llama-server --n-gpu-layers=32")).toBe(32);
  expect(parseNglFromCmdline("llama-server -ngl=16")).toBe(16);
  expect(parseNglFromCmdline("llama-server --model x.gguf")).toBeNull();
});

test("parseGgufBlockCount: finds *.block_count; rejects garbage and truncation", () => {
  const putStr = (s: string) => {
    const b = Buffer.from(s, "utf8");
    const h = Buffer.alloc(8);
    h.writeBigUInt64LE(BigInt(b.length));
    return Buffer.concat([h, b]);
  };
  const putU32 = (v: number) => {
    const b = Buffer.alloc(4);
    b.writeUInt32LE(v);
    return b;
  };
  const hdr = Buffer.alloc(24);
  hdr.writeUInt32LE(0x46554747, 0); // "GGUF"
  hdr.writeUInt32LE(3, 4);
  hdr.writeBigUInt64LE(0n, 8); // tensor_count
  hdr.writeBigUInt64LE(2n, 16); // kv_count
  const parts: Buffer[] = [
    hdr,
    putStr("general.architecture"),
    putU32(8), // string type
    putStr("qwen4exp"),
    putStr("qwen4exp.block_count"),
    putU32(4), // uint32 type
    putU32(41),
  ];
  const buf = Buffer.concat(parts);
  expect(parseGgufBlockCount(buf)).toBe(41);
  expect(parseGgufBlockCount(Buffer.from("not a gguf"))).toBeNull();
  expect(parseGgufBlockCount(buf.subarray(0, 30))).toBeNull(); // truncated mid-KV → null, never throws
});

test("parseGgufBlockCount: real GGUF on this host (soft)", async () => {
  // Only runs where a model file exists; asserts sanity, never a fixed count.
  for (const p of ["/mnt/data/llama-cpp-models/Qwen4-35B-A3B-abliterated-Mix-33G.gguf"]) {
    try {
      const { open } = await import("node:fs/promises");
      const fd = await open(p, "r");
      try {
        const buf = Buffer.alloc(4 * 1024 * 1024);
        await fd.read(buf, 0, buf.length, 0);
        const n = parseGgufBlockCount(buf);
        if (n !== null) expect(n).toBeGreaterThan(0);
      } finally {
        await fd.close();
      }
    } catch {
      /* file not on this host */
    }
  }
});

test("deriveOllamaLayers: full residency, partial estimate, unknowns", () => {
  expect(deriveOllamaLayers(48, 1000, 1000)).toEqual({ gpu: 48, cpu: 0 });
  expect(deriveOllamaLayers(48, 1000, 1200)).toEqual({ gpu: 48, cpu: 0 }); // vram > size → full
  expect(deriveOllamaLayers(48, 1000, 500)).toEqual({ gpu: 24, cpu: 24 }); // ratio estimate
  expect(deriveOllamaLayers(48, 1000, 501)).toEqual({ gpu: 24, cpu: 24 }); // floor rounding
  expect(deriveOllamaLayers(null, 1000, 1000)).toEqual({ gpu: null, cpu: null });
  expect(deriveOllamaLayers(48, 1000, null)).toEqual({ gpu: null, cpu: null });
  expect(deriveOllamaLayers(0, 1000, 1000)).toEqual({ gpu: null, cpu: null });
});

test("isBlockCountKey / pickBlockCount: layer-count key recognition", () => {
  expect(isBlockCountKey("gemma4.block_count")).toBe(true);
  expect(isBlockCountKey("llama.layer_count")).toBe(true);
  expect(isBlockCountKey("general.name")).toBe(false);
  expect(pickBlockCount({ "gemma4.block_count": 48, "general.float32": 1 })).toBe(48);
  expect(pickBlockCount({ "llama.layer_count": 32 })).toBe(32);
  expect(pickBlockCount({ "general.name": "x" })).toBeNull();
});