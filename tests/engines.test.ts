import { test, expect } from "bun:test";
import {
  detectEngines,
  parseSmiVramCsv,
  parseNglFromCmdline,
  parseCtxFromCmdline,
  parseLlamaCppTokensSec,
  parseCacheTypesFromCmdline,
  estimateKvCacheBytes,
  parseGgufBlockCount,
  parseGgufMeta,
  quantFromFileType,
  deriveOllamaLayers,
  pickBlockCount,
  isBlockCountKey,
  augmentRouterEngine,
  quantFromFileName,
  resolveModelFilePath,
  __resetEngineState,
  setProbeInterval,
} from "../src/collectors/engines";
import { parseRouterStatus, routerEngineFromStatus } from "../src/collectors/router";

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


// ---- 2026-12-26 reporting fixes: router augmentation + token lifecycle ----

test("parseCtxFromCmdline: --ctx-size / -c at token boundaries only", () => {
  expect(parseCtxFromCmdline("llama-server --model /m/x.gguf --ctx-size 131072 --n-gpu-layers 999")).toBe(131072);
  expect(parseCtxFromCmdline("--ctx-size=4096 --host 0.0.0.0")).toBe(4096);
  expect(parseCtxFromCmdline("-c 32768 --flash-attn on")).toBe(32768);
  expect(parseCtxFromCmdline("--cache-type-k q4_0 --no-webui")).toBeNull(); // bare -c must not match inside --cache-type-k
});

test("quantFromFileName: Q-tags only, case-normalized; none-in-name -> null", () => {
  expect(quantFromFileName("/m/Llama-3.2-3B-Instruct-Q4_K_M.gguf")).toBe("Q4_K_M");
  expect(quantFromFileName("/m/x-q4_0.gguf")).toBe("Q4_0");
  expect(quantFromFileName("/m/Qwen4-35B-A3B-abliterated-Mix-33G.gguf")).toBeNull();
  expect(quantFromFileName("/m/model.safetensors")).toBeNull();
});

test("resolveModelFilePath: tolerates KEY=/path config quirk", () => {
  expect(resolveModelFilePath("/mnt/models/x.gguf")).toBe("/mnt/models/x.gguf");
  expect(resolveModelFilePath("LLAMA_MODEL=/mnt/models/y.gguf")).toBe("/mnt/models/y.gguf");
  expect(resolveModelFilePath("   ")).toBeNull();
});

test("augmentRouterEngine: measured cross-GPU VRAM + file quant + cmdline ctx/layers", async () => {
  const entries = parseRouterStatus({
    models: {
      m1: { state: "loaded", vram_mb: 7592, pid: 42, port: 11441, model_file: "/mnt/data/Model-Q4_K_M.gguf" },
      m2: { state: "stopped", vram_mb: 0, pid: null, port: null },
    },
  });
  const eng = routerEngineFromStatus("http://router.test:11450", entries);
  await augmentRouterEngine(eng, {
    smiVramByPid: async () => new Map([[42, 23012 * 1024 * 1024]]),
    readCmdline: async (pid) =>
      pid === 42 ? "llama-server --model /mnt/data/Model-Q4_K_M.gguf --n-gpu-layers 999 --ctx-size 131072 --tensor-split 1,1,1" : null,
    statSize: () => 33000000000,
    ggufMeta: async () => ({ blockCount: 48, fileType: null, arch: null, expertCount: null, expertUsedCount: null }),
  });
  const m1 = eng.models.find((m) => m.name === "m1")!;
  // the b550 bug: the contract said 7592MB (one 3060); measurement sums all three
  expect(m1.vramBytes).toBe(23012 * 1024 * 1024);
  expect(m1.vramSource).toContain("summed across GPUs");
  expect(m1.sizeBytes).toBe(33000000000);
  expect(m1.quant).toBe("Q4_K_M");
  expect(m1.quantSource).toContain("filename"); // metadata silent → filename fallback
  expect(m1.ctxLen).toBe(131072);
  expect(m1.ctxSource).toContain("--ctx-size");
  expect(m1.layersGpu).toBe(48); // ngl 999 clamped to 48 GGUF blocks
  expect(m1.layersCpu).toBe(0);
  // card total = measured footprint, not the single-GPU contract figure
  expect(eng.router?.vramUsedBytes).toBe(23012 * 1024 * 1024);
  // stopped row: contract vram_mb 0 means "no usage" -> null, excluded from selection
  const m2 = eng.models.find((m) => m.name === "m2")!;
  expect(m2.vramBytes).toBeNull();
});

test("augmentRouterEngine: degrades to contract vram_mb when sources are silent", async () => {
  const entries = parseRouterStatus({ models: { a: { state: "loaded", vram_mb: 7592, pid: 42, port: 11441 } } });
  const eng = routerEngineFromStatus("http://router.test:11450", entries);
  await augmentRouterEngine(eng, {
    smiVramByPid: async () => new Map(),
    readCmdline: async () => null,
    statSize: () => null,
    ggufMeta: async () => null,
  });
  expect(eng.models[0].vramBytes).toBe(7592 * 1024 * 1024); // contract fallback intact
  expect(eng.router?.vramUsedBytes).toBe(7592 * 1024 * 1024);
  expect(eng.models[0].quant).toBeNull();
  expect(eng.models[0].ctxLen).toBeNull();
});

test("parseGgufMeta: file_type, arch and MoE expert counts from synthetic GGUF", () => {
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
  const kv = (key: string, vt: number, val: Buffer) => Buffer.concat([putStr(key), putU32(vt), val]);
  const hdr = Buffer.alloc(24);
  hdr.writeUInt32LE(0x46554747, 0); // "GGUF"
  hdr.writeUInt32LE(3, 4);
  hdr.writeBigUInt64LE(0n, 8); // tensor_count
  hdr.writeBigUInt64LE(5n, 16); // kv_count
  // layout mirrors a real quantized file: file_type is written AFTER the
  // tokenizer arrays, so a truncated head must keep the early KVs and drop
  // the late ones — partial results, never a throw.
  const buf = Buffer.concat([
    hdr,
    kv("general.architecture", 8, putStr("qwen4exp")),
    kv("qwen4exp.block_count", 4, putU32(41)),
    kv("qwen4exp.expert_count", 4, putU32(256)),
    kv("qwen4exp.expert_used_count", 4, putU32(8)),
    kv("general.file_type", 4, putU32(15)),
  ]);
  const meta = parseGgufMeta(buf)!;
  expect(meta.arch).toBe("qwen4exp");
  expect(meta.blockCount).toBe(41);
  expect(meta.fileType).toBe(15);
  expect(meta.expertCount).toBe(256);
  expect(meta.expertUsedCount).toBe(8);
  // cut right after the block_count KV: hdr 24 + arch KV (8+20+4+8+8=48)
  // + block_count KV (8+20+4+4=36) = 108 by construction
  const cut = parseGgufMeta(buf.subarray(0, 108))!;
  expect(cut.blockCount).toBe(41);
  expect(cut.fileType).toBeNull();
  expect(cut.expertCount).toBeNull();
});

test("quantFromFileType: llama_ftype enum → label; drift/guessed → null", () => {
  expect(quantFromFileType(15)).toBe("Q4_K_M");
  expect(quantFromFileType(2)).toBe("Q4_0");
  expect(quantFromFileType(38)).toBe("MXFP4_MOE");
  expect(quantFromFileType(0)).toBe("F32");
  expect(quantFromFileType(32)).toBe("BF16");
  expect(quantFromFileType(4)).toBeNull(); // removed slot
  expect(quantFromFileType(43)).toBeNull(); // beyond the current enum
  expect(quantFromFileType(1024)).toBeNull(); // LLAMA_FTYPE_GUESSED — in-memory only
  expect(quantFromFileType(null)).toBeNull();
});

test("augmentRouterEngine: GGUF file_type beats filename; MoE counts ride along", async () => {
  const entries = parseRouterStatus({
    models: {
      q: { state: "loaded", vram_mb: 7592, pid: 42, port: 11441, model_file: "/mnt/data/Qwen4-35B-A3B-abliterated-Mix-33G.gguf" },
    },
  });
  const eng = routerEngineFromStatus("http://router.test:11450", entries);
  await augmentRouterEngine(eng, {
    smiVramByPid: async () => new Map([[42, 23012 * 1024 * 1024]]),
    readCmdline: async () => null,
    statSize: () => 33102024960,
    ggufMeta: async () => ({ blockCount: 41, fileType: 15, arch: "qwen4exp", expertCount: 256, expertUsedCount: 8 }),
  });
  const m = eng.models.find((x) => x.name === "q")!;
  expect(m.quant).toBe("Q4_K_M"); // filename carries no Q-tag; the metadata does
  expect(m.quantSource).toContain("general.file_type=15");
  expect(m.moeExperts).toBe(256);
  expect(m.moeActive).toBe(8);
});

test("idle engine drops stale tok/s after model release (b550 annotation)", async () => {
  __resetEngineState();
  setProbeInterval(1);
  let loaded = true;
  const srv = Bun.serve({
    port: 0,
    fetch(req) {
      const u = new URL(req.url);
      if (u.pathname === "/api/ps") {
        return Response.json({
          models: loaded
            ? [{ name: "m:1", size: 1000000000, size_vram: 1000000000, digest: "d", details: {}, context_length: 4096 }]
            : [],
        });
      }
      if (u.pathname === "/api/generate") {
        // deterministic: 24 tokens in 1e9 ns = 24 tok/s (runProbe's eval_duration path)
        return Response.json({ eval_count: 24, eval_duration: 1000000000 });
      }
      return Response.json({}, 404);
    },
  });
  try {
    const url = `http://127.0.0.1:${srv.port}`;
    const first = await detectEngines([url], null);
    expect(first.length).toBe(1);
    expect(first[0].models.length).toBe(1);
    await Bun.sleep(300); // let the fire-and-forget probe land
    const second = await detectEngines([url], null);
    expect(second[0].tokensSec).toBe(24); // measured while a model is resident
    loaded = false;
    const idle = await detectEngines([url], null);
    expect(idle[0].models.length).toBe(0);
    expect(idle[0].tokensSec).toBeNull(); // stale rate dropped after idle release
  } finally {
    srv.stop(true);
    setProbeInterval(0);
    __resetEngineState();
  }
}, 15000);

// ---------- KV-cache derivation + cache-type parsing (2026-12-27) ----------

test("parseCacheTypesFromCmdline: --cache-type-k/v at token boundaries only", () => {
  expect(parseCacheTypesFromCmdline("llama-server --cache-type-k q4_0 --cache-type-v q4_0")).toEqual({ k: "q4_0", v: "q4_0" });
  expect(parseCacheTypesFromCmdline("llama-server --cache-type-k=f16 -c 4096")).toEqual({ k: "f16", v: null });
  expect(parseCacheTypesFromCmdline("llama-server --no-cache-type-k q4_0")).toEqual({ k: null, v: null });
  expect(parseCacheTypesFromCmdline(null)).toEqual({ k: null, v: null });
  expect(parseCacheTypesFromCmdline("")).toEqual({ k: null, v: null });
});

test("parseGgufMeta: KV geometry, recurrent_layers bool array and nextn from synthetic GGUF", () => {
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
  const putU64 = (v: bigint) => {
    const b = Buffer.alloc(8);
    b.writeBigUInt64LE(v);
    return b;
  };
  const kv = (key: string, vt: number, val: Buffer) => Buffer.concat([putStr(key), putU32(vt), val]);
  // bool ARRAY kv: type 9, element type 7 (bool), u64 count, then cnt bytes
  const boolArr = (key: string, arr: boolean[]) =>
    kv(key, 9, Buffer.concat([putU32(7), putU64(BigInt(arr.length)), Buffer.from(arr.map((v) => (v ? 1 : 0)))]));
  const hdr = Buffer.alloc(24);
  hdr.writeUInt32LE(0x46554747, 0);
  hdr.writeUInt32LE(3, 4);
  hdr.writeBigUInt64LE(0n, 8);
  hdr.writeBigUInt64LE(7n, 16); // kv_count
  const buf = Buffer.concat([
    hdr,
    kv("general.architecture", 8, putStr("qwen4exp")),
    kv("qwen4exp.block_count", 4, putU32(48)),
    kv("qwen4exp.attention.head_count_kv", 4, putU32(4)),
    kv("qwen4exp.attention.key_length", 4, putU32(128)),
    kv("qwen4exp.attention.value_length", 4, putU32(128)),
    boolArr("qwen4exp.attention.recurrent_layers", [true, false, true, false]),
    kv("qwen4exp.nextn_predict_layers", 4, putU32(1)),
  ]);
  const meta = parseGgufMeta(buf)!;
  expect(meta.headCountKv).toBe(4);
  expect(meta.keyLength).toBe(128);
  expect(meta.valueLength).toBe(128);
  expect(meta.recurrentLayers).toEqual([true, false, true, false]);
  expect(meta.nextnPredictLayers).toBe(1);
});

test("estimateKvCacheBytes: exact geometry, hybrid exclusion, f16-assumption provenance", () => {
  const base = {
    blockCount: 48, fileType: null, arch: "qwen4exp", expertCount: null, expertUsedCount: null,
    headCountKv: 4, keyLength: 128, valueLength: 128,
  };
  // q4_0 = 18B per 32-weight block -> 128*18/32 = 72B per head per side;
  // 4096 ctx * 48 layers * 4 heads * (72+72) = 113,246,208
  const est = estimateKvCacheBytes({ ...base }, 4096, "q4_0", "q4_0")!;
  expect(est.bytes).toBe(4096 * 48 * 4 * 144);
  expect(est.source).toContain("48 attn layers");
  expect(est.source).toContain("4 KV heads");
  expect(est.source).toContain("q4_0K/q4_0V");
  // unreported quant -> f16 ASSUMED, stated in the provenance string
  const est2 = estimateKvCacheBytes({ ...base }, 4096, null, null)!;
  expect(est2.bytes).toBe(4096 * 48 * 4 * (256 + 256));
  expect(est2.source).toContain("f16*");
  expect(est2.source).toContain("assumed");
  // mixed: k reported, v not
  const est3 = estimateKvCacheBytes({ ...base }, 4096, "q8_0", null)!;
  expect(est3.bytes).toBe(4096 * 48 * 4 * (128 * (34 / 32) + 256));
  expect(est3.source).toContain("q8_0K");
  expect(est3.source).toContain("f16*");
  // hybrid: MTP tail excluded + recurrent layers hold SSM state, not KV
  const recurrent = Array.from({ length: 47 }, (_, i) => i % 4 === 0); // 12 of 47 main layers recurrent
  const hybrid = estimateKvCacheBytes(
    { ...base, nextnPredictLayers: 1, recurrentLayers: recurrent },
    4096, "q4_0", "q4_0")!;
  expect(hybrid.bytes).toBe(4096 * 35 * 4 * 144); // 47 main - 12 recurrent = 35 attn
  expect(hybrid.source).toContain("35 attn layers");
  expect(hybrid.source).toContain("hybrid");
  // unknown inputs -> null, never throws
  expect(estimateKvCacheBytes(null, 4096, "q4_0", "q4_0")).toBeNull();
  expect(estimateKvCacheBytes({ ...base }, null, "q4_0", "q4_0")).toBeNull();
  expect(estimateKvCacheBytes({ ...base, headCountKv: null }, 4096, "q4_0", "q4_0")).toBeNull();
  expect(estimateKvCacheBytes({ ...base, blockCount: 0 }, 4096, "q4_0", "q4_0")).toBeNull();
});

test("augmentRouterEngine: KV estimate rides on the model when geometry + cache types known", async () => {
  const entries = parseRouterStatus({
    models: { m1: { state: "loaded", vram_mb: 7592, pid: 42, port: 11441, model_file: "/mnt/data/M.gguf" } },
  });
  const eng = routerEngineFromStatus("http://router.test:11450", entries);
  await augmentRouterEngine(eng, {
    smiVramByPid: async () => new Map(),
    readCmdline: async (pid) =>
      pid === 42
        ? "llama-server --model /mnt/data/M.gguf --n-gpu-layers 999 --ctx-size 4096 --cache-type-k q4_0 --cache-type-v q4_0"
        : null,
    statSize: () => null,
    ggufMeta: async () => ({
      blockCount: 48, fileType: null, arch: null, expertCount: null, expertUsedCount: null,
      headCountKv: 4, keyLength: 128, valueLength: 128,
    }),
  });
  const m1 = eng.models.find((m) => m.name === "m1")!;
  expect(m1.kvCacheBytes).toBe(4096 * 48 * 4 * 144);
  expect(m1.kvSource).toContain("derived");
  expect(m1.kvSource).toContain("q4_0K/q4_0V");
});

test("parseLlamaCppTokensSec: current-build gauge (llamacpp:predicted_tokens_seconds)", () => {
  // exactly what b550's llama.cpp build emits (prefix `llamacpp:`), gauge + counters
  const metrics = [
    "# HELP llamacpp:predicted_tokens_seconds token decode speed",
    "# TYPE llamacpp:predicted_tokens_seconds gauge",
    "llamacpp:prompt_seconds_total 1.234e+01",
    "llamacpp:predicted_tokens_seconds 39.87",
    "llamacpp:tokens_predicted_total 4.096e+03",
    "llamacpp:predicted_tokens_seconds_total 1.02e+02",
  ].join("\n");
  expect(parseLlamaCppTokensSec(metrics)).toBe(39.9);
  // labelled series also match
  const labelled = 'llamacpp:predicted_tokens_seconds{model="qwen4"} 12.34';
  expect(parseLlamaCppTokensSec(labelled)).toBe(12.3);
});

test("parseLlamaCppTokensSec: legacy llama.cpp:tokens_second fallback", () => {
  expect(parseLlamaCppTokensSec("llama.cpp:tokens_second 7.77")).toBe(7.8);
  expect(parseLlamaCppTokensSec('llama.cpp:tokens_second{slot="0"} 7.77')).toBe(7.8);
  // current gauge wins over legacy when both present
  const both = "llama.cpp:tokens_second 1.0\nllamacpp:predicted_tokens_seconds 50.0";
  expect(parseLlamaCppTokensSec(both)).toBe(50);
});

test("parseLlamaCppTokensSec: null on absent, zero, and near-miss series", () => {
  expect(parseLlamaCppTokensSec("")).toBeNull();
  expect(parseLlamaCppTokensSec("# nothing but comments\n# llamacpp:predicted_tokens_seconds 9.9")).toBeNull();
  // zero gauge = no active decode -> null (phase logic treats null as idle/loaded)
  expect(parseLlamaCppTokensSec("llamacpp:predicted_tokens_seconds 0")).toBeNull();
  // counters must not be mistaken for the rate gauge
  expect(parseLlamaCppTokensSec("llamacpp:tokens_predicted_total 4096\nllamacpp:predicted_tokens_seconds_total 102")).toBeNull();
  // suffix near-miss: _total variant of the gauge name must not match bare gauge pattern
  expect(parseLlamaCppTokensSec("llamacpp:predicted_tokens_seconds_total 250")).toBeNull();
});
