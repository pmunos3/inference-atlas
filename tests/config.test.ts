import { test, expect } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseToml, loadConfig, saveConfigChanges, DEFAULT_CONFIG } from "../src/config";

test("parseToml: scalars, strings, bools, arrays, comments", () => {
  const t = parseToml(`
# comment line
port = 9100
poll_hz = 5
demo = true
open = false
theme = "claude"
engine_urls = ["http://a:1", "http://b:2"] # trailing comment
`);
  expect(t.port).toBe(9100);
  expect(t.poll_hz).toBe(5);
  expect(t.demo).toBe(true);
  expect(t.open).toBe(false);
  expect(t.theme).toBe("claude");
  expect(t.engine_urls).toEqual(["http://a:1", "http://b:2"]);
});

test("parseToml: empty array", () => {
  const t = parseToml("engine_urls = []");
  expect(t.engine_urls).toEqual([]);
});

test("defaults are sane", () => {
  expect(DEFAULT_CONFIG.port).toBe(8790);
  expect(DEFAULT_CONFIG.pollHz).toBeGreaterThanOrEqual(2);
  expect(DEFAULT_CONFIG.pollHz).toBeLessThanOrEqual(10);
  expect(DEFAULT_CONFIG.llamaRouter).toBeNull(); // router toggle OFF by default (spec item 6)
});

test("parseToml: [section] headers nest keys; flat keys unaffected", () => {
  const t = parseToml(`
port = 8790
[llama_router]
url = "http://100.79.76.68:11450"
poll_interval_s = 5
[other_section]
x = 1
`);
  expect(t.port).toBe(8790);
  expect(t.llama_router).toEqual({ url: "http://100.79.76.68:11450", poll_interval_s: 5 });
  expect(t.other_section).toEqual({ x: 1 });
  // section keys never leak to the top level
  expect(t.url).toBeUndefined();
  expect(t.poll_interval_s).toBeUndefined();
});

test("loadConfig: [llama_router] section parsed; LLAMA_ROUTER_URL env wins", () => {
  const dir = mkdtempSync(join(tmpdir(), "atlas-cfg-"));
  const prevX = process.env.XDG_CONFIG_HOME;
  const prevEnv = process.env.LLAMA_ROUTER_URL;
  process.env.XDG_CONFIG_HOME = dir;
  try {
    mkdirSync(join(dir, "inference-atlas"), { recursive: true });
    const f = join(dir, "inference-atlas", "config.toml");
    writeFileSync(f, '[llama_router]\nurl = "http://r:11450"\npoll_interval_s = 7\n');
    expect(loadConfig().llamaRouter).toEqual({ url: "http://r:11450", pollIntervalS: 7 });
    // env wins over the section but keeps its poll interval
    process.env.LLAMA_ROUTER_URL = "http://env:1";
    expect(loadConfig().llamaRouter).toEqual({ url: "http://env:1", pollIntervalS: 7 });
    delete process.env.LLAMA_ROUTER_URL;
    // unset section + no env -> null -> current direct-probe behavior
    writeFileSync(f, "port = 8790\n");
    expect(loadConfig().llamaRouter).toBeNull();
  } finally {
    if (prevX === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = prevX;
    if (prevEnv === undefined) delete process.env.LLAMA_ROUTER_URL; else process.env.LLAMA_ROUTER_URL = prevEnv;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("saveConfigChanges: edits stay in the head region; [section] preserved", () => {
  const dir = mkdtempSync(join(tmpdir(), "atlas-cfg-"));
  const prevX = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = dir;
  try {
    mkdirSync(join(dir, "inference-atlas"), { recursive: true });
    const f = join(dir, "inference-atlas", "config.toml");
    writeFileSync(f, 'port = 8790\npoll_hz = 2\n\n[llama_router]\nurl = "http://r:11450"\npoll_interval_s = 5\n');
    saveConfigChanges({ port: 9101, engine_urls: ["http://a:1"] });
    const out = readFileSync(f, "utf8");
    expect(out).toContain("port = 9101");
    expect(out).toContain('url = "http://r:11450"'); // section intact
    expect(out).toContain("poll_interval_s = 5");
    // a new key appends to the head, never inside the section
    const lines = out.split("\n");
    const secAt = lines.findIndex((l) => l.trim() === "[llama_router]");
    const newKeyAt = lines.findIndex((l) => l.startsWith("engine_urls"));
    expect(secAt).toBeGreaterThan(-1);
    expect(newKeyAt).toBeGreaterThan(-1);
    expect(newKeyAt).toBeLessThan(secAt);
  } finally {
    if (prevX === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = prevX;
    rmSync(dir, { recursive: true, force: true });
  }
});