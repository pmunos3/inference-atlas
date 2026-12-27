// Config: ~/.config/inference-atlas/config.toml (TOML, minimal parser).
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

export interface AtlasConfig {
  port: number;
  pollHz: number; // 2..10
  demo: boolean;
  open: boolean; // xdg-open the UI on start
  engineUrls: string[];
  modelDirs: string[];
  theme: "claude" | "omarchy" | "dark" | "auto";
  /** Seconds between token-rate probe transactions per engine. 0 = off
   * (the default): passive sources only — llama-router /status tokens_sec
   * and backend /metrics already carry decode rates; a probe fires REAL
   * completions and costs inference capacity, so it is opt-in. */
  tokenProbeS: number;
  /** Extra substrings that mark a GPU as display/OS-only. */
  gpuDisplayNames: string[];
  /** Bind address for the HTTP server (default: loopback only). */
  bind: string;
  /** Remote atlas nodes mirrored as tabs ("name=http://host:port" or bare URL). */
  nodeUrls: string[];
  /** Engine URLs whose monitoring is paused (released from VRAM; no keep-alive polls). */
  releasedUrls: string[];
  /** llama-router (spec): authoritative router for llama.cpp-backed models.
   * null (default) = current direct-probe behavior. Env LLAMA_ROUTER_URL wins
   * over the [llama_router] config section. */
  llamaRouter: { url: string; pollIntervalS: number } | null;
}

export const DEFAULT_CONFIG: AtlasConfig = {
  port: 8790,
  pollHz: 2,
  demo: false,
  open: true,
  engineUrls: [
    "http://127.0.0.1:11434", // ollama
    "http://127.0.0.1:1234", // lm studio
    "http://127.0.0.1:8080", // vllm / generic openai
    "http://127.0.0.1:5000",
  ],
  modelDirs: [
    "~/.ollama/models",
    "~/models",
    "/srv/models",
  ],
  theme: "auto",
  tokenProbeS: 0, // OFF by default (passive sources only); 1-3600 to enable
  gpuDisplayNames: [],
  bind: "127.0.0.1",
  nodeUrls: [],
  releasedUrls: [],
  llamaRouter: null, // toggle OFF by default (spec): direct probing unchanged
};

export function configPath(): string {
  const xdg = process.env.XDG_CONFIG_HOME;
  const base = xdg && xdg.length > 0 ? xdg : path.join(homedir(), ".config");
  return path.join(base, "inference-atlas", "config.toml");
}

// Tiny TOML subset parser: key = value, strings, ints, floats, bools,
// and arrays of strings (single- or multi-line). Comments with #.
export function parseToml(text: string): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const lines = text.split("\n");
  // [section] headers nest the keys that follow (e.g. [llama_router]); flat
  // files parse exactly as before (current stays null).
  let current: Record<string, unknown> | null = null;
  for (let li = 0; li < lines.length; li++) {
    const rawLine = lines[li];
    const line = rawLine.trim();
    if (line.length === 0 || line.startsWith("#")) continue;
    const sect = line.match(/^\[([A-Za-z0-9_]+)\]$/);
    if (sect) {
      const ex = out[sect[1]];
      if (ex === null || typeof ex !== "object" || Array.isArray(ex)) out[sect[1]] = {};
      current = out[sect[1]] as Record<string, unknown>;
      continue;
    }
    const eq = line.indexOf("=");
    if (eq < 0) continue;
    const target = current ?? out;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    // strip trailing comment (naive but fine for our config)
    const hash = val.indexOf("#");
    if (hash >= 0) val = val.slice(0, hash).trim();
    if (val.startsWith("[") && !val.endsWith("]")) {
      // multi-line array: consume until closing bracket
      let buf = val.slice(1);
      while (!buf.includes("]") && li + 1 < lines.length) {
        li++;
        buf += "," + lines[li].trim();
      }
      val = "[" + buf;
    }
    if (val.startsWith("[") && val.endsWith("]")) {
      const inner = val.slice(1, -1);
      target[key] =
        inner.trim().length === 0
          ? []
          : inner
              .split(",")
              .map((s) => parseScalar(s))
              .filter((s) => s !== "");
    } else {
      target[key] = parseScalar(val);
    }
  }
  return out;
}

function parseScalar(s: string): unknown {
  const t = s.trim();
  if (t.length === 0) return "";
  if ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'"))) {
    return t.slice(1, -1);
  }
  if (t === "true") return true;
  if (t === "false") return false;
  const n = Number(t);
  if (!Number.isNaN(n)) return n;
  return t;
}

export function expandTilde(p: string): string {
  if (p === "~") return homedir();
  if (p.startsWith("~/")) return path.join(homedir(), p.slice(2));
  return p;
}

export function loadConfig(): AtlasConfig {
  const cfg: AtlasConfig = { ...DEFAULT_CONFIG };
  const p = configPath();
  if (!existsSync(p)) return cfg;
  try {
    const t = parseToml(readFileSync(p, "utf8"));
    if (typeof t.port === "number") cfg.port = t.port;
    if (typeof t.poll_hz === "number") cfg.pollHz = Math.min(10, Math.max(2, t.poll_hz));
    if (typeof t.demo === "boolean") cfg.demo = t.demo;
    if (typeof t.open === "boolean") cfg.open = t.open;
    if (typeof t.theme === "string") cfg.theme = t.theme as AtlasConfig["theme"];
    if (Array.isArray(t.engine_urls)) cfg.engineUrls = (t.engine_urls as string[]).map(String);
    if (Array.isArray(t.model_dirs)) cfg.modelDirs = (t.model_dirs as string[]).map(expandTilde);
    if (typeof t.token_probe_s === "number") cfg.tokenProbeS = Math.min(3600, Math.max(0, t.token_probe_s));
    if (Array.isArray(t.gpu_display_names)) cfg.gpuDisplayNames = (t.gpu_display_names as string[]).map(String);
    if (typeof t.bind === "string" && t.bind.length > 0) cfg.bind = t.bind;
    if (Array.isArray(t.node_urls)) cfg.nodeUrls = (t.node_urls as string[]).map(String);
    if (Array.isArray(t.released_urls)) cfg.releasedUrls = (t.released_urls as string[]).map(String);
    // llama-router (spec): [llama_router] section, or LLAMA_ROUTER_URL env
    // (env wins). Unset -> null -> current direct-probe behavior.
    const lr = t.llama_router;
    if (lr && typeof lr === "object" && !Array.isArray(lr)) {
      const o = lr as Record<string, unknown>;
      if (typeof o.url === "string" && o.url.trim().length > 0) {
        const poll = typeof o.poll_interval_s === "number" && Number.isFinite(o.poll_interval_s)
          ? Math.min(300, Math.max(1, Math.round(o.poll_interval_s)))
          : 5;
        cfg.llamaRouter = { url: o.url.trim(), pollIntervalS: poll };
      }
    }
    const envRouter = (process.env.LLAMA_ROUTER_URL ?? "").trim();
    if (envRouter.length > 0) {
      cfg.llamaRouter = { url: envRouter, pollIntervalS: cfg.llamaRouter?.pollIntervalS ?? 5 };
    }
  } catch {
    // fall back to defaults on parse errors
  }
  return cfg;
}
/**
 * Persist changed settings back to config.toml, preserving comments and
 * untouched lines: each key is replaced in place, or appended when absent.
 * Keys use TOML spelling (token_probe_s, node_urls, ...).
 */
export function saveConfigChanges(changes: Record<string, unknown>): void {
  const p = configPath();
  let text = "";
  try { if (existsSync(p)) text = readFileSync(p, "utf8"); } catch { /* unreadable: start fresh */ }
  const fmt = (v: unknown): string =>
    typeof v === "string" ? JSON.stringify(v)
      : Array.isArray(v) ? "[" + v.map((x) => JSON.stringify(String(x))).join(", ") + "]"
      : typeof v === "number" || typeof v === "boolean" ? String(v)
      : JSON.stringify(v);
  // [section] blocks (e.g. [llama_router]) are preserved verbatim: edits and
  // appends happen in the top-level head region only, so a new key can never
  // land inside a section and a section's keys can never be clobbered.
  const lines = text.split("\n");
  const firstSection = lines.findIndex((l) => l.trim().startsWith("["));
  const headLines = firstSection < 0 ? lines : lines.slice(0, firstSection);
  const tailLines = firstSection < 0 ? [] : lines.slice(firstSection);
  let head = headLines.join("\n");
  for (const [k, v] of Object.entries(changes)) {
    if (!/^[a-z_]+$/.test(k)) continue;
    const line = `${k} = ${fmt(v)}`;
    const re = new RegExp(`^${k}\\s*=.*$`, "m");
    if (re.test(head)) head = head.replace(re, line);
    else head = (head.length === 0 || head.endsWith("\n") ? head : head + "\n") + line + "\n";
  }
  const outText = tailLines.length === 0
    ? head
    : (head.length === 0 || head.endsWith("\n") ? head : head + "\n") + tailLines.join("\n");
  try { writeFileSync(p, outText, { mode: 0o600 }); } catch { /* best effort */ }
}
