// A2 interim pause hotkey — static contract over src/ui.html: the pill
// exists hidden by default, the hint bar advertises P, the keydown chain
// binds p → setPaused, and the 1 Hz interval is owned solely by the loops
// block (startLoops) so pausing really stops the svg rebuild churn.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const html = readFileSync(join(import.meta.dir, "..", "src", "ui.html"), "utf8");

test("pause pill exists, hidden by default", () => {
  expect(html).toContain('id="pause-pill"');
  const tag = html.match(/<span[^>]*id="pause-pill"[^>]*>/)?.[0] ?? "";
  expect(tag).toContain("display:none");
});

test("hint bar advertises the P pause hotkey", () => {
  expect(html).toContain("P pause");
});

test("keydown chain binds p to the pause toggle", () => {
  expect(html).toMatch(/k === "p"\) setPaused\(!paused\)/);
});

test("refresh + particle loops are pause-aware", () => {
  expect(html).toContain("function startLoops()");
  expect(html).toContain("function stopLoops()");
  expect(html).toContain("function setPaused(");
  // exactly one interval, owned by startLoops; no untracked rAF kickoff
  expect(html.match(/setInterval\(refresh, 1000\)/g)?.length).toBe(1);
  expect(html).toContain("particleRAF = paused ? 0 : requestAnimationFrame(animateParticles);");
  expect(html).not.toMatch(/^requestAnimationFrame\(animateParticles\);$/m);
});