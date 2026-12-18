// HTTP server: serves the UI and a JSON snapshot API, polls collectors.
import { readFileSync, existsSync, readdirSync } from "node:fs";
import path from "node:path";
import { loadConfig, type AtlasConfig } from "./config";
import { collectCpu } from "./collectors/cpu";
import { collectMem } from "./collectors/memory";
import { collectGpus } from "./collectors/gpu";
import { collectDisks } from "./collectors/storage";
import { detectEngines } from "./collectors/engines";
import { demoSnapshot } from "./demo";
import { computeLayout } from "./layout";
import UI_HTML from "./ui.html" with { type: "text" };
import type { Snapshot } from "./types";
import { hostname } from "node:os";

export interface ServerHandles {
  url: string;
  stop: () => void;
}

const EMPTY_SNAPSHOT = (demo: boolean): Snapshot => ({
  ts: 0,
  host: hostname(),
  demo,
  cpu: null,
  mem: null,
  gpus: [],
  disks: [],
  engines: [],
});

export async function collectSnapshot(cfg: AtlasConfig): Promise<Snapshot> {
  if (cfg.demo) return demoSnapshot();
  const [cpu, mem, gpus, disks, engines] = await Promise.all([
    collectCpu(),
    collectMem(),
    collectGpus(),
    collectDisks(cfg.modelDirs),
    detectEngines(cfg.engineUrls),
  ]);
  return { ts: Date.now(), host: hostname(), demo: false, cpu, mem, gpus, disks, engines };
}

// Best-effort Omarchy theme read (no privileges needed).
function omarchyTheme(): { name: string; accent: string | null } {
  const dir = path.join(process.env.HOME ?? "", ".config/omarchy/current/theme");
  try {
    if (existsSync(dir)) {
      for (const f of readdirSync(dir)) {
        if (f.endsWith(".conf") || f.endsWith(".theme")) {
          const txt = readFileSync(path.join(dir, f), "utf8");
          const m = txt.match(/(?:accent|color accent[0-9]?)\s*=\s*"?((?:0x)?#[0-9a-fA-F]{3,8})"?/);
          if (m) return { name: f.replace(/\.(conf|theme)$/, ""), accent: m[1] };
        }
      }
      return { name: "omarchy", accent: null };
    }
  } catch {
    // ignore
  }
  return { name: "none", accent: null };
}

export function startServer(cfg: AtlasConfig = loadConfig()): ServerHandles {
  let latest: Snapshot | null = null;
  let polling = false;
  let demoOverride: boolean | null = null; // null = follow config

  const effectiveDemo = () => demoOverride ?? cfg.demo;

  const poll = async () => {
    if (polling) return;
    polling = true;
    try {
      latest = effectiveDemo() ? demoSnapshot() : await collectSnapshot(cfg);
    } catch (e) {
      console.error("snapshot error:", e);
    } finally {
      polling = false;
    }
  };

  const intervalMs = Math.round(1000 / cfg.pollHz);
  const timer = setInterval(poll, intervalMs);
  void poll(); // first sample immediately (baseline for deltas)

  const server = Bun.serve({
    port: cfg.port,
    hostname: "127.0.0.1",
    fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === "/api/snapshot") {
        return Response.json(latest ?? EMPTY_SNAPSHOT(cfg.demo));
      }
      if (url.pathname === "/api/layout") {
        return Response.json(latest ? computeLayout(latest) : { width: 1280, height: 860, cards: [], traces: [] });
      }
      if (url.pathname === "/api/theme") {
        return Response.json(cfg.theme === "omarchy" ? omarchyTheme() : { name: cfg.theme, accent: null });
      }
      if (url.pathname === "/api/demo") {
        if (req.method === "POST") demoOverride = true;
        else if (req.method === "DELETE") demoOverride = false;
        else return new Response("method not allowed", { status: 405 });
        return Response.json({ demo: effectiveDemo() });
      }
      if (url.pathname === "/") {
        return new Response(UI_HTML, { headers: { "Content-Type": "text/html; charset=utf-8" } });
      }
      return new Response("not found", { status: 404 });
    },
  });

  return {
    url: `http://127.0.0.1:${server.port}`,
    stop: () => {
      clearInterval(timer);
      server.stop();
    },
  };
}