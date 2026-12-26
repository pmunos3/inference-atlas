// llama-router contract client.
//
// The router is a FastAPI shim in front of the socket-activated llama.cpp
// backends (built in the sibling workspace). Atlas codes against this
// contract only:
//   GET  /status                     per-model {state, vram_mb, last_request_ts, pid, port}
//   POST /admin/preload?model=<id>   force-load a model
//   POST /admin/unload?model=<id>    stop its backend service
//
// Rule (spec item 2): while the router is healthy, ONE /status poll per
// poll_interval_s replaces per-backend probing — the backend sockets are
// never hit directly, because a direct request would trigger socket
// activation and defeat the host's idle unload.
import type { EngineInfo, EngineModelInfo, RouterModelStatus } from "../types";

const TIMEOUT_MS = 1500;

const base = (u: string): string => u.replace(/\/+$/, "");

async function getJson(url: string, timeoutMs: number): Promise<unknown> {
  const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return await res.json();
}

/**
 * Tolerant /status parser. Accepted shapes (all yield the same list):
 *   {models: {id: {state, vram_mb, last_request_ts, pid, port}}}
 *   {models: [{id|model|name, ...}]}
 *   {id: {...}}                      (bare map)
 *   [{id|model|name, ...}]           (bare array)
 * Missing or extra fields degrade to null/"unknown" — a partial or evolving
 * contract never throws the collector.
 */
export function parseRouterStatus(raw: unknown): RouterModelStatus[] {
  const out: RouterModelStatus[] = [];
  const seen = new Set<string>();
  const num = (v: unknown): number | null =>
    typeof v === "number" && Number.isFinite(v) ? v : null;
  const push = (id: unknown, body: unknown): void => {
    if (typeof id !== "string" || id.length === 0 || seen.has(id)) return;
    seen.add(id);
    const b = (body && typeof body === "object" && !Array.isArray(body) ? body : {}) as Record<string, unknown>;
    const state = typeof b.state === "string" && b.state.length > 0 ? b.state : "unknown";
    // vram_mb is the contract field; tolerate camelCase/short aliases.
    const vram = num(b.vram_mb) ?? num(b.vramMB) ?? num(b.vram);
    out.push({
      id,
      state,
      vramMb: vram,
      lastRequestTs: num(b.last_request_ts) ?? num(b.lastRequestTs),
      pid: num(b.pid),
      port: num(b.port),
      // model_file (router >= 0.4 contract): the GGUF path behind the id —
      // atlas derives sizeBytes + the quant tag from it. Absent -> null.
      modelFile: typeof b.model_file === "string" && b.model_file.trim().length > 0 ? b.model_file.trim() : null,
    });
  };
  const fromArray = (arr: unknown[]): void => {
    for (const m of arr) {
      if (m && typeof m === "object" && !Array.isArray(m)) {
        const o = m as Record<string, unknown>;
        push(o.id ?? o.model ?? o.name, o);
      }
    }
  };
  if (Array.isArray(raw)) {
    fromArray(raw);
  } else if (raw && typeof raw === "object") {
    const top = raw as Record<string, unknown>;
    const models = top.models;
    if (Array.isArray(models)) {
      fromArray(models);
    } else if (models && typeof models === "object") {
      for (const [id, body] of Object.entries(models as Record<string, unknown>)) push(id, body);
    } else {
      // Bare map: {modelId: {state, ...}} — object values only.
      for (const [id, body] of Object.entries(top)) {
        if (body && typeof body === "object" && !Array.isArray(body)) push(id, body);
      }
    }
  }
  return out;
}

/** One /status poll. ok=false when the router is unreachable or malformed. */
export async function fetchRouterStatus(
  routerUrl: string,
  timeoutMs = TIMEOUT_MS,
): Promise<{ ok: boolean; entries: RouterModelStatus[]; error: string | null }> {
  try {
    const entries = parseRouterStatus(await getJson(base(routerUrl) + "/status", timeoutMs));
    return { ok: true, entries, error: null };
  } catch (err) {
    return { ok: false, entries: [], error: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * POST /admin/preload|unload?model=<id>. Preload can block while a
 * socket-activated backend cold-loads (seconds to minutes) — callers pass a
 * generous timeout for it; unload is quick.
 */
export async function routerAdminAction(
  routerUrl: string,
  action: "preload" | "unload",
  model: string,
  timeoutMs = 90_000,
): Promise<{ ok: boolean; via: string; detail: string }> {
  const url = `${base(routerUrl)}/admin/${action}?model=${encodeURIComponent(model)}`;
  const via = `llama-router /admin/${action}`;
  try {
    const res = await fetch(url, { method: "POST", signal: AbortSignal.timeout(timeoutMs) });
    const body = await res.text().catch(() => "");
    if (!res.ok) {
      return { ok: false, via, detail: `HTTP ${res.status}${body ? ` — ${body.slice(0, 120)}` : ""}` };
    }
    return { ok: true, via, detail: body ? body.slice(0, 200) : `${action} ${model} ok` };
  } catch (err) {
    return { ok: false, via, detail: err instanceof Error ? err.message : String(err) };
  }
}

/** Build the router's engine card from one /status snapshot. */
export function routerEngineFromStatus(routerUrl: string, entries: RouterModelStatus[]): EngineInfo {
  const loaded = entries.filter((m) => m.state === "loaded");
  const loading = entries.some((m) => m.state === "loading");
  const models: EngineModelInfo[] = entries.map((m) => ({
    name: m.id,
    sizeBytes: null,
    vramBytes: m.vramMb != null ? Math.round(m.vramMb * 1024 * 1024) : null,
    vramSource: m.vramMb != null ? `llama-router /status vram_mb (${m.state})` : null,
    quant: null,
    params: null,
    ctxLen: null,
    layersGpu: null,
    layersCpu: null,
    kvCacheBytes: null,
  }));
  const anyVram = entries.some((m) => m.vramMb != null);
  return {
    kind: "llama-router",
    url: routerUrl,
    online: true,
    models,
    // The tok/s probe fires a completion at a model id the router may not
    // know — it could force a load. The router owns loading; skip probing.
    tokensSec: null,
    phase: loaded.length > 0 ? "loaded" : loading ? "loading" : "idle",
    error: null,
    router: {
      url: routerUrl,
      models: entries,
      loadedModels: loaded.map((m) => m.id),
      vramUsedBytes: anyVram ? entries.reduce((a, m) => a + (m.vramMb ?? 0), 0) * 1024 * 1024 : null,
      totalModels: entries.length,
    },
  };
}

/** Ports the router reports — the backend sockets atlas must NOT probe. */
export function routerPorts(entries: RouterModelStatus[]): Set<number> {
  const s = new Set<number>();
  for (const m of entries) if (m.port != null) s.add(m.port);
  return s;
}