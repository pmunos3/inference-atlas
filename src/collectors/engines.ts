// Inference engine detection: Ollama, llama.cpp server, vLLM, LM Studio.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { EngineInfo, EngineModelInfo } from "../types";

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
const kindCache = new Map<string, EngineInfo["kind"]>();
let kindCacheLoaded = false;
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
    for (const [u, k] of Object.entries(raw)) {
      if (typeof k === "string") kindCache.set(u, k as EngineInfo["kind"]);
    }
  } catch {
    // absent or corrupt: start empty
  }
}
function rememberKind(url: string, kind: EngineInfo["kind"]): void {
  ensureKindCacheLoaded();
  if (kindCache.get(url) === kind) return;
  kindCache.set(url, kind);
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
  const kind = kindCache.get(clean);
  if (kind) return { kind, url: clean, online: false, models: [], tokensSec: null, phase: "released", error: null };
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
    if (last) rememberKind(clean, last.kind); // persist identity for restarts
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

async function probeOllama(base: string): Promise<EngineInfo | null> {
  const ps = await getJson(`${base}/api/ps`);
  if (!ps || !Array.isArray(ps.models)) return null;
  const models: EngineModelInfo[] = ps.models.map((m: any) => ({
    name: String(m.name ?? "unknown"),
    sizeBytes: typeof m.size === "number" ? m.size : null,
    vramBytes: typeof m.size_vram === "number" ? m.size_vram : null,
    quant: m.details?.quantization_level != null ? String(m.details.quantization_level) : null,
    params: m.details?.parameter_size != null ? String(m.details.parameter_size) : null,
    ctxLen: typeof m.context_length === "number" ? m.context_length : null,
    layersGpu: null,
    layersCpu: null,
    kvCacheBytes: null,
  }));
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
    models.push({
      name: String(modelPath).split("/").pop() ?? "model",
      sizeBytes,
      vramBytes: null,
      quant: props.model_ftype ? String(props.model_ftype).replace(/^Q/, "Q") : null,
      params: props.model_alias ? String(props.model_alias) : null,
      ctxLen: props.default_generation_settings?.n_ctx ?? props.n_ctx ?? null, // n_ctx is nested under dgs in current builds
      layersGpu: props.n_gpu_layers ?? null,
      layersCpu: null,
      kvCacheBytes: null,
    });
  }
  // throughput from /metrics (prometheus) if available
  let tokensSec: number | null = null;
  const metrics = await getText(`${base}/metrics`);
  if (metrics) {
    const m = metrics.match(/llama\.cpp:tokens_second\{[^}]*\}\s+([\d.eE+-]+)/) ?? metrics.match(/llama\.cpp:tokens_second\s+([\d.eE+-]+)/);
    if (m) tokensSec = Math.round(Number(m[1]) * 10) / 10;
  }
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

export async function detectEngines(urls: string[]): Promise<EngineInfo[]> {
  ensureKindCacheLoaded();
  const results: EngineInfo[] = [];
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
      // order matters: ollama first, then llama.cpp, then openai-compatible
      const ollama = await probeOllama(clean);
      if (ollama) { lastKnown.set(clean, ollama); rememberKind(clean, ollama.kind); return void results.push(ollama); }
      const llama = await probeLlamaCpp(clean);
      if (llama) { lastKnown.set(clean, llama); rememberKind(clean, llama.kind); return void results.push(llama); }
      const openai = await probeVllm(clean);
      if (openai) { lastKnown.set(clean, openai); rememberKind(clean, openai.kind); return void results.push(openai); }
    }),
  );
  for (const e of results) {
    if (e.phase === "released") continue; // no metrics refill, no inference probe
    // prefer native metrics; fall back to our own probe measurement
    if (e.tokensSec === null) e.tokensSec = probedTokensSec(e.url);
    probeEngine(e); // fire-and-forget; updates tokensSec for later polls
  }
  return results;
}

export { mb };