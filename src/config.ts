// Config: ~/.config/inference-atlas/config.toml (TOML, minimal parser).
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

export interface AtlasConfig {
  port: number;
  pollHz: number; // 2..10
  demo: boolean;
  open: boolean; // xdg-open the UI on start
  engineUrls: string[];
  modelDirs: string[];
  theme: "claude" | "omarchy" | "auto";
  /** Seconds between token-rate probe transactions per engine. 0 = off. */
  tokenProbeS: number;
  /** Extra substrings that mark a GPU as display/OS-only. */
  gpuDisplayNames: string[];
  /** SSH aliases of remote hosts to probe for GPUs (gpuwatch-style remote access). */
  remoteHosts: string[];
  /** Bind address for the HTTP server (default: loopback only). */
  bind: string;
  /** Remote atlas nodes mirrored as tabs ("name=http://host:port" or bare URL). */
  nodeUrls: string[];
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
  tokenProbeS: 10,
  gpuDisplayNames: [],
  remoteHosts: [],
  bind: "127.0.0.1",
  nodeUrls: [],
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
  for (let li = 0; li < lines.length; li++) {
    const rawLine = lines[li];
    const line = rawLine.trim();
    if (line.length === 0 || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq < 0) continue;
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
      out[key] =
        inner.trim().length === 0
          ? []
          : inner
              .split(",")
              .map((s) => parseScalar(s))
              .filter((s) => s !== "");
    } else {
      out[key] = parseScalar(val);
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
    if (Array.isArray(t.remote_hosts)) cfg.remoteHosts = (t.remote_hosts as string[]).map(String);
    if (typeof t.bind === "string" && t.bind.length > 0) cfg.bind = t.bind;
    if (Array.isArray(t.node_urls)) cfg.nodeUrls = (t.node_urls as string[]).map(String);
  } catch {
    // fall back to defaults on parse errors
  }
  return cfg;
}