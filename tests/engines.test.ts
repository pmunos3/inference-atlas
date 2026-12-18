import { test, expect } from "bun:test";
import { detectEngines } from "../src/collectors/engines";

test("detectEngines: unreachable URLs yield empty list, no throw", async () => {
  const res = await detectEngines(["http://127.0.0.1:1", "http://127.0.0.1:2"]);
  expect(res).toEqual([]);
}, 10000);

test("detectEngines: finds local ollama/llama.cpp when running (host-specific, soft)", async () => {
  // Only asserts shape when something answers; never fails CI where nothing runs.
  const res = await detectEngines(["http://127.0.0.1:11434", "http://127.0.0.1:11441"]);
  for (const e of res) {
    expect(["ollama", "llamacpp", "vllm", "lmstudio"]).toContain(e.kind);
    expect(e.online).toBe(true);
    expect(Array.isArray(e.models)).toBe(true);
    expect(typeof e.url).toBe("string");
  }
}, 15000);