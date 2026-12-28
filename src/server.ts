// HTTP server: serves the UI and a JSON snapshot API, polls collectors.
import { loadConfig, saveConfigChanges, type AtlasConfig } from "./config";
import { collectCpu } from "./collectors/cpu";
import { collectMem } from "./collectors/memory";
import { collectGpus } from "./collectors/gpu";
import { collectDisks } from "./collectors/storage";
import { collectNetwork } from "./collectors/network";
import { detectEngines, getRouterRun, releasedList, seedReleased, setEngineReleased, setProbeInterval, unloadEngine } from "./collectors/engines";
import { routerAdminAction } from "./collectors/router";
import { demoSnapshot } from "./demo";
import { computeLayout } from "./layout";
import { loadOmarchyTheme, omarchyPalette } from "./theme";
import UI_HTML from "./ui.html" with { type: "text" };
import APP_ICON_SVG from "../share/inference-atlas.svg" with { type: "text" };
import pkg from "../package.json";

// UI version = the UI_VERSION constant inside ui.html (single source of
// truth). Sent as X-Atlas-UI on /api/layout so already-open tabs can detect
// stale JS and self-reload once when the server build changes.
const UI_VERSION = UI_HTML.match(/UI_VERSION = "([^"]+)"/)?.[1] ?? "unknown";
/** App version (package.json at build time; PKGBUILD pkgver mirrors it).
 *  Served on /api/about so the UI's about popup never drifts from the
 *  packaged release. */
const APP_VERSION: string = (pkg as { version?: string }).version ?? "unknown";
const layoutResponse = (obj: unknown) =>
  new Response(JSON.stringify(obj), {
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store", "X-Atlas-UI": UI_VERSION },
  });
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
  const [cpu, mem, gpus, disks, engines, network] = await Promise.all([
    collectCpu(),
    collectMem(),
    collectGpus(cfg.gpuDisplayNames),
    collectDisks(cfg.modelDirs),
    detectEngines(cfg.engineUrls, cfg.llamaRouter),
    // sysfs reads are synchronous and sub-millisecond; wrap for Promise.all
    Promise.resolve(collectNetwork()),
  ]);
  // getRouterRun() reflects the detectEngines() call that just resolved:
  // "router" = /status authoritative, "fallback" = router unreachable.
  return { ts: Date.now(), host: hostname(), demo: false, cpu, mem, gpus, disks, engines, network, router: getRouterRun() };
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

  seedReleased(cfg.releasedUrls); // restore pause-monitoring state across restarts
  setProbeInterval(cfg.tokenProbeS);

  const effectiveDemo = () => demoOverride ?? cfg.demo;

  // Remote atlas nodes mirrored as switchable tabs. Each entry is
  // "name=http://host:port" or a bare URL; id derives from the name.
  type NodeEntry = { id: string; name: string; url: string; snap: Snapshot | null; err: string | null; ok: boolean; lastFetch: number };
  const nodes: NodeEntry[] = [];
  const rebuildNodes = (urls: string[]) => {
    const cache = new Map(nodes.map((n) => [n.id, n]));
    nodes.length = 0;
    const seenIds = new Set<string>();
    for (let i = 0; i < urls.length; i++) {
      const entry = urls[i];
      const m = entry.match(/^(.*?)\s*=\s*(https?:\/\/\S+)$/);
      let name: string, url: string;
      if (m) { name = m[1].trim(); url = m[2].trim(); }
      else { url = entry.trim(); try { name = new URL(url).hostname; } catch { name = entry.trim(); } }
      const baseId = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "node-" + i;
      let id = baseId; let k = 0;
      while (seenIds.has(id)) { id = baseId + "-" + (++k); }
      seenIds.add(id);
      const prev = cache.get(id);
      nodes.push(prev && prev.url === url ? prev : { id, name, url, snap: null, err: null, ok: false, lastFetch: 0 });
    }
  };
  rebuildNodes(cfg.nodeUrls);
  const NODE_TTL_MS = 1500;
  const fetchNode = async (n: (typeof nodes)[number]) => {
    const now = Date.now();
    if (n.snap && now - n.lastFetch < NODE_TTL_MS) return n;
    n.lastFetch = now;
    try {
      const ctrl = new AbortController();
      const to = setTimeout(() => ctrl.abort(), 4000);
      const r = await fetch(n.url + "/api/snapshot", { signal: ctrl.signal });
      clearTimeout(to);
      if (!r.ok) throw new Error("HTTP " + r.status);
      n.snap = (await r.json()) as Snapshot;
      n.err = null; n.ok = true;
    } catch (e) {
      n.err = e instanceof Error ? e.message : String(e); n.ok = false;
    }
    return n;
  };

  // Forward an action (release/wake/router-admin) to a mirrored node and pass
  // its JSON response through untouched, so the buttons work identically on
  // remote views. timeoutMs defaults to the quick-action budget; router
  // preload passes a long one (cold loads take minutes).
  const forwardAction = async (n: (typeof nodes)[number], pathname: string, body: Record<string, unknown>, timeoutMs = 4000) => {
    try {
      const ctrl = new AbortController();
      const to = setTimeout(() => ctrl.abort(), timeoutMs);
      const r = await fetch(n.url + pathname, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
        signal: ctrl.signal,
      });
      clearTimeout(to);
      const j = await r.json().catch(() => ({ ok: false, error: "HTTP " + r.status }));
      return Response.json(j, { status: r.ok ? 200 : r.status });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      return Response.json({ ok: false, error: "node unreachable: " + msg }, { status: 502 });
    }
  };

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

  let timer = setInterval(poll, Math.round(1000 / cfg.pollHz));
  const restartTimer = () => { clearInterval(timer); timer = setInterval(poll, Math.round(1000 / cfg.pollHz)); };
  void poll(); // first sample immediately (baseline for deltas)

  const server = Bun.serve({
    port: cfg.port,
    hostname: cfg.bind,
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === "/api/nodes") {
        for (const n of nodes) void fetchNode(n); // keep status fresh; never block the response
        return Response.json({
          nodes: [
            { id: "local", name: hostname(), local: true },
            ...nodes.map((n) => ({ id: n.id, name: n.name, local: false, url: n.url, ok: n.ok, error: n.err })),
          ],
        });
      }
      if (url.pathname === "/api/snapshot") {
        const nodeId = url.searchParams.get("node");
        if (!nodeId || nodeId === "local") {
          return Response.json(latest ?? EMPTY_SNAPSHOT(cfg.demo));
        }
        const n = nodes.find((x) => x.id === nodeId);
        if (!n) return Response.json({ error: "unknown node" }, { status: 404 });
        const f = await fetchNode(n);
        if (!f.snap) return Response.json({ error: f.err ?? "unreachable", host: n.name }, { status: 502 });
        return Response.json(f.snap);
      }
      if (url.pathname === "/api/layout") {
        const nodeId = url.searchParams.get("node");
        if (!nodeId || nodeId === "local") {
          return layoutResponse(latest ? computeLayout(latest) : { width: 1280, height: 860, cards: [], traces: [] });
        }
        const n = nodes.find((x) => x.id === nodeId);
        if (!n) return new Response("unknown node", { status: 404 });
        const f = await fetchNode(n);
        if (!f.snap) return Response.json({ error: f.err ?? "unreachable" }, { status: 502 });
        return layoutResponse(computeLayout(f.snap));
      }
      if (url.pathname === "/api/settings") {
        if (req.method === "GET") {
          return Response.json({
            port: cfg.port, pollHz: cfg.pollHz, theme: cfg.theme, demo: effectiveDemo(),
            tokenProbeS: cfg.tokenProbeS, engineUrls: cfg.engineUrls, modelDirs: cfg.modelDirs,
            gpuDisplayNames: cfg.gpuDisplayNames, nodeUrls: cfg.nodeUrls, releasedUrls: releasedList(), bind: cfg.bind, open: cfg.open,
            llamaRouter: cfg.llamaRouter,
          });
        }
        if (req.method === "POST") {
          const b = (await req.json().catch(() => ({}))) as Record<string, unknown>;
          const changes: Record<string, unknown> = {};
          if (typeof b.theme === "string" && ["claude", "omarchy", "dark", "auto"].includes(b.theme)) {
            cfg.theme = b.theme as AtlasConfig["theme"]; changes.theme = b.theme;
          }
          if (typeof b.demo === "boolean") { demoOverride = b.demo; changes.demo = b.demo; }
          if (typeof b.tokenProbeS === "number" && b.tokenProbeS >= 0 && b.tokenProbeS <= 3600) {
            cfg.tokenProbeS = Math.round(b.tokenProbeS); setProbeInterval(cfg.tokenProbeS); changes.token_probe_s = cfg.tokenProbeS;
          }
          if (typeof b.pollHz === "number" && b.pollHz >= 2 && b.pollHz <= 10) {
            cfg.pollHz = Math.round(b.pollHz); restartTimer(); changes.poll_hz = cfg.pollHz;
          }
          if (Array.isArray(b.nodeUrls)) {
            cfg.nodeUrls = (b.nodeUrls as unknown[]).map(String).filter((x) => x.trim().length > 0);
            rebuildNodes(cfg.nodeUrls); changes.node_urls = cfg.nodeUrls;
          }
          if (Object.keys(changes).length) saveConfigChanges(changes);
          return Response.json({ ok: true, settings: { theme: cfg.theme, demo: effectiveDemo(), tokenProbeS: cfg.tokenProbeS, pollHz: cfg.pollHz, nodeUrls: cfg.nodeUrls } });
        }
        return new Response("method not allowed", { status: 405 });
      }
      // llama-router admin actions (spec item 4): per-model preload/unload
      // wired to the router's /admin endpoints. Mirrored nodes forward like
      // release/wake (preload gets a long timeout: cold loads take minutes).
      if (url.pathname === "/api/router-admin" && req.method === "POST") {
        const b = (await req.json().catch(() => ({}))) as { action?: string; model?: string; node?: string };
        const action = String(b.action ?? "");
        const model = String(b.model ?? "");
        if (action !== "preload" && action !== "unload") {
          return Response.json({ ok: false, error: "action must be preload|unload" }, { status: 400 });
        }
        if (!model) return Response.json({ ok: false, error: "model required" }, { status: 400 });
        if (b.node && b.node !== "local") {
          const n = nodes.find((x) => x.id === b.node);
          if (!n) return Response.json({ ok: false, error: "unknown node: " + b.node }, { status: 404 });
          return await forwardAction(n, "/api/router-admin", { action, model }, 95_000);
        }
        if (!cfg.llamaRouter) {
          return Response.json({ ok: false, error: "llama-router not configured ([llama_router] url or LLAMA_ROUTER_URL)" }, { status: 400 });
        }
        const res = await routerAdminAction(cfg.llamaRouter.url, action, model, action === "preload" ? 90_000 : 20_000);
        return Response.json({ ...res, model });
      }
      if (url.pathname === "/api/release" && req.method === "POST") {
        const b = (await req.json().catch(() => ({}))) as { url?: string; node?: string };
        const target = String(b.url ?? "").replace(/\/+$/, "");
        if (!target) return Response.json({ ok: false, error: "url required" }, { status: 400 });
        // Mirrored-node action: the engines belong to the remote node — forward.
        if (b.node && b.node !== "local") {
          const n = nodes.find((x) => x.id === b.node);
          if (!n) return Response.json({ ok: false, error: "unknown node: " + b.node }, { status: 404 });
          return await forwardAction(n, "/api/release", { url: target });
        }
        const eng = (latest?.engines ?? []).find((e) => e.url.replace(/\/+$/, "") === target);
        if (!eng) return Response.json({ ok: false, error: "engine not in snapshot" }, { status: 404 });
        const res = await unloadEngine(eng);
        setEngineReleased(eng.url, true);
        saveConfigChanges({ released_urls: releasedList() });
        return Response.json({ ok: res.ok, via: res.via, detail: res.detail, url: eng.url });
      }
      if (url.pathname === "/api/wake" && req.method === "POST") {
        const b = (await req.json().catch(() => ({}))) as { url?: string; node?: string };
        const target = String(b.url ?? "").replace(/\/+$/, "");
        if (!target) return Response.json({ ok: false, error: "url required" }, { status: 400 });
        if (b.node && b.node !== "local") {
          const n = nodes.find((x) => x.id === b.node);
          if (!n) return Response.json({ ok: false, error: "unknown node: " + b.node }, { status: 404 });
          return await forwardAction(n, "/api/wake", { url: target });
        }
        setEngineReleased(target, false);
        saveConfigChanges({ released_urls: releasedList() });
        return Response.json({ ok: true, url: target });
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
      if (url.pathname === "/api/about") {
        return Response.json({ appVersion: APP_VERSION, uiVersion: UI_VERSION });
      }
      if (url.pathname === "/app-icon.svg") {
        return new Response(APP_ICON_SVG, {
          headers: { "Content-Type": "image/svg+xml; charset=utf-8", "Cache-Control": "no-store" },
        });
      }
      if (url.pathname === "/") {
        return new Response(UI_HTML, { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" } });
      }
      return new Response("not found", { status: 404 });
    },
  });

  // Reflect the REAL bind: 127.0.0.1 is refused when cfg.bind names a
  // specific interface (e.g. a tailnet IP) — the startup log and xdg-open
  // both consume this url.
  const shownHost = cfg.bind === "0.0.0.0" || cfg.bind === "::" ? "127.0.0.1" : cfg.bind;
  return {
    url: "http://" + shownHost + ":" + server.port,
    stop: () => {
      clearInterval(timer);
      server.stop();
    },
  };
}