// Inference engine detection: Ollama, llama.cpp server, vLLM, LM Studio.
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

async function probeOllama(base: string): Promise<EngineInfo | null> {
  const ps = await getJson(`${base}/api/ps`);
  if (!ps || !Array.isArray(ps.models)) return null;
  const models: EngineModelInfo[] = ps.models.map((m: any) => ({
    name: String(m.name ?? "unknown"),
    sizeBytes: typeof m.size === "number" ? m.size : null,
    vramBytes: typeof m.size_vram === "number" ? m.size_vram : null,
    quant: null,
    params: null,
    ctxLen: null,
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
      ctxLen: props.n_ctx ?? null,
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

export async function detectEngines(urls: string[]): Promise<EngineInfo[]> {
  const results: EngineInfo[] = [];
  await Promise.all(
    urls.map(async (base) => {
      const clean = base.replace(/\/+$/, "");
      // order matters: ollama first, then llama.cpp, then openai-compatible
      const ollama = await probeOllama(clean);
      if (ollama) return void results.push(ollama);
      const llama = await probeLlamaCpp(clean);
      if (llama) return void results.push(llama);
      const openai = await probeVllm(clean);
      if (openai) return void results.push(openai);
    }),
  );
  return results;
}

export { mb };