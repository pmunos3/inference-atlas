import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  __resetEngineState,
  detectEngines,
  releasedList,
  releasedStubFor,
  seedReleased,
  setEngineReleased,
  unloadEngine,
} from "../src/collectors/engines";
import { DEFAULT_CONFIG, loadConfig, saveConfigChanges } from "../src/config";
import type { EngineInfo } from "../src/types";

const eng = (url: string, kind: EngineInfo["kind"] = "ollama"): EngineInfo => ({
  kind, url, online: true, models: [], tokensSec: null, phase: "idle", error: null,
});

function mockServer(handler: (req: Request, url: URL) => Promise<Response> | Response) {
  const hits: string[] = [];
  const srv = Bun.serve({
    port: 0,
    async fetch(req) {
      const u = new URL(req.url);
      hits.push(req.method + " " + u.pathname);
      return handler(req, u);
    },
  });
  return { srv, hits, url: `http://127.0.0.1:${srv.port}` };
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

describe("engine release", () => {
  test("ollama unload sends keep_alive=0 per loaded model", async () => {
    const bodies: Record<string, unknown>[] = [];
    const m = mockServer(async (req, u) => {
      if (u.pathname === "/api/ps") return json({ models: [{ name: "m1", size: 10 }, { name: "m2", size: 20 }] });
      if (u.pathname === "/api/generate") { bodies.push(await req.json() as Record<string, unknown>); return json({ ok: true }); }
      return json({ nf: true }, 404);
    });
    try {
      const res = await unloadEngine(eng(m.url));
      expect(res.ok).toBe(true);
      expect(res.via).toBe("keep_alive=0");
      expect(bodies.length).toBe(2);
      expect(bodies.every((b) => b.keep_alive === 0)).toBe(true);
      expect(bodies.map((b) => b.model).sort()).toEqual(["m1", "m2"]);
    } finally { m.srv.stop(true); }
  });

  test("ollama with nothing resident is a no-op success", async () => {
    const m = mockServer((_req, u) => (u.pathname === "/api/ps" ? json({ models: [] }) : json({}, 404)));
    try {
      const res = await unloadEngine(eng(m.url));
      expect(res.ok).toBe(true);
      expect(res.via).toBe("idle-pause");
      expect(res.detail).toContain("no models resident");
    } finally { m.srv.stop(true); }
  });

  test("llama.cpp native /release wins when present", async () => {
    const m = mockServer((_req, u) => (u.pathname === "/release" ? json({ ok: true }) : json({}, 404)));
    try {
      const res = await unloadEngine(eng(m.url, "llamacpp"));
      expect(res.ok).toBe(true);
      expect(res.via).toBe("native /release");
    } finally { m.srv.stop(true); }
  });

  test("llama.cpp without /release falls back to idle-pause", async () => {
    const m = mockServer(() => json({ error: "nope" }, 404));
    try {
      const res = await unloadEngine(eng(m.url, "llamacpp"));
      expect(res.ok).toBe(true);
      expect(res.via).toBe("idle-pause");
    } finally { m.srv.stop(true); }
  });

  test("released engines get zero monitoring traffic", async () => {
    const m = mockServer((_req, u) => (u.pathname === "/api/ps" ? json({ models: [] }) : json({}, 404)));
    try {
      const first = await detectEngines([m.url]);
      expect(first.length).toBe(1);
      expect(first[0].online).toBe(true);
      expect(m.hits.length).toBeGreaterThan(0);

      setEngineReleased(m.url, true);
      expect(releasedList()).toEqual([m.url]);
      m.hits.length = 0;
      const second = await detectEngines([m.url]);
      expect(m.hits.length).toBe(0); // zero traffic while released
      expect(second.length).toBe(1);
      expect(second[0].phase).toBe("released");
      expect(second[0].online).toBe(false);
      expect(second[0].models).toEqual([]);
      expect(second[0].tokensSec).toBeNull();

      setEngineReleased(m.url, false);
      m.hits.length = 0;
      const third = await detectEngines([m.url]);
      expect(m.hits.length).toBeGreaterThan(0); // monitoring resumes on wake
      expect(third[0].phase).not.toBe("released");
    } finally {
      setEngineReleased(m.url, false);
      m.srv.stop(true);
    }
  });

  test("released_urls round-trips through config", () => {
    const dir = mkdtempSync(join(tmpdir(), "atlas-release-"));
    const prev = process.env.XDG_CONFIG_HOME;
    try {
      process.env.XDG_CONFIG_HOME = dir;
      expect(DEFAULT_CONFIG.releasedUrls).toEqual([]);
      const cfgDir = join(dir, "inference-atlas");
      mkdirSync(cfgDir, { recursive: true });
      writeFileSync(join(cfgDir, "config.toml"), 'released_urls = ["http://a:1"]\n');
      expect(loadConfig().releasedUrls).toEqual(["http://a:1"]);
      saveConfigChanges({ released_urls: ["http://b:2", "http://c:3"] });
      expect(loadConfig().releasedUrls).toEqual(["http://b:2", "http://c:3"]);
    } finally {
      if (prev === undefined) delete process.env.XDG_CONFIG_HOME;
      else process.env.XDG_CONFIG_HOME = prev;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("seedReleased replaces state wholesale", () => {
    seedReleased(["http://x:1", "http://y:2"]);
    expect(releasedList().sort()).toEqual(["http://x:1", "http://y:2"]);
    seedReleased([]);
    expect(releasedList()).toEqual([]);
  });
});

describe("released-engine identity survives restarts", () => {
  const useCacheFile = (file: string) => {
    const prev = process.env.INFERENCE_ATLAS_KIND_CACHE;
    process.env.INFERENCE_ATLAS_KIND_CACHE = file;
    __resetEngineState();
    return () => {
      if (prev === undefined) delete process.env.INFERENCE_ATLAS_KIND_CACHE;
      else process.env.INFERENCE_ATLAS_KIND_CACHE = prev;
    };
  };

  test("probe persists kind; cold restart + release still renders the engine", async () => {
    const dir = mkdtempSync(join(tmpdir(), "atlas-kind-"));
    const cacheFile = join(dir, "engines-cache.json");
    const restore = useCacheFile(cacheFile);
    const m = mockServer((_req, u) => (u.pathname === "/api/ps" ? json({ models: [] }) : json({}, 404)));
    try {
      const first = await detectEngines([m.url]);
      expect(first.length).toBe(1);
      expect(first[0].online).toBe(true);
      expect(existsSync(cacheFile)).toBe(true);
      const written = JSON.parse(readFileSync(cacheFile, "utf8")) as Record<string, { kind: string; source: string }>;
      expect(written[m.url]).toEqual({ kind: "ollama", source: "direct" }); // spec item 5: source stamped

      __resetEngineState(); // simulate restart: memory cleared, config restored
      seedReleased([m.url]);
      const second = await detectEngines([m.url]);
      expect(second.length).toBe(1); // engine must NOT vanish after restart
      expect(second[0].phase).toBe("released");
      expect(second[0].kind).toBe("ollama");
      expect(second[0].online).toBe(false);
      expect(second[0].models).toEqual([]);
      expect(second[0].tokensSec).toBeNull();
    } finally {
      __resetEngineState();
      m.srv.stop(true);
      restore();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("releasedStubFor is null when neither memory nor cache knows the engine", () => {
    const dir = mkdtempSync(join(tmpdir(), "atlas-kind-"));
    const restore = useCacheFile(join(dir, "missing.json"));
    try {
      seedReleased(["http://ghost:1"]);
      expect(releasedStubFor("http://ghost:1")).toBeNull();
      seedReleased([]);
    } finally {
      restore();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});