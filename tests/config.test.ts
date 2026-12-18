import { test, expect } from "bun:test";
import { parseToml, DEFAULT_CONFIG } from "../src/config";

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
});