// llama-router feature tests (spec): /status discovery, throttled polling,
// fallback logging, kind-cache source stamping + cross-mode invalidation,
// and the /admin unload path. All against a mock router (Bun.serve, port 0) —
// the real router ships from the sibling workspace.
import { test, expect, describe } from "bun:test";
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  detectEngines,
  getRouterRun,
  releasedStubFor,
  seedReleased,
  unloadEngine,
  __resetEngineState,
} from "../src/collectors/engines";
import { parseRouterStatus, routerEngineFromStatus, routerAdminAction } from "../src/collectors/router";

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

function useCacheFile(file: string) {
  const prev = process.env.INFERENCE_ATLAS_KIND_CACHE;
  process.env.INFERENCE_ATLAS_KIND_CACHE = file;
  __resetEngineState();
  return () => {
    if (prev === undefined) delete process.env.INFERENCE_ATLAS_KIND_CACHE;
    else process.env.INFERENCE_ATLAS_KIND_CACHE = prev;
    __resetEngineState();
  };
}

describe("parseRouterStatus: tolerant contract parsing", () => {
  test("documented shapes all yield the same list", () => {
    expect(parseRouterStatus({ models: { m1: { state: "loaded", vram_mb: 100, port: 11441 } } })).toEqual([
      { id: "m1", state: "loaded", vramMb: 100, lastRequestTs: null, pid: null, port: 11441, modelFile: null },
    ]);
    expect(parseRouterStatus({ models: [{ model: "m2", state: "idle", last_request_ts: 5 }] })[0]).toEqual({
      id: "m2", state: "idle", vramMb: null, lastRequestTs: 5, pid: null, port: null, modelFile: null,
    });
    expect(parseRouterStatus([{ name: "m3" }])[0].id).toBe("m3");
    expect(parseRouterStatus({ m4: { state: "stopped" } })[0].id).toBe("m4");
  });
  test("model_file is parsed into modelFile; absent/blank -> null", () => {
    const p = parseRouterStatus({
      models: [
        { id: "a", state: "loaded", model_file: " /mnt/x.gguf " },
        { id: "b", state: "idle" },
        { id: "c", state: "idle", model_file: "   " },
      ],
    });
    expect(p[0].modelFile).toBe("/mnt/x.gguf"); // trimmed
    expect(p[1].modelFile).toBeNull();
    expect(p[2].modelFile).toBeNull();
  });
  test("garbage degrades, never throws", () => {
    expect(parseRouterStatus(null)).toEqual([]);
    expect(parseRouterStatus({ models: "junk" })).toEqual([]);
    expect(parseRouterStatus({ models: [{ state: "loaded" }] })).toEqual([]); // no id -> skipped
  });
});

describe("router discovery mode", () => {
  test("single /status poll replaces per-backend probing; cache stamped source=router", async () => {
    const dir = mkdtempSync(join(tmpdir(), "atlas-router-"));
    const cacheFile = join(dir, "engines-cache.json");
    const restore = useCacheFile(cacheFile);
    let statusHits = 0;
    const srv = Bun.serve({
      port: 0,
      fetch(req) {
        const u = new URL(req.url);
        if (u.pathname === "/status") {
          statusHits++;
          return json({ models: [{ id: "m1", state: "loaded", vram_mb: 100, last_request_ts: 123, pid: 5, port: 11441 }] });
        }
        return json({}, 404);
      },
    });
    try {
      const routerUrl = `http://127.0.0.1:${srv.port}`;
      // :11441 is a backend the router reports — it must NOT be probed.
      const res = await detectEngines(["http://127.0.0.1:11441"], { url: routerUrl, pollIntervalS: 30 });
      expect(res.length).toBe(1);
      expect(res[0].kind).toBe("llama-router");
      expect(res[0].online).toBe(true);
      expect(res[0].router?.totalModels).toBe(1);
      expect(res[0].router?.loadedModels).toEqual(["m1"]);
      expect(res[0].router?.vramUsedBytes).toBe(100 * 1024 * 1024);
      expect(statusHits).toBe(1); // exactly one /status poll
      const written = JSON.parse(readFileSync(cacheFile, "utf8")) as Record<string, { kind: string; source: string }>;
      expect(written[routerUrl]).toEqual({ kind: "llama-router", source: "router" });
      // Throttle: a second call inside poll_interval_s must not re-poll.
      await detectEngines(["http://127.0.0.1:11441"], { url: routerUrl, pollIntervalS: 30 });
      expect(statusHits).toBe(1);
      const run = getRouterRun();
      expect(run?.mode).toBe("router");
      expect(run?.error).toBeNull();
    } finally {
      restore();
      srv.stop(true);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("unreachable router: fallback to direct discovery + run state logs it", async () => {
    const ollama = Bun.serve({
      port: 0,
      fetch(req) {
        const u = new URL(req.url);
        return u.pathname === "/api/ps" ? json({ models: [] }) : json({}, 404);
      },
    });
    try {
      const ollamaUrl = `http://127.0.0.1:${ollama.port}`; // house pattern: build from .port
      const res = await detectEngines([ollamaUrl], { url: "http://127.0.0.1:1", pollIntervalS: 5 });
      expect(res.some((e) => e.kind === "ollama")).toBe(true); // direct fallback works
      const run = getRouterRun();
      expect(run?.mode).toBe("fallback");
      expect(run?.error).toBeTruthy(); // UI logs the fallback (spec item 3)
    } finally {
      __resetEngineState();
      ollama.stop(true);
    }
  });

  test("kind cache: router-source entries invalidated in direct mode", async () => {
    const dir = mkdtempSync(join(tmpdir(), "atlas-router-"));
    const cacheFile = join(dir, "engines-cache.json");
    const restore = useCacheFile(cacheFile);
    try {
      writeFileSync(cacheFile, JSON.stringify({ "http://x:1": { kind: "llamacpp", source: "router" } }));
      seedReleased(["http://x:1"]);
      await detectEngines(["http://127.0.0.1:1"]); // direct mode loads the cache
      expect(releasedStubFor("http://x:1")).toBeNull(); // stale cross-mode entry dropped
      seedReleased([]);
    } finally {
      restore();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("kind cache: direct-mode llamacpp entry stale in router mode; ollama survives", async () => {
    const dir = mkdtempSync(join(tmpdir(), "atlas-router-"));
    const cacheFile = join(dir, "engines-cache.json");
    const restore = useCacheFile(cacheFile);
    try {
      writeFileSync(cacheFile, JSON.stringify({
        "http://x:1": { kind: "llamacpp", source: "direct" },
        "http://y:2": { kind: "ollama", source: "direct" },
      }));
      seedReleased(["http://x:1", "http://y:2"]);
      await detectEngines([], { url: "http://127.0.0.1:1", pollIntervalS: 5 }); // router mode
      expect(releasedStubFor("http://x:1")).toBeNull(); // llamacpp is router-swappable
      expect(releasedStubFor("http://y:2")?.kind).toBe("ollama"); // ollama always direct
      seedReleased([]);
    } finally {
      restore();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("router admin actions", () => {
  test("routerAdminAction: POSTs /admin/<action>?model= (URL-encoded)", async () => {
    const seen: string[] = [];
    const srv = Bun.serve({
      port: 0,
      fetch(req) {
        const u = new URL(req.url);
        seen.push(u.pathname + u.search);
        return json({ ok: true, detail: "done" });
      },
    });
    try {
      const r = await routerAdminAction(`http://127.0.0.1:${srv.port}`, "preload", "m 1", 5000);
      expect(r.ok).toBe(true);
      expect(seen).toEqual(["/admin/preload?model=m%201"]);
    } finally {
      srv.stop(true);
    }
  });

  test("unloadEngine: llama-router unloads only resident models via /admin", async () => {
    const paths: string[] = [];
    const srv = Bun.serve({
      port: 0,
      fetch(req) {
        const u = new URL(req.url);
        paths.push(u.pathname + u.search);
        return json({ ok: true });
      },
    });
    try {
      const eng = routerEngineFromStatus(`http://127.0.0.1:${srv.port}`, [
        { id: "a", state: "loaded", vramMb: 1, lastRequestTs: null, pid: 1, port: 1 },
        { id: "b", state: "stopped", vramMb: null, lastRequestTs: null, pid: null, port: null },
      ]);
      const r = await unloadEngine(eng);
      expect(r.ok).toBe(true);
      expect(paths).toEqual(["/admin/unload?model=a"]); // the stopped one is left alone
    } finally {
      srv.stop(true);
    }
  });
});

// ---------- passive rate fields (2026-12-27) ----------

test("tokens_sec parses when present; absent keys stay absent (old shapes byte-identical)", () => {
  const withRate = parseRouterStatus({
    models: { m: { state: "loaded", vram_mb: 100, tokens_sec: 42.5, last_tokens_ts: 1234, tokens_total: 999, requests_total: 7 } },
  });
  expect(withRate[0].tokensSec).toBe(42.5);
  expect(withRate[0].lastTokensTs).toBe(1234);
  expect(withRate[0].tokensTotal).toBe(999);
  expect(withRate[0].requestsTotal).toBe(7);
  const noRate = parseRouterStatus({ models: { m: { state: "loaded", vram_mb: 100 } } });
  expect("tokensSec" in noRate[0]).toBe(false); // key absent -> toEqual shapes unchanged
});

test("routerEngineFromStatus: per-model + engine-level rate = fastest loaded model", () => {
  const entries = parseRouterStatus({
    models: {
      a: { state: "loaded", vram_mb: 100, tokens_sec: 12 },
      b: { state: "loaded", vram_mb: 200, tokens_sec: 30 },
      c: { state: "stopped", vram_mb: 0, tokens_sec: 99 },
    },
  });
  const eng = routerEngineFromStatus("http://router.test:11450", entries);
  expect(eng.models.find((m) => m.name === "a")!.tokensSec).toBe(12);
  expect(eng.tokensSec).toBe(30); // stopped model's 99 excluded
  expect(eng.tokensSource).toContain("tokens_sec");
});
