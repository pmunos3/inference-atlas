// HTTP server: serves the UI and a JSON snapshot API, polls collectors.
import { loadConfig, type AtlasConfig } from "./config";
import { collectCpu } from "./collectors/cpu";
import { collectMem } from "./collectors/memory";
import { collectGpus } from "./collectors/gpu";
import { collectDisks } from "./collectors/storage";
import { detectEngines, setProbeInterval } from "./collectors/engines";
import { collectRemote } from "./collectors/remote";
import { demoSnapshot } from "./demo";
import { computeLayout } from "./layout";
import { loadOmarchyTheme, omarchyPalette } from "./theme";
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
  remoteHosts: [],
});

export async function collectSnapshot(cfg: AtlasConfig): Promise<Snapshot> {
  if (cfg.demo) return demoSnapshot();
  const [cpu, mem, gpus, disks, engines, remote] = await Promise.all([
    collectCpu(),
    collectMem(),
    collectGpus(cfg.gpuDisplayNames),
    collectDisks(cfg.modelDirs),
    detectEngines(cfg.engineUrls),
    collectRemote(cfg.remoteHosts, cfg.gpuDisplayNames),
  ]);
  return {
    ts: Date.now(), host: hostname(), demo: false, cpu, mem,
    gpus: [...gpus, ...remote.gpus], disks, engines, remoteHosts: remote.statuses,
  };
}

// Theme resolution for the UI. "omarchy" and "auto" (when an Omarchy theme is
// installed) resolve the live colors.toml palette gpuwatch-style; otherwise we
// hand the UI the Claude design tokens and let it use its built-in palette.
export function resolveTheme(cfg: AtlasConfig): {
  configured: string;
  name: string;
  mode: "light" | "dark";
  colors: Record<string, string> | null;
} {
  const home = process.env.HOME ?? process.env.USERPROFILE ?? "";
  if (cfg.theme === "omarchy") {
    const p = omarchyPalette(home);
    return { configured: cfg.theme, name: p.name, mode: p.mode, colors: p.colors };
  }
  if (cfg.theme === "auto") {
    const t = loadOmarchyTheme(home);
    if (t) return { configured: "omarchy", name: t.name, mode: t.mode, colors: t.colors };
    return { configured: "claude", name: "claude", mode: "light", colors: null };
  }
  return { configured: cfg.theme, name: cfg.theme, mode: "light", colors: null };
}

export function startServer(cfg: AtlasConfig = loadConfig()): ServerHandles {
  let latest: Snapshot | null = null;
  let polling = false;
  let demoOverride: boolean | null = null; // null = follow config

  setProbeInterval(cfg.tokenProbeS);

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
    hostname: cfg.bind,
    fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === "/api/snapshot") {
        return Response.json(latest ?? EMPTY_SNAPSHOT(cfg.demo));
      }
      if (url.pathname === "/api/layout") {
        return Response.json(latest ? computeLayout(latest) : { width: 1280, height: 860, cards: [], traces: [] });
      }
      if (url.pathname === "/api/theme") {
        return Response.json(resolveTheme(cfg));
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