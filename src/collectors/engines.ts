// Inference engine detection: Ollama, llama.cpp server, vLLM, LM Studio.
import { execFile } from "node:child_process";
import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { EngineInfo, EngineModelInfo, RouterModelStatus, RouterRunState } from "../types";
import { fetchRouterStatus, routerEngineFromStatus, routerPorts, routerAdminAction } from "./router";

const TIMEOUT_MS = 1500;

async function getJson(url: string): Promise<any | null> {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

async function getText(url: string): Promise<string | null> {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (!res.ok) return null;
    return await res.text();
  } catch {
    return null;
  }
}

function mb(n: number): number {
  return Math.round(n / (1024 * 1024));
}

// ---------------------------------------------------------------------------
// Engine resource attribution (vram + gpu/cpu layer split).
//
// Engine HTTP APIs are largely silent about where a model actually lives:
//  - ollama /api/ps reports size_vram (weights resident in VRAM) but no
//    layer counts; /api/show exposes <arch>.block_count (total layers).
//  - llama.cpp /props in current builds exposes neither n_gpu_layers nor
//    any VRAM figure.
// So we attribute locally: the serving process is found by matching the
// model path inside /proc/*/cmdline (collectors always run on the engine's
// own host — mirrored nodes collect their own engines), its VRAM footprint
// is summed from `nvidia-smi --query-compute-apps` per pid (a tensor-split
// model shows one row per GPU it spans), and the layer split comes from the
// process's --n-gpu-layers flag clamped to the GGUF block_count — or, for
// ollama, from full-residency inference (size_vram >= size ⇒ all blocks on
// GPU). Everything degrades to null (UI shows —/?) when a source is
// unavailable. All lookups are cached: the UI polls at 1Hz and must not pay
// for nvidia-smi / GGUF reads / /api/show on every snapshot.
// ---------------------------------------------------------------------------

const SMI_TTL_MS = 4000;
const PROC_TTL_MS = 3000;
const GGUF_HEAD_BYTES = 32 * 1024 * 1024; // bounded head read: block_count sits in the first KVs, but general.file_type is written AFTER the tokenizer arrays (~11MB for a 248K-vocab model) — 32MB covers larger vocabs; the walker returns partial results beyond the cut

/** Parse `nvidia-smi --query-compute-apps=pid,used_memory --format=csv,noheader,nounits`
 * output into per-pid VRAM bytes. A pid spans one row per GPU it uses
 * (tensor-split); those rows are summed. */
export function parseSmiVramCsv(text: string): Map<number, number> {
  const byPid = new Map<number, number>();
  for (const line of text.split("\n")) {
    const m = line.trim().match(/^(\d+)\s*,\s*([\d.]+)$/);
    if (!m) continue;
    const pid = parseInt(m[1], 10);
    const mib = parseFloat(m[2]);
    if (!Number.isFinite(pid) || !Number.isFinite(mib) || mib <= 0) continue;
    byPid.set(pid, (byPid.get(pid) ?? 0) + Math.round(mib * 1024 * 1024));
  }
  return byPid;
}

let smiCache: { ts: number; byPid: Map<number, number> } = { ts: 0, byPid: new Map() };

async function smiVramByPid(): Promise<Map<number, number>> {
  const now = Date.now();
  if (now - smiCache.ts < SMI_TTL_MS) return smiCache.byPid;
  smiCache.ts = now; // stamp BEFORE awaiting: a slow call must not stampede
  try {
    const out = await new Promise<string>((resolve, reject) => {
      execFile("nvidia-smi", ["--query-compute-apps=pid,used_memory", "--format=csv,noheader,nounits"], { timeout: 2500 }, (err, stdout) => (err ? reject(err) : resolve(stdout)));
    });
    smiCache.byPid = parseSmiVramCsv(out);
  } catch {
    smiCache.byPid = new Map(); // no nvidia-smi (non-NVIDIA host) — VRAM stays unknown
  }
  return smiCache.byPid;
}

interface LocalProc {
  pid: number;
  cmdline: string;
}

const procCache = new Map<string, { ts: number; hit: LocalProc | null }>();

/** Find the local process serving `modelPath` by scanning /proc/<pid>/cmdline
 * (Linux only; the collector runs on the engine's own host, and socket-
 * activated engines still show the model path in the backend's cmdline).
 * Negative results are cached too, so an engine without a local process
 * doesn't rescan /proc on every poll. */
async function findProcessByModelPath(modelPath: string): Promise<LocalProc | null> {
  if (process.platform !== "linux" || !modelPath) return null;
  const now = Date.now();
  const hit = procCache.get(modelPath);
  if (hit && now - hit.ts < PROC_TTL_MS) return hit.hit;
  let found: LocalProc | null = null;
  try {
    const { readdir, readFile } = await import("node:fs/promises");
    for (const name of await readdir("/proc")) {
      if (!/^\d+$/.test(name)) continue;
      try {
        const raw = await readFile(`/proc/${name}/cmdline`, "utf8");
        if (raw.includes(modelPath)) {
          found = { pid: parseInt(name, 10), cmdline: raw.replace(/\0+/g, " ") };
          break;
        }
      } catch {
        /* process vanished mid-scan */
      }
    }
  } catch {
    /* /proc unreadable */
  }
  procCache.set(modelPath, { ts: now, hit: found });
  return found;
}

/** Parse --n-gpu-layers / -ngl out of a process command line. */
export function parseNglFromCmdline(cmdline: string): number | null {
  const m = cmdline.match(/(?:--n-gpu-layers|-ngl)(?:=|\s+)(\d+)/);
  return m ? parseInt(m[1], 10) : null;
}

/** Parse --ctx-size N / -c N out of a backend command line (token-boundary
 * safe: "--cache-type-k q4_0" must not match the bare -c form). */
export function parseCtxFromCmdline(cmdline: string): number | null {
  const m =
    cmdline.match(/(?:^|\s)--ctx-size(?:=|\s+)(\d+)/) ??
    cmdline.match(/(?:^|\s)-c(?:=|\s+)(\d+)(?=\s|$)/);
  return m ? parseInt(m[1], 10) : null;
}

/** Parse --cache-type-k/-v out of a backend command line (llama.cpp KV-cache
 * quant). Absent flags stay null — callers decide the fallback. */
export function parseCacheTypesFromCmdline(cmdline: string | null): { k: string | null; v: string | null } {
  if (!cmdline) return { k: null, v: null };
  const pick = (name: string): string | null => {
    const m = cmdline.match(new RegExp(`(?:^|\\s)${name}(?:=|\\s+)([A-Za-z0-9_]+)`));
    return m ? m[1].toLowerCase() : null;
  };
  return { k: pick("--cache-type-k"), v: pick("--cache-type-v") };
}

/**
 * Decode rate (tok/s) from a llama.cpp Prometheus /metrics scrape.
 *
 * Current builds (prefix `llamacpp:`) expose the gauge
 * `predicted_tokens_seconds` — the per-decode-cycle average since the last
 * bucket reset — plus the counters `tokens_predicted_total` /
 * `predicted_tokens_seconds_total`. Legacy builds exposed
 * `llama.cpp:tokens_second`. The gauge is the only *live-rate* series a
 * stateless scrape can read, so it is preferred; the legacy name is kept as
 * a fallback. Labelled or bare series both match; the first finite positive
 * value wins. Returns null when no usable series is present.
 */
export function parseLlamaCppTokensSec(metrics: string): number | null {
  // Prometheus comments (# HELP / # TYPE) can contain series names — strip them
  // so only real sample lines are considered.
  const body = metrics
    .split("\n")
    .filter((l) => !l.trimStart().startsWith("#"))
    .join("\n");
  const patterns = [
    /llamacpp:predicted_tokens_seconds(?:\{[^}]*\})?\s+([\d.eE+-]+)(?!\w)/g,
    /llama\.cpp:tokens_second(?:\{[^}]*\})?\s+([\d.eE+-]+)(?!\w)/g,
  ];
  for (const re of patterns) {
    for (const m of body.matchAll(re)) {
      const v = Number(m[1]);
      if (Number.isFinite(v) && v > 0) return Math.round(v * 10) / 10;
    }
  }
  return null;
}

/** Bytes per element for the KV-cache quant types llama.cpp accepts on
 * --cache-type-k/v. q4_0 = 18B per 32-weight block (16B quants + 2B fp16
 * scale); q8_0 = 34B per block. Anything else falls back to the f16 default. */
const KV_BYTES_PER_ELEM: Record<string, number> = { f32: 4, f16: 2, bf16: 2, q8_0: 34 / 32, q4_0: 18 / 32 };

/**
 * KV-cache size estimate, derived locally from GGUF attention geometry ×
 * runtime context × cache quant — NO backend socket involved (the router-first
 * rule survives; inputs come from the model file and the process cmdline).
 *
 *   bytes = ctx × attnLayers × headKv × (keyLen×bpeK + valLen×bpeV)
 *
 * attnLayers counts the blocks that actually hold a KV cache: with
 * recurrent_layers present (hybrid SSM/attention models) only the false
 * entries of the MAIN stack count — the MTP (nextn) tail is excluded, and
 * recurrent layers hold conv/SSM state instead of KV. Without the array every
 * block is an attention block.
 *
 * The quant comes from --cache-type-k/v when the backend cmdline is visible;
 * otherwise f16 (the llama.cpp default) is ASSUMED and the returned source
 * string says so with an asterisk. SSM/indexer state and compute scratch are
 * excluded by design — the source string states that too. Pure function.
 */
export function estimateKvCacheBytes(
  meta: GgufMeta | null | undefined,
  ctxLen: number | null | undefined,
  cacheTypeK: string | null | undefined,
  cacheTypeV: string | null | undefined,
): { bytes: number; source: string } | null {
  if (!meta || meta.blockCount == null || meta.blockCount <= 0) return null;
  const headKv = meta.headCountKv ?? null;
  const keyLen = meta.keyLength ?? null;
  const valLen = meta.valueLength ?? null;
  const ctx = ctxLen ?? null;
  if (headKv == null || headKv <= 0 || keyLen == null || keyLen <= 0 || valLen == null || valLen <= 0) return null;
  if (ctx == null || ctx <= 0) return null;
  const extra = meta.nextnPredictLayers ?? 0;
  const mainLayers = Math.max(1, meta.blockCount - extra);
  let attnLayers: number;
  if (meta.recurrentLayers && meta.recurrentLayers.length > 0) {
    let n = 0;
    for (let i = 0; i < Math.min(mainLayers, meta.recurrentLayers.length); i++) if (!meta.recurrentLayers[i]) n++;
    attnLayers = n;
  } else {
    attnLayers = meta.blockCount;
  }
  if (attnLayers <= 0) return null; // no attention layers → no KV cache
  const kKnown = cacheTypeK != null && KV_BYTES_PER_ELEM[cacheTypeK] != null;
  const vKnown = cacheTypeV != null && KV_BYTES_PER_ELEM[cacheTypeV] != null;
  const bpeK = kKnown ? KV_BYTES_PER_ELEM[cacheTypeK!] : 2; // llama.cpp default: f16
  const bpeV = vKnown ? KV_BYTES_PER_ELEM[cacheTypeV!] : 2;
  const bytes = Math.round(ctx * attnLayers * headKv * (keyLen * bpeK + valLen * bpeV));
  if (!Number.isFinite(bytes) || bytes <= 0) return null;
  const kLabel = kKnown ? cacheTypeK! : `${cacheTypeK ?? "f16"}*`;
  const vLabel = vKnown ? cacheTypeV! : `${cacheTypeV ?? "f16"}*`;
  const assumedNote = !kKnown || !vKnown
    ? ` — * KV quant not reported by the engine (f16 assumed for unreported side${!kKnown && !vKnown ? "s" : ""})`
    : "";
  const source =
    `derived: ${attnLayers} attn layer${attnLayers === 1 ? "" : "s"}` +
    (meta.recurrentLayers && meta.recurrentLayers.length > 0
      ? ` of ${mainLayers} main-stack layers (hybrid — recurrent layers hold SSM state, not KV)`
      : "") +
    ` × ${ctx} ctx × ${headKv} KV head${headKv === 1 ? "" : "s"} × (${keyLen}K+${valLen}V)` +
    ` × ${kLabel}K/${vLabel}V${assumedNote}; excludes SSM/indexer state`;
  return { bytes, source };
}

/** Quant tag from a GGUF filename ("…-Q4_K_M.gguf" → "Q4_K_M"); null when the
 * name carries none (e.g. "…-Mix-33G.gguf"). FALLBACK only: the GGUF
 * general.file_type metadata (see quantFromFileType) is authoritative when
 * the file carries it — the filename is a human convention, the metadata is
 * what the loader itself uses. */
export function quantFromFileName(modelPath: string): string | null {
  const base = modelPath.split("/").pop() ?? "";
  const m = base.match(/-(Q\d+(?:_[A-Za-z0-9]+)*)\.gguf$/i);
  return m ? m[1].toUpperCase() : null;
}

/** Tolerate router-config data quirks: a model_file value of "KEY=/path.gguf"
 * (an env-style prefix leaked into the router config) still resolves to the
 * path part. Anything else passes through; the caller's stat decides. */
export function resolveModelFilePath(raw: string): string | null {
  const s = String(raw ?? "").trim();
  if (!s) return null;
  const m = s.match(/=\s*(\/[^=]+)$/);
  return m ? m[1].trim() : s;
}

function statFileSize(path: string): number | null {
  try {
    return statSync(path).size;
  } catch {
    return null;
  }
}

async function readProcCmdline(pid: number): Promise<string | null> {
  if (process.platform !== "linux") return null;
  try {
    const { readFile } = await import("node:fs/promises");
    return (await readFile(`/proc/${pid}/cmdline`, "utf8")).replace(/\0+/g, " ").trim();
  } catch {
    return null;
  }
}

/** True for GGUF / ollama model_info keys that carry the layer count. */
export function isBlockCountKey(key: string): boolean {
  return (
    key.endsWith(".block_count") ||
    key.endsWith(".layer_count") ||
    key === "block_count" ||
    key === "layer_count" ||
    key === "llama.block_count" ||
    key === "llama.layer_count"
  );
}

/** What the bounded GGUF head read can tell us about a model file. Every
 * field degrades to null independently (a truncated head may still yield
 * block_count but miss a file_type written after huge tokenizer arrays). */
export interface GgufMeta {
  blockCount: number | null;
  fileType: number | null; // general.file_type — the llama_ftype enum value
  arch: string | null; // general.architecture
  expertCount: number | null; // *.expert_count — MoE total experts (>1 ⇒ MoE)
  expertUsedCount: number | null; // *.expert_used_count — experts active per token
  // KV-cache derivation inputs (optional: older heads and test mocks omit
  // them; estimateKvCacheBytes treats a missing field as "unknown").
  headCountKv?: number | null; // *.attention.head_count_kv — KV heads (GQA)
  keyLength?: number | null; // *.attention.key_length — per KV head
  valueLength?: number | null; // *.attention.value_length — per KV head
  recurrentLayers?: boolean[] | null; // *.attention.recurrent_layers — hybrid models: true = SSM layer (holds state, not KV)
  nextnPredictLayers?: number | null; // *.nextn_predict_layers — MTP layers, excluded from the main stack
}

/** llama_ftype enum → display label. Values 0-42 per llama.h (2026-12): the
 * enum GROWS between versions (38+ are recent additions), so unknown or
 * out-of-range values — including the in-memory-only LLAMA_FTYPE_GUESSED
 * flag (1024) — map to null rather than risk a wrong label. Gaps (4-6,
 * 33-35) are removed slots a current quantizer never emits. */
const FTYPE_LABELS: Record<number, string> = {
  0: "F32", 1: "F16", 2: "Q4_0", 3: "Q4_1",
  7: "Q8_0", 8: "Q5_0", 9: "Q5_1",
  10: "Q2_K", 11: "Q3_K_S", 12: "Q3_K_M", 13: "Q3_K_L",
  14: "Q4_K_S", 15: "Q4_K_M", 16: "Q5_K_S", 17: "Q5_K_M", 18: "Q6_K",
  19: "IQ2_XXS", 20: "IQ2_XS", 21: "Q2_K_S", 22: "IQ3_XS", 23: "IQ3_XXS",
  24: "IQ1_S", 25: "IQ4_NL", 26: "IQ3_S", 27: "IQ3_M", 28: "IQ2_S",
  29: "IQ2_M", 30: "IQ4_XS", 31: "IQ1_M", 32: "BF16",
  36: "TQ1_0", 37: "TQ2_0", 38: "MXFP4_MOE", 39: "NVFP4", 40: "Q1_0",
  41: "Q2_0", 42: "F8_E4M3",
};

/** Map a GGUF general.file_type value to its quant label; null for values
 * outside the known enum (version drift degrades to an em-dash, never a
 * wrong label). */
export function quantFromFileType(fileType: number | null): string | null {
  return fileType != null && FTYPE_LABELS[fileType] != null ? FTYPE_LABELS[fileType] : null;
}

/** Minimal GGUF v2/v3 metadata walker: scans the KV section of `head` (a
 * prefix of the model file) and collects block_count, general.file_type,
 * general.architecture and the MoE expert counts. Pure and bounded: every
 * read is length-checked, so a truncated or hostile buffer can never throw
 * or run away — a truncated head yields PARTIAL results (whatever was
 * scanned before the cut), never an exception. */
export function parseGgufMeta(head: Buffer): GgufMeta | null {
  if (head.length < 24 || head.readUInt32LE(0) !== 0x46554747) return null; // "GGUF" magic
  const version = head.readUInt32LE(4);
  if (version !== 2 && version !== 3) return null;
  const kvCount = Number(head.readBigUInt64LE(16));
  const TSIZE: Record<number, number> = { 0: 1, 1: 1, 2: 2, 3: 2, 4: 4, 5: 4, 6: 4, 7: 1, 10: 8, 11: 8, 12: 8 };
  const meta: GgufMeta = {
    blockCount: null, fileType: null, arch: null, expertCount: null, expertUsedCount: null,
    headCountKv: null, keyLength: null, valueLength: null, recurrentLayers: null, nextnPredictLayers: null,
  };
  let off = 24;
  const rdStr = (): string | null => {
    if (off + 8 > head.length) return null;
    const n = Number(head.readBigUInt64LE(off));
    off += 8;
    if (n > head.length - off) return null;
    const s = head.toString("utf8", off, off + n);
    off += n;
    return s;
  };
  for (let i = 0; i < kvCount; i++) {
    const key = rdStr();
    if (key === null || off + 4 > head.length) break; // truncated head → partial results
    const vt = head.readUInt32LE(off);
    off += 4;
    if (vt === 8) {
      const s = rdStr(); // string value — general.architecture lives here
      if (s === null) break;
      if (meta.arch === null && key === "general.architecture") meta.arch = s;
    } else if (vt === 9) {
      // array: element type + count + elements (skip; may be huge — vocab)
      if (off + 12 > head.length) break;
      const et = head.readUInt32LE(off);
      off += 4;
      const cnt = Number(head.readBigUInt64LE(off));
      off += 8;
      // bool arrays ride along when they are small AND named: recurrent_layers
      // marks hybrid SSM layers (which hold state, not KV cache). The generic
      // skip below still advances over the elements either way.
      if (et === 7 && cnt > 0 && cnt <= 8192 && key.endsWith("recurrent_layers") && off + cnt <= head.length) {
        const arr: boolean[] = new Array(cnt);
        for (let j = 0; j < cnt; j++) arr[j] = head[off + j] !== 0;
        meta.recurrentLayers = arr;
      }
      if (et === 8) {
        for (let j = 0; j < cnt; j++)
          if (rdStr() === null) { off = head.length; break; }
      } else {
        const sz = TSIZE[et];
        if (!sz || cnt > (head.length - off) / sz) { off = head.length; break; }
        off += cnt * sz;
      }
    } else if (vt === 4 || vt === 5) {
      // uint32 / int32 — where block_count, file_type and expert counts live
      if (off + 4 > head.length) break;
      const v = head.readUInt32LE(off);
      off += 4;
      if (meta.blockCount === null && isBlockCountKey(key)) meta.blockCount = v >>> 0;
      else if (meta.fileType === null && key === "general.file_type") meta.fileType = v >>> 0;
      else if (meta.expertCount === null && key.endsWith(".expert_count")) meta.expertCount = v >>> 0;
      else if (meta.expertUsedCount === null && key.endsWith(".expert_used_count")) meta.expertUsedCount = v >>> 0;
      else if (meta.headCountKv === null && key.endsWith(".attention.head_count_kv")) meta.headCountKv = v >>> 0;
      else if (meta.keyLength === null && key.endsWith(".attention.key_length")) meta.keyLength = v >>> 0;
      else if (meta.valueLength === null && key.endsWith(".attention.value_length")) meta.valueLength = v >>> 0;
      else if (meta.nextnPredictLayers === null && key.endsWith(".nextn_predict_layers")) meta.nextnPredictLayers = v >>> 0;
    } else {
      const sz = TSIZE[vt];
      if (!sz || off + sz > head.length) break;
      off += sz;
    }
  }
  return meta;
}

/** Back-compat projection: the first block_count in the head, or null. */
export function parseGgufBlockCount(head: Buffer): number | null {
  return parseGgufMeta(head)?.blockCount ?? null;
}

const ggufCache = new Map<string, GgufMeta | null>();

/** Read + parse the GGUF head of a model file (cached by path|mtime|size —
 * the 1Hz UI poll never pays for a file read twice). Null when the file is
 * missing/unreadable or not a GGUF v2/v3. */
async function ggufMetaFor(modelPath: string): Promise<GgufMeta | null> {
  try {
    const { stat, open } = await import("node:fs/promises");
    const st = await stat(modelPath);
    const ck = `${modelPath}|${st.mtimeMs}|${st.size}`;
    if (ggufCache.has(ck)) return ggufCache.get(ck)!;
    const fd = await open(modelPath, "r");
    try {
      const buf = Buffer.alloc(Math.min(st.size, GGUF_HEAD_BYTES));
      await fd.read(buf, 0, buf.length, 0);
      const meta = parseGgufMeta(buf);
      if (ggufCache.size >= 32) ggufCache.delete(ggufCache.keys().next().value!); // bounded
      ggufCache.set(ck, meta);
      return meta;
    } finally {
      await fd.close();
    }
  } catch {
    return null;
  }
}

/** Derive the GPU/CPU layer split for an ollama model. Ollama exposes no
 * n_gpu_layers; when the whole model is VRAM-resident (size_vram >= size)
 * every block is on GPU, otherwise the split is estimated from the weight
 * ratio (KV cache is not modelled — approximation, labelled as such). */
export function deriveOllamaLayers(
  blockCount: number | null,
  sizeBytes: number | null,
  sizeVramBytes: number | null,
): { gpu: number | null; cpu: number | null } {
  if (!blockCount || blockCount <= 0 || !sizeBytes || sizeBytes <= 0 || sizeVramBytes === null) return { gpu: null, cpu: null };
  if (sizeVramBytes >= sizeBytes) return { gpu: blockCount, cpu: 0 };
  const gpu = Math.max(0, Math.min(blockCount, Math.floor(blockCount * (sizeVramBytes / sizeBytes))));
  return { gpu, cpu: blockCount - gpu };
}

/** First layer-count value in an ollama /api/show model_info map. */
export function pickBlockCount(modelInfo: Record<string, number>): number | null {
  for (const [k, v] of Object.entries(modelInfo)) if (isBlockCountKey(k) && Number.isFinite(v)) return v;
  return null;
}

// ---------------------------------------------------------------------------
// router-model augmentation (b550 reporting fixes, 2026-12-26)
//
// The router's /status hands atlas a pid per model — attribution that used to
// require scanning /proc for the model path. Three things the contract alone
// could not tell atlas, now measured locally instead of trusted:
//   · VRAM: the router's vram_mb is a SINGLE-GPU figure (its nvidia-smi map
//     assigns per pid instead of summing, so a --tensor-split 1,1,1 model on
//     3× 3060 reports one GPU's share). smiVramByPid() sums every row for the
//     pid across GPUs — the engine's real footprint.
//   · model_file → sizeBytes (block bar) + quant from GGUF general.file_type
//     (filename tag as fallback) + MoE expert counts from the same head read.
//   · backend cmdline (--n-gpu-layers, --ctx-size) via the pid — read from
//     /proc, NOT a backend socket probe, so the /status-only polling rule
//     (no socket activation, no idle-unload defeat) still holds.
// Everything degrades to the contract value (or null → em-dash) when a source
// is unavailable. Parallel arrays by construction: eng.models[i] corresponds
// to eng.router.models[i] (routerEngineFromStatus builds both from one list).
// ---------------------------------------------------------------------------

export interface RouterAugDeps {
  smiVramByPid?: () => Promise<Map<number, number>>;
  readCmdline?: (pid: number) => Promise<string | null>;
  statSize?: (path: string) => number | null;
  ggufMeta?: (modelPath: string) => Promise<GgufMeta | null>;
}

export async function augmentRouterEngine(
  eng: EngineInfo,
  deps: RouterAugDeps = {},
): Promise<void> {
  const rm = eng.router;
  if (!rm) return;
  const smi = deps.smiVramByPid ?? smiVramByPid;
  const readCmdline = deps.readCmdline ?? readProcCmdline;
  const statSize = deps.statSize ?? statFileSize;
  const ggufMeta = deps.ggufMeta ?? ggufMetaFor;

  let measuredAny = false;
  let usedBytes = 0;
  let anyVram = false;

  for (let i = 0; i < eng.models.length && i < rm.models.length; i++) {
    const mm = eng.models[i];
    const entry = rm.models[i];
    const resident = entry.state === "loaded" || entry.state === "loading";

    // 0. The contract reports vram_mb: 0 for stopped models — that is "no
    //    usage", not a measurement. Keep e.models null so selection filters
    //    (pickEngine) skip non-resident rows.
    if (!resident) {
      mm.vramBytes = null;
      mm.vramSource = null;
    }

    // 1. measured VRAM for the resident model's pid (summed across GPUs)
    let measured: number | null = null;
    if (resident && entry.pid != null) {
      const smiMap = await smi();
      measured = smiMap.get(entry.pid) ?? null;
      if (measured != null) {
        mm.vramBytes = measured;
        mm.vramSource = `nvidia-smi process memory (pid ${entry.pid}, summed across GPUs)`;
        measuredAny = true;
      }
    }

    // 2. model file: size (block bar) + quant from GGUF metadata (filename
    //    as fallback) + MoE expert counts
    const rawFile = entry.modelFile ?? null;
    const filePath = rawFile ? resolveModelFilePath(rawFile) : null;
    let blockCount: number | null = null;
    let ggMeta: GgufMeta | null = null;
    if (filePath) {
      const size = statSize(filePath);
      if (size != null) mm.sizeBytes = size;
      ggMeta = await ggufMeta(filePath);
      const meta = ggMeta;
      // file_type is what the loader itself uses — authoritative over the
      // filename convention; a misnamed file gets its true label.
      const ftQuant = quantFromFileType(meta?.fileType ?? null);
      const fileQuant = quantFromFileName(filePath);
      if (ftQuant != null) {
        mm.quant = ftQuant;
        mm.quantSource = `GGUF general.file_type=${meta!.fileType}${meta?.arch ? ` (arch ${meta.arch})` : ""}`;
      } else if (fileQuant != null) {
        mm.quant = fileQuant;
        mm.quantSource = "filename Q-tag (GGUF metadata silent)";
      }
      if (meta?.expertCount != null && meta.expertCount > 1) {
        mm.moeExperts = meta.expertCount;
        mm.moeActive = meta.expertUsedCount;
      }
      blockCount = meta?.blockCount ?? null;
    }

    // 3. backend cmdline via the pid: layer split + context size
    let ngl: number | null = null;
    let ctx: number | null = null;
    let cacheK: string | null = null;
    let cacheV: string | null = null;
    if (entry.pid != null) {
      const cl = await readCmdline(entry.pid);
      if (cl) {
        ngl = parseNglFromCmdline(cl);
        ctx = parseCtxFromCmdline(cl);
        const ct = parseCacheTypesFromCmdline(cl);
        cacheK = ct.k;
        cacheV = ct.v;
      }
    }
    if (ctx != null) {
      mm.ctxLen = ctx;
      mm.ctxSource = `backend cmdline --ctx-size (pid ${entry.pid})`;
    }

    // KV-cache estimate: GGUF attention geometry × runtime ctx × cache quant
    // from the backend cmdline. Local derivation only — no backend socket is
    // touched, so the router-first rule survives (provenance rides on the
    // pill tooltip via kvSource).
    const kvEst = estimateKvCacheBytes(ggMeta, ctx, cacheK, cacheV);
    if (kvEst) {
      mm.kvCacheBytes = kvEst.bytes;
      mm.kvSource = kvEst.source;
    }

    // 4. layer split: cmdline ngl clamped to the GGUF block count; else the
    //    residency heuristic used for direct engines.
    const vramForLayers = measured ?? (entry.vramMb != null ? entry.vramMb * 1024 * 1024 : null);
    if (ngl != null && blockCount != null) {
      mm.layersGpu = Math.min(ngl, blockCount);
      mm.layersCpu = Math.max(0, blockCount - mm.layersGpu);
      mm.layersSource =
        ngl >= blockCount
          ? `--n-gpu-layers ${ngl} ≥ ${blockCount} GGUF blocks — full offload to GPU`
          : `--n-gpu-layers ${ngl} of ${blockCount} GGUF blocks`;
    } else if (ngl != null) {
      mm.layersGpu = ngl;
      mm.layersCpu = null;
      mm.layersSource = `--n-gpu-layers ${ngl} (GGUF block count unknown)`;
    } else {
      const layers = deriveOllamaLayers(blockCount, mm.sizeBytes, vramForLayers);
      if (layers.gpu != null) {
        mm.layersGpu = layers.gpu;
        mm.layersCpu = layers.cpu;
        mm.layersSource =
          layers.cpu === 0
            ? `full VRAM residency (measured ≥ size) — ${layers.gpu}/${layers.gpu} blocks on GPU`
            : `estimated from weight ratio (approximation) — ${layers.gpu}/${layers.gpu + layers.cpu} blocks`;
      }
    }

    // 5. card total: measured footprint where known, contract vram_mb elsewhere
    if (measured != null) usedBytes += measured;
    if (entry.vramMb != null) anyVram = true;
    if (measured == null && entry.vramMb != null) usedBytes += entry.vramMb * 1024 * 1024;
  }

  rm.vramUsedBytes = measuredAny || anyVram ? usedBytes : null;
}

const showCache = new Map<string, Record<string, number> | null>();

/** /api/show model_info for an ollama model (cached per name+digest): the
 * only HTTP source of the total layer count. */
async function ollamaBlockCount(base: string, name: string, digest: string): Promise<number | null> {
  const ck = `${base}|${name}|${digest}`;
  if (showCache.has(ck)) {
    // cached null = a previous /api/show failed (404/unreachable) — return
    // null, do NOT feed it to pickBlockCount (Object.entries(null) throws;
    // exposed 2026-12-26 by the stale-tok/s test's 404-ing mock).
    const cached = showCache.get(ck);
    return cached ? pickBlockCount(cached) : null;
  }
  let info: Record<string, number> | null = null;
  try {
    const res = await fetch(`${base}/api/show`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (res.ok) {
      const j: any = await res.json();
      info = {};
      for (const [k, v] of Object.entries((j?.model_info ?? {}) as Record<string, unknown>)) if (typeof v === "number") info[k] = v;
    }
  } catch {
    /* unreachable — layer split stays unknown */
  }
  if (showCache.size >= 64) showCache.delete(showCache.keys().next().value!); // bounded
  showCache.set(ck, info);
  return info ? pickBlockCount(info) : null;
}

// ---------------------------------------------------------------------------
// Token-rate measurement: these engines expose no token counters over plain
// HTTP (llama.cpp /metrics needs --metrics, ollama has none here), so Atlas
// measures throughput itself with a tiny probe transaction every
// tokenProbeS seconds. Fire-and-forget: results land in EngineInfo.tokensSec
// on a later poll. Ollama returns exact eval_count/eval_duration; for
// OpenAI-compatible servers we time wall clock against usage tokens.
// ---------------------------------------------------------------------------

const PROBE_PROMPT = "The quick brown fox";
const PROBE_TOKENS = 24;
const PROBE_TIMEOUT_MS = 30_000;

interface ProbeState {
  tokensSec: number | null;
  ts: number;
  inFlight: boolean;
  nextDue: number;
}

const probeState = new Map<string, ProbeState>();
let probeIntervalS = 0;

// ---- release state (VRAM release / idle-unload support) -------------------
// A released engine gets ZERO monitoring traffic: detectEngines skips it and
// probeEngine refuses it, so host-side idle mechanisms (systemd
// socket-proxyd --exit-idle-time, manual unit stops, ollama keep_alive
// expiry) can actually fire instead of being reset by our polls. Seeded from
// config (released_urls); the server persists changes via saveConfigChanges.
const releasedUrls = new Set<string>();
const lastKnown = new Map<string, EngineInfo>();

// ---- engine kind cache ------------------------------------------------------
// Released engines receive ZERO probes, so the in-memory lastKnown map alone
// would leave them invisible in the inference view after a restart. Persist
// url→kind so a released engine keeps its identity (and its card) across restarts.
export interface KindCacheEntry { kind: EngineInfo["kind"]; source: "router" | "direct" }
// Kinds the router can own: their cache entries are mode-bound (spec item 5 —
// an entry discovered in a different mode is stale and invalidated on load).
// ollama/vllm/lmstudio are always direct-probed, so they survive either mode.
export const ROUTER_SWAPPABLE_KINDS = new Set<EngineInfo["kind"]>(["llamacpp", "llama-router"]);
export function kindCacheValidForMode(e: KindCacheEntry, mode: "router" | "direct"): boolean {
  return e.source === mode || !ROUTER_SWAPPABLE_KINDS.has(e.kind);
}
const kindCache = new Map<string, KindCacheEntry>();
let kindCacheLoaded = false;
// Set by detectEngines() before any cache load: which discovery mode is active.
let routerModeConfigured = false;
function kindCachePath(): string {
  if (process.env.INFERENCE_ATLAS_KIND_CACHE) return process.env.INFERENCE_ATLAS_KIND_CACHE;
  // keep test runs out of the real config dir (bun test sets NODE_ENV=test)
  if (process.env.NODE_ENV === "test") return join(tmpdir(), "inference-atlas-test-cache.json");
  return join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "inference-atlas", "engines-cache.json");
}
function ensureKindCacheLoaded(): void {
  if (kindCacheLoaded) return;
  kindCacheLoaded = true;
  try {
    const raw = JSON.parse(readFileSync(kindCachePath(), "utf8")) as Record<string, unknown>;
    const mode: "router" | "direct" = routerModeConfigured ? "router" : "direct";
    for (const [u, k] of Object.entries(raw)) {
      // Legacy format was a bare kind string (always direct-probed); current
      // format is {kind, source}. Entries from a different mode are invalid
      // for router-swappable kinds (spec item 5).
      let entry: KindCacheEntry | null = null;
      if (typeof k === "string") entry = { kind: k as EngineInfo["kind"], source: "direct" };
      else if (k && typeof k === "object" && typeof (k as { kind?: unknown }).kind === "string") {
        const o = k as { kind: string; source?: unknown };
        entry = { kind: o.kind as EngineInfo["kind"], source: o.source === "router" ? "router" : "direct" };
      }
      if (entry && kindCacheValidForMode(entry, mode)) kindCache.set(u, entry);
    }
  } catch {
    // absent or corrupt: start empty
  }
}
function rememberKind(url: string, kind: EngineInfo["kind"], source: "router" | "direct" = "direct"): void {
  ensureKindCacheLoaded();
  const prev = kindCache.get(url);
  if (prev && prev.kind === kind && prev.source === source) return;
  kindCache.set(url, { kind, source });
  try {
    const p = kindCachePath();
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, JSON.stringify(Object.fromEntries(kindCache), null, 2));
  } catch {
    // best effort: monitoring must never die on cache I/O
  }
}
export function releasedStubFor(clean: string): EngineInfo | null {
  ensureKindCacheLoaded();
  const last = lastKnown.get(clean);
  if (last) return { ...last, online: false, models: [], tokensSec: null, phase: "released", error: null };
  const c = kindCache.get(clean);
  if (c) return { kind: c.kind, url: clean, online: false, models: [], tokensSec: null, phase: "released", error: null };
  return null;
}

const stripUrl = (u: string): string => u.replace(/\/+$/, "");

export function seedReleased(urls: string[]): void {
  releasedUrls.clear();
  for (const u of urls) releasedUrls.add(stripUrl(u));
}
export function setEngineReleased(url: string, released: boolean): void {
  const clean = stripUrl(url);
  if (released) {
    releasedUrls.add(clean);
    const last = lastKnown.get(clean);
    // persist identity for restarts; source reflects how the kind was found
    if (last) rememberKind(clean, last.kind, last.kind === "llama-router" ? "router" : "direct");
  } else {
    releasedUrls.delete(clean);
  }
}
export function __resetEngineState(): void {
  // test hook: simulate a process restart (memory cleared, cache reloaded lazily)
  releasedUrls.clear();
  lastKnown.clear();
  kindCache.clear();
  kindCacheLoaded = false;
  routerModeConfigured = false;
  routerCache = null;
  lastRouterRun = null;
}
export function isEngineReleased(url: string): boolean {
  return releasedUrls.has(stripUrl(url));
}
export function releasedList(): string[] {
  return [...releasedUrls];
}

export function setProbeInterval(sec: number): void {
  probeIntervalS = sec;
}

async function runProbe(base: string, kind: string, model: string): Promise<number | null> {
  const t0 = Date.now();
  if (kind === "ollama") {
    const res = await fetch(`${base}/api/generate`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model,
        prompt: PROBE_PROMPT,
        stream: false,
        options: { num_predict: PROBE_TOKENS, temperature: 0 },
      }),
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    });
    if (!res.ok) return null;
    const j = (await res.json()) as { eval_count?: number; eval_duration?: number };
    const ms = Date.now() - t0;
    if (j.eval_count && j.eval_duration && j.eval_duration > 0) return j.eval_count / (j.eval_duration / 1e9);
    if (j.eval_count && ms > 0) return (j.eval_count * 1000) / ms;
    return null;
  }
  // OpenAI-compatible: llama.cpp, vLLM, LM Studio. llama.cpp ignores the
  // model name and serves its loaded model.
  const res = await fetch(`${base}/v1/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model: "atlas-probe",
      prompt: PROBE_PROMPT,
      max_tokens: PROBE_TOKENS,
      stream: false,
      temperature: 0,
    }),
    signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
  });
  if (!res.ok) return null;
  const j = (await res.json()) as {
    usage?: { completion_tokens?: number };
    timings?: { predicted_per_second?: number };
  };
  const ms = Date.now() - t0;
  // Prefer the server's own decode timing (llama.cpp `timings`): wall clock
  // includes queue wait behind real traffic (--parallel 1) and reads as a
  // crawl even when decode is fast.
  const native = j.timings?.predicted_per_second;
  if (native && native > 0) return native;
  const n = j.usage?.completion_tokens;
  if (n && ms > 0) return (n * 1000) / ms;
  return null;
}

/** Kick a probe transaction for an engine if due. Never throws, never awaits. */
export function probeEngine(e: EngineInfo): void {
  if (probeIntervalS <= 0) return;
  if (!e.online || e.models.length === 0) return;
  if (e.url.startsWith("demo://")) return;
  if (releasedUrls.has(e.url.replace(/\/+$/, ""))) return; // released — no inference traffic
  let st = probeState.get(e.url);
  if (!st) {
    st = { tokensSec: null, ts: 0, inFlight: false, nextDue: 0 };
    probeState.set(e.url, st);
  }
  const now = Date.now();
  if (st.inFlight || now < st.nextDue) return;
  const intervalMs = probeIntervalS * 1000;
  if (st.ts > 0 && now - st.ts < intervalMs) return;
  st.inFlight = true;
  const base = e.url.replace(/\/+$/, "");
  const model = e.models[0].name;
  runProbe(base, e.kind, model)
    .then((tps) => {
      st.tokensSec = tps !== null ? Math.round(tps * 10) / 10 : null;
    })
    .catch(() => {
      st.tokensSec = null;
    })
    .finally(() => {
      st.inFlight = false;
      st.ts = Date.now();
      // stagger engines so probes don't pile up on the same host
      st.nextDue = Date.now() + ((e.url.length * 91) % Math.max(1, Math.floor(intervalMs / 2)));
    });
}

export function probedTokensSec(url: string): number | null {
  return probeState.get(url)?.tokensSec ?? null;
}

/**
 * Token-rate lifecycle for one engine (b550 fix, 2026-12-26): a measured rate
 * describes the model that was resident WHEN it was measured. When the engine
 * goes idle — ollama's keep_alive expiry, a router model switch — the last
 * rate is stale, so drop it AND reset the probe slot (the next load re-measures
 * immediately instead of waiting out an interval). Released/router engines are
 * managed elsewhere and skipped.
 */
function applyTokenState(e: EngineInfo): void {
  if (e.phase === "released" || e.kind === "llama-router") return;
  if (e.models.length === 0) {
    const st = probeState.get(e.url);
    if (st) {
      st.tokensSec = null;
      st.ts = 0;
      st.nextDue = 0;
    }
    e.tokensSec = null;
    return;
  }
  if (e.tokensSec === null) e.tokensSec = probedTokensSec(e.url);
  probeEngine(e);
}

async function probeOllama(base: string): Promise<EngineInfo | null> {
  const ps = await getJson(`${base}/api/ps`);
  if (!ps || !Array.isArray(ps.models)) return null;
  const models: EngineModelInfo[] = await Promise.all(
    ps.models.map(async (m: any) => {
      const name = String(m.name ?? "unknown");
      const size = typeof m.size === "number" ? m.size : null;
      const sizeVram = typeof m.size_vram === "number" ? m.size_vram : null;
      const digest = typeof m.digest === "string" ? m.digest : "";
      // layer split: /api/show block_count + residency inference (ollama
      // exposes no n_gpu_layers over HTTP)
      const blockCount = await ollamaBlockCount(base, name, digest);
      const layers = deriveOllamaLayers(blockCount, size, sizeVram);
      return {
        name,
        sizeBytes: size,
        vramBytes: sizeVram,
        vramSource: sizeVram !== null ? "ollama /api/ps size_vram — model weights resident in VRAM" : null,
        quant: m.details?.quantization_level != null ? String(m.details.quantization_level) : null,
        params: m.details?.parameter_size != null ? String(m.details.parameter_size) : null,
        ctxLen: typeof m.context_length === "number" ? m.context_length : null,
        layersGpu: layers.gpu,
        layersCpu: layers.cpu,
        layersSource:
          layers.gpu !== null
            ? layers.cpu === 0
              ? `full VRAM residency (size_vram ≥ size) — ${layers.gpu}/${layers.gpu} blocks on GPU`
              : `estimated from weight ratio (approximation) — ${layers.gpu}/${layers.gpu + layers.cpu} blocks`
            : null,
        kvCacheBytes: null,
      };
    }),
  );
  return { kind: "ollama", url: base, online: true, models, tokensSec: null, phase: models.length > 0 ? "loaded" : "idle", error: null };
}

async function probeLlamaCpp(base: string): Promise<EngineInfo | null> {
  const props = await getJson(`${base}/props`);
  if (!props || typeof props !== "object" || !("default_generation_settings" in props)) return null;
  const models: EngineModelInfo[] = [];
  const modelPath = props.model_path ?? props.path ?? null;
  if (modelPath) {
    let sizeBytes: number | null = null;
    try {
      const { statSync } = await import("node:fs");
      sizeBytes = statSync(String(modelPath)).size;
    } catch {
      // path may be on another host or unreadable
    }
    // GGUF head (cached): block_count for the layer split, file_type as the
    // quant fallback, expert counts for the MoE badge.
    const meta = await ggufMetaFor(String(modelPath));
    // Resource attribution: /props in current builds reports neither VRAM
    // nor n_gpu_layers, so find the local serving process (model path in
    // cmdline — works through socket-activation proxies), sum its nvidia-smi
    // footprint across GPUs, and derive the layer split from --n-gpu-layers
    // clamped to the GGUF block_count.
    let vramBytes: number | null = null;
    let vramSource: string | null = null;
    let layersGpu: number | null = typeof props.n_gpu_layers === "number" ? props.n_gpu_layers : null;
    let layersCpu: number | null = null;
    let layersSource: string | null = null;
    // quant: the server's own ftype report is authoritative; numeric values
    // map through the llama_ftype table, strings pass through. The GGUF
    // general.file_type is the fallback when /props is silent.
    let quant: string | null = null;
    let quantSource: string | null = null;
    if (props.model_ftype != null) {
      if (typeof props.model_ftype === "number") {
        quant = quantFromFileType(props.model_ftype);
        if (quant != null) quantSource = `llama.cpp /props model_ftype=${props.model_ftype}`;
      } else {
        quant = String(props.model_ftype);
        quantSource = "llama.cpp /props model_ftype";
      }
    }
    if (quant == null && meta != null) {
      const q = quantFromFileType(meta.fileType);
      if (q != null) {
        quant = q;
        quantSource = `GGUF general.file_type=${meta.fileType}`;
      }
    }
    const proc = await findProcessByModelPath(String(modelPath));
    if (proc) {
      const smi = await smiVramByPid();
      const vram = smi.get(proc.pid);
      if (vram != null) {
        vramBytes = vram;
        vramSource = `nvidia-smi process memory (pid ${proc.pid}, summed across GPUs)`;
      }
      const ngl = parseNglFromCmdline(proc.cmdline);
      const blockCount = meta?.blockCount ?? null;
      if (ngl !== null && blockCount !== null) {
        layersGpu = Math.min(ngl, blockCount);
        layersCpu = Math.max(0, blockCount - layersGpu);
        layersSource =
          ngl >= blockCount
            ? `--n-gpu-layers ${ngl} ≥ ${blockCount} GGUF blocks — full offload to GPU`
            : `--n-gpu-layers ${ngl} of ${blockCount} GGUF blocks`;
      }
    }
    const ctxLen = (props.default_generation_settings?.n_ctx ?? props.n_ctx ?? null) as number | null;
    const ct = parseCacheTypesFromCmdline(proc?.cmdline ?? null);
    const kvEst = estimateKvCacheBytes(meta, ctxLen, ct.k, ct.v);
    models.push({
      name: String(modelPath).split("/").pop() ?? "model",
      sizeBytes,
      vramBytes,
      vramSource,
      quant,
      quantSource,
      moeExperts: meta?.expertCount != null && meta.expertCount > 1 ? meta.expertCount : null,
      moeActive: meta?.expertCount != null && meta.expertCount > 1 ? meta.expertUsedCount : null,
      params: props.model_alias ? String(props.model_alias) : null,
      ctxLen, // n_ctx is nested under dgs in current builds
      layersGpu,
      layersCpu,
      layersSource,
      kvCacheBytes: kvEst?.bytes ?? null,
      kvSource: kvEst?.source ?? null,
    });
  }
  // throughput from /metrics (prometheus) if available. Current builds emit
  // `llamacpp:`-prefixed series: the gauge predicted_tokens_seconds is the
  // per-decode-cycle average since the last bucket reset (a live-rate proxy);
  // legacy builds emitted `llama.cpp:tokens_second`. Keep both, gauge first.
  let tokensSec: number | null = null;
  const metrics = await getText(`${base}/metrics`);
  if (metrics) tokensSec = parseLlamaCppTokensSec(metrics);
  const phase = models.length > 0 ? (tokensSec && tokensSec > 0 ? "decode" : "loaded") : "idle";
  return { kind: "llamacpp", url: base, online: true, models, tokensSec, phase, error: null };
}

async function probeVllm(base: string): Promise<EngineInfo | null> {
  const models = await getJson(`${base}/v1/models`);
  if (!models || !Array.isArray(models.data)) return null;
  // vLLM also serves /health and prometheus /metrics; distinguish from LM Studio by /version? keep simple:
  const health = await getJson(`${base}/health`);
  const kind = health !== null ? "vllm" : "lmstudio";
  const out: EngineModelInfo[] = models.data.map((m: any) => ({
    name: String(m.id ?? "unknown"),
    sizeBytes: null,
    vramBytes: null,
    quant: null,
    params: null,
    ctxLen: m.max_model_length ?? null,
    layersGpu: null,
    layersCpu: null,
    kvCacheBytes: null,
  }));
  let tokensSec: number | null = null;
  const metrics = await getText(`${base}/metrics`);
  if (metrics) {
    const m = metrics.match(/vllm:generation_tokens_total\{[^}]*\}\s+([\d.eE+-]+)/);
    if (m) tokensSec = Number(m[1]); // cumulative; UI shows delta
  }
  return { kind: kind as EngineInfo["kind"], url: base, online: true, models: out, tokensSec, phase: out.length > 0 ? "loaded" : "idle", error: null };
}

export interface UnloadResult { ok: boolean; via: string; detail: string }

/**
 * Ask an engine to release its models from VRAM.
 *  - ollama: POST /api/generate {model, keep_alive: 0} per loaded model —
 *    the documented immediate-unload path.
 *  - openai-compatible (llama.cpp, vLLM): POST /release where the build
 *    supports it; otherwise "idle-pause" — the caller stops ALL monitoring
 *    traffic so the host's own idle-release can fire.
 * Demo engines are no-ops (ok:false).
 */
export async function unloadEngine(e: EngineInfo): Promise<UnloadResult> {
  const base = stripUrl(e.url);
  if (base.startsWith("demo://")) return { ok: false, via: "none", detail: "demo engine" };
  if (e.kind === "llama-router") {
    // The router owns model-swap policy: unload = /admin/unload per resident
    // model (spec). Never touch the backend sockets directly.
    const targets = (e.router?.models ?? [])
      .filter((m) => m.state === "loaded" || m.state === "loading")
      .map((m) => m.id);
    if (targets.length === 0) return { ok: true, via: "llama-router", detail: "no models resident — nothing to unload" };
    let okAll = true;
    const details: string[] = [];
    for (const id of targets) {
      const r = await routerAdminAction(base, "unload", id, 20_000);
      okAll = okAll && r.ok;
      details.push(`${id}: ${r.detail}`);
    }
    return { ok: okAll, via: "llama-router /admin/unload", detail: details.join("; ").slice(0, 300) };
  }
  if (e.kind === "ollama") {
    let loaded: string[] = [];
    try {
      const r = await fetch(base + "/api/ps", { signal: AbortSignal.timeout(5_000) });
      if (r.ok) {
        const ps = (await r.json()) as { models?: { name?: string }[] };
        loaded = Array.isArray(ps.models)
          ? ps.models.map((m) => String(m.name ?? "")).filter(Boolean)
          : [];
      }
    } catch { /* unreachable — treat as nothing loaded */ }
    if (loaded.length === 0) return { ok: true, via: "idle-pause", detail: "no models resident" };
    for (const name of loaded) {
      try {
        await fetch(base + "/api/generate", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ model: name, keep_alive: 0 }),
          signal: AbortSignal.timeout(30_000),
        });
      } catch { /* keep going with the rest */ }
    }
    return { ok: true, via: "keep_alive=0", detail: `unloaded ${loaded.length} model(s)` };
  }
  try {
    const r = await fetch(base + "/release", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
      signal: AbortSignal.timeout(8_000),
    });
    if (r.ok) return { ok: true, via: "native /release", detail: `HTTP ${r.status}` };
    return { ok: true, via: "idle-pause", detail: `no native release (HTTP ${r.status}) — monitoring paused so host idle-release can fire` };
  } catch {
    return { ok: true, via: "idle-pause", detail: "engine unreachable — monitoring paused" };
  }
}

// ---- llama-router mode (spec) ------------------------------------------------
// When a router is configured it is the authoritative source for the
// llama.cpp-backed models: ONE GET /status per poll_interval_s replaces the
// per-backend polling, and the backend sockets the router reports are never
// probed directly (a direct hit would trigger socket activation and defeat
// the idle unload). Unreachable router -> documented fallback: the direct
// per-backend discovery below, with the fallback logged for the UI.
interface RouterCache { ts: number; ok: boolean; entries: RouterModelStatus[]; error: string | null }
let routerCache: RouterCache | null = null;
let lastRouterRun: RouterRunState | null = null;
export function getRouterRun(): RouterRunState | null {
  return lastRouterRun;
}

function portOf(url: string): number | null {
  try {
    const p = new URL(url).port;
    return p ? parseInt(p, 10) : null;
  } catch {
    return null;
  }
}

/** Probe one engine URL directly (the no-router discovery path). */
async function probeOneEngine(clean: string): Promise<EngineInfo | null> {
  // order matters: ollama first, then llama.cpp, then openai-compatible
  const ollama = await probeOllama(clean);
  if (ollama) { lastKnown.set(clean, ollama); rememberKind(clean, ollama.kind); return ollama; }
  const llama = await probeLlamaCpp(clean);
  if (llama) { lastKnown.set(clean, llama); rememberKind(clean, llama.kind); return llama; }
  const openai = await probeVllm(clean);
  if (openai) { lastKnown.set(clean, openai); rememberKind(clean, openai.kind); return openai; }
  return null;
}

/** Emit released stubs for engine URLs the current mode does not cover. */
function stubReleased(urls: string[], results: EngineInfo[], skipPorts: Set<number>): void {
  for (const u of urls) {
    const clean = u.replace(/\/+$/, "");
    if (!releasedUrls.has(clean)) continue;
    if (skipPorts.has(portOf(u) ?? -1)) continue; // the router covers this backend
    if (results.find((r) => r.url === clean)) continue;
    const stub = releasedStubFor(clean);
    if (stub) results.push(stub);
  }
}

export async function detectEngines(
  urls: string[],
  router?: { url: string; pollIntervalS: number } | null,
): Promise<EngineInfo[]> {
  routerModeConfigured = !!router;
  ensureKindCacheLoaded();
  const results: EngineInfo[] = [];
  if (router) {
    const rClean = stripUrl(router.url);
    if (releasedUrls.has(rClean)) {
      // Released router: ZERO traffic — no /status polls at all.
      lastRouterRun = { mode: "router", url: router.url, error: null, ts: Date.now() };
      const stub = releasedStubFor(rClean);
      if (stub) results.push(stub);
      stubReleased(urls, results, new Set());
      return results;
    }
    // Throttled poll: at most one /status fetch per poll_interval_s no matter
    // how often the snapshot loop calls us (the UI polls at 1-10 Hz).
    const now = Date.now();
    const windowMs = Math.max(1, router.pollIntervalS) * 1000;
    if (!routerCache || now - routerCache.ts >= windowMs) {
      const st = await fetchRouterStatus(router.url);
      routerCache = { ts: now, ok: st.ok, entries: st.entries, error: st.error };
    }
    if (routerCache.ok) {
      lastRouterRun = { mode: "router", url: router.url, error: null, ts: now };
      const eng = routerEngineFromStatus(router.url, routerCache.entries);
      // Measure what the contract cannot know: cross-GPU VRAM for the
      // resident pid, model_file → size/quant, backend cmdline → ctx/layers.
      await augmentRouterEngine(eng);
      rememberKind(rClean, "llama-router", "router");
      lastKnown.set(rClean, eng);
      results.push(eng);
      // Backend sockets the router reports are NEVER touched directly; every
      // other engine URL (ollama, vLLM, ...) is still probed as before.
      const ports = routerPorts(routerCache.entries);
      const rest = urls.filter((u) => {
        const clean = u.replace(/\/+$/, "");
        return !releasedUrls.has(clean) && clean !== rClean && !ports.has(portOf(u) ?? -1);
      });
      const probed = await Promise.all(rest.map(probeOneEngine));
      for (const p of probed) {
        if (!p) continue;
        results.push(p);
        applyTokenState(p);
      }
      stubReleased(urls, results, ports);
      return results;
    }
    // Router unreachable -> fallback (spec item 3): direct discovery + UI log.
    lastRouterRun = { mode: "fallback", url: router.url, error: routerCache.error, ts: now };
  }
  await Promise.all(
    urls.map(async (base) => {
      const clean = base.replace(/\/+$/, "");
      if (releasedUrls.has(clean)) {
        // Released: zero traffic — emit the cached shape (memory first, then
        // the persisted kind cache) so monitoring cannot reset the host
        // idle-release timers and the card survives restarts.
        const stub = releasedStubFor(clean);
        if (stub) results.push(stub);
        return;
      }
      const e = await probeOneEngine(clean);
      if (e) results.push(e);
    }),
  );
  // Token-rate lifecycle for every engine (released/router handled inside):
  // idle engines drop the stale measured rate instead of re-advertising it.
  for (const e of results) applyTokenState(e);
  return results;
}

export { mb };