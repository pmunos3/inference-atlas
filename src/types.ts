// Shared data types for Inference Atlas snapshots.

export type GpuRole = "inference" | "display";

export interface GpuInfo {
  /** Vendor-local identifier, NOT a cross-vendor UID: the nvidia-smi index
   *  for NVIDIA rows, the DRM card number for AMD rows. Can collide across
   *  vendors on a mixed host; no consumer keys off it (review 636fe58). */
  index: number;
  vendor: "nvidia" | "amd" | "intel" | "unknown";
  name: string;
  vramTotalMb: number | null;
  vramUsedMb: number | null;
  utilPct: number | null;
  tempC: number | null;
  powerDrawW: number | null;
  powerLimitW: number | null;
  pcieGen: number | null;
  pcieWidth: number | null;
  /** true when this GPU drives a display (nvidia-smi display_active / sysfs). */
  displayActive: boolean | null;
  /** "display" = OS/desktop use only; "inference" = LLM workload. */
  role: GpuRole;
}

export interface CoreLoad {
  idx: number;
  pct: number;
}

export interface CpuInfo {
  model: string;
  cores: number;
  threads: number;
  loadPct: number | null;
  perCore: CoreLoad[];
  clockMHz: number | null;
  tempC: number | null;
  /** CPU package power (W) via RAPL energy-counter delta; null when no readable package zone. */
  powerW: number | null;
}

export interface DimmSlot {
  slot: string;
  sizeMb: number | null;
  speedMts: number | null;
  type: string | null;
  populated: boolean;
  /** Estimated MB in use on this module (proportional share of system usage). */
  usedMb?: number | null;
}

export interface MemInfo {
  totalKb: number;
  freeKb: number;
  availableKb: number;
  cachedKb: number;
  buffersKb: number;
  swapTotalKb: number;
  swapFreeKb: number;
  dimms: DimmSlot[];
  dimmSource: "dmidecode" | "unavailable";
}

export interface DiskInfo {
  name: string;
  model: string;
  transport: string;
  sizeBytes: number;
  mountpoint: string | null;
  usedBytes: number | null;
  readMBs: number | null;
  writeMBs: number | null;
  tempC: number | null;
  holdsModel: boolean;
}

export interface NetworkIfaceInfo {
  name: string;
  type: "eth" | "wifi";
  /** sysfs operstate: up | down | lowerlayerdown | unknown | ... */
  state: string;
  carrier: boolean;
  mac: string | null;
  /** sysfs link speed in Mbit/s; null when down/unknown (sysfs reports -1). */
  speedMbps: number | null;
  /** cumulative byte counters since interface creation */
  rxBytes: number | null;
  txBytes: number | null;
  /** measured rate over the collection interval; null on first sample or
   *  counter reset (delta < 0) */
  rxMBs: number | null;
  txMBs: number | null;
}

export interface EngineModelInfo {
  name: string;
  sizeBytes: number | null;
  vramBytes: number | null;
  quant: string | null;
  params: string | null;
  ctxLen: number | null;
  layersGpu: number | null;
  layersCpu: number | null;
  kvCacheBytes: number | null;
  /** Provenance of vramBytes (source + method). Shown as the vram pill's
   * tooltip; null when the engine reports no VRAM figure. */
  vramSource?: string | null;
  /** Provenance of layersGpu/layersCpu (how the split was derived). Shown
   * as the gpu/cpu pill's tooltip; null when the split is unknown. */
  layersSource?: string | null;
  /** Provenance of ctxLen (how the context length was learned). Shown as the
   * ctx pill's tooltip; null when the engine does not report it. */
  ctxSource?: string | null;
  /** Provenance of quant (GGUF general.file_type, backend report, or
   * filename tag — in that priority). Shown as the quant pill's tooltip. */
  quantSource?: string | null;
  /** MoE total expert count (GGUF *.expert_count); > 1 marks a
   * mixture-of-experts model. Null for dense models / when unknown. */
  moeExperts?: number | null;
  /** MoE experts active per token (GGUF *.expert_used_count). */
  moeActive?: number | null;
  /** Decode rate measured for THIS model (llama-router tokens_sec, or an
   * engine-level probe result). Null when nothing measured it. */
  tokensSec?: number | null;
  /** Provenance of tokensSec (pill tooltip); null when unmeasured. */
  tokensSource?: string | null;
  /** Provenance of kvCacheBytes: how the KV-cache figure was derived
   * (attention dims x runtime ctx x cache quant), assumptions stated.
   * Null when the engine reports neither and derivation lacks inputs. */
  kvSource?: string | null;
}

// ---- llama-router (spec): router-first discovery for the socket-activated
// llama.cpp backends. When configured, the router is the authoritative source
// for llama.cpp-backed models: atlas polls its /status instead of touching
// backend sockets (a direct hit would trigger socket activation and defeat
// the idle unload).
export interface RouterModelStatus {
  id: string;
  /** Router-reported state: "loaded" | "loading" | "idle" | "stopped" (unknown tolerated). */
  state: string;
  vramMb: number | null;
  lastRequestTs: number | null;
  pid: number | null;
  port: number | null;
  /** Model file path when /status exposes it (router >= 0.4: model_file).
   * Atlas derives sizeBytes + the quant tag from it; null when absent. */
  modelFile: string | null;
  /** Passive decode rate (router >= 0.4.1: tokens_sec). Set only when the
   * router reports it — absent keys keep older contract shapes identical. */
  tokensSec?: number | null;
  lastTokensTs?: number | null;
  tokensTotal?: number | null;
  requestsTotal?: number | null;
}

export interface RouterCardInfo {
  url: string;
  models: RouterModelStatus[];
  loadedModels: string[];
  vramUsedBytes: number | null;
  totalModels: number;
}

export interface RouterRunState {
  /** "router" = /status authoritative; "fallback" = router unreachable, direct probing. */
  mode: "router" | "fallback";
  url: string;
  /** Last /status error (set in fallback mode; null while healthy). */
  error: string | null;
  ts: number;
}

export type EngineKind = "ollama" | "llamacpp" | "vllm" | "lmstudio" | "llama-router";

export interface EngineInfo {
  kind: EngineKind;
  url: string;
  online: boolean;
  models: EngineModelInfo[];
  tokensSec: number | null;
  /** Provenance of the engine-level tokensSec (tooltip/badge); null when unmeasured. */
  tokensSource?: string | null;
  phase: string | null;
  error: string | null;
  /** llama-router contract data; set when kind === "llama-router". */
  router?: RouterCardInfo | null;
}

export interface Snapshot {
  ts: number;
  host: string;
  demo: boolean;
  cpu: CpuInfo | null;
  mem: MemInfo | null;
  gpus: GpuInfo[];
  disks: DiskInfo[];
  engines: EngineInfo[];
  /** llama-router run state: "router" = authoritative, "fallback" = direct probing. */
  router?: RouterRunState | null;
  /** Physical ethernet/wireless interface counters (sysfs). Optional so
   *  snapshots from older remote nodes stay valid. */
  network?: NetworkIfaceInfo[] | null;
}

// ---- Layout engine types (pure geometry, no DOM) ----

export interface CardLayout {
  id: string;
  kind: "gpu" | "gpu-display" | "cpu" | "mem" | "disk" | "net";
  x: number;
  y: number;
  w: number;
  h: number;
  ref: number; // index into snapshot.gpus or snapshot.disks
}

export interface TraceLayout {
  id: string;
  /** Shared id across a link's TX/RX trace pair; the UI draws one label per pair. */
  link: string;
  /** "tx" = traffic flows from→to; "rx" = traffic flows to→from. */
  dir: "tx" | "rx";
  from: string; // card id
  to: string; // card id
  label: string;
  d: string; // SVG path
  active: boolean;
  color: string;
  speed: number; // 0..1 animation speed factor
}

export interface Layout {
  width: number;
  height: number;
  headerH: number;
  cards: CardLayout[];
  traces: TraceLayout[];
}