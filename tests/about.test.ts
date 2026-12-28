// About-popup wiring (v0.6.4 task 2): the server is the version source of
// truth — /api/about reports the packaged app version (package.json) plus
// the UI rendering version (UI_VERSION from ui.html), and /app-icon.svg
// serves share/inference-atlas.svg so the popup image can never drift from
// the packaged icon.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { startServer } from "../src/server";
import { DEFAULT_CONFIG } from "../src/config";

const root = join(import.meta.dir, "..");

async function withServer(fn: (base: string) => Promise<void>) {
  const srv = await startServer({
    ...DEFAULT_CONFIG,
    port: 0, // ephemeral
    demo: true, // no hardware probing during tests
    open: false,
    bind: "127.0.0.1",
    engineUrls: [],
    modelDirs: [],
    nodeUrls: [],
    releasedUrls: [],
  });
  try {
    await fn(srv.url);
  } finally {
    await srv.stop();
  }
}

describe("about endpoints", () => {
  test("/api/about reports package + UI versions from the server build", async () => {
    await withServer(async (base) => {
      const r = await fetch(base + "/api/about");
      expect(r.status).toBe(200);
      const j = await r.json();
      const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
      expect(j.appVersion).toBe(pkg.version);
      const html = readFileSync(join(root, "src/ui.html"), "utf8");
      const m = html.match(/UI_VERSION = "([^"]+)"/);
      expect(j.uiVersion).toBe(m?.[1]);
      expect(j.uiVersion).not.toBe("unknown");
    });
  });

  test("/app-icon.svg serves the packaged app icon byte-for-byte", async () => {
    await withServer(async (base) => {
      const r = await fetch(base + "/app-icon.svg");
      expect(r.status).toBe(200);
      expect(r.headers.get("content-type")).toContain("image/svg+xml");
      const body = await r.text();
      expect(body.startsWith("<svg")).toBe(true);
      const icon = readFileSync(join(root, "share/inference-atlas.svg"), "utf8");
      expect(body).toBe(icon);
    });
  });

  test("/api/layout X-Atlas-UI header matches /api/about uiVersion", async () => {
    await withServer(async (base) => {
      const h = (await fetch(base + "/api/layout")).headers.get("X-Atlas-UI");
      const j = await (await fetch(base + "/api/about")).json();
      expect(h).toBe(j.uiVersion);
    });
  });
});