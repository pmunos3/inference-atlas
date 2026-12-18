import { test, expect, describe } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { parseColorsToml, resolveAliases, isLightHex, omarchyPalette, FALLBACK_COLORS } from "../src/theme";

const TOKYO_NIGHT = `
theme.name = "tokyo-night"
mode = "dark"
accent = "#7aa2f7"
background = "#1a1b26"
foreground = "#a9b1d6"
selection_background = "#292e42"
color8 = "#414868"
red = "#f7768e"
green = "#9ece6a"
yellow = "#e0af68"
blue = "#7aa2f7"
magenta = "#ad8ee6"
cyan = "#449dab"
orange = "#eb927b"
`;

describe("parseColorsToml", () => {
  test("extracts hex colors and mode", () => {
    const { colors, mode } = parseColorsToml(TOKYO_NIGHT);
    expect(mode).toBe("dark");
    expect(colors.accent).toBe("#7aa2f7");
    expect(colors.background).toBe("#1a1b26");
  });

  test("ignores non-color keys", () => {
    const { colors } = parseColorsToml('word_width = 8\naccent = "#ffffff"\n');
    expect(colors.word_width).toBeUndefined();
    expect(colors.accent).toBe("#ffffff");
  });
});

describe("resolveAliases", () => {
  test("maps color0/color7 style keys onto canonical ones", () => {
    const raw = { color0: "#101010", color7: "#e0e0e0", color1: "#ff0000" };
    const out = resolveAliases(raw);
    expect(out.background).toBe("#101010");
    expect(out.foreground).toBe("#e0e0e0");
    expect(out.red).toBe("#ff0000");
  });

  test("falls back to the built-in palette for missing keys", () => {
    const out = resolveAliases({ accent: "#123456" });
    expect(out.accent).toBe("#123456");
    expect(out.background).toBe(FALLBACK_COLORS.background);
  });
});

describe("isLightHex", () => {
  test("gpuwatch channel-sum heuristic", () => {
    expect(isLightHex("#F5F1EA")).toBe(true);
    expect(isLightHex("#1a1b26")).toBe(false);
  });
});

describe("omarchyPalette", () => {
  test("reads a live colors.toml from a fake home", () => {
    const home = mkdtempSync(path.join(tmpdir(), "atlas-theme-"));
    try {
      const dir = path.join(home, ".local", "state", "omarchy", "current", "theme");
      mkdirSync(dir, { recursive: true });
      writeFileSync(path.join(dir, "colors.toml"), TOKYO_NIGHT);
      writeFileSync(path.join(dir, "theme.name"), "tokyo-night\n");
      const p = omarchyPalette(home);
      expect(p.name).toBe("tokyo-night");
      expect(p.mode).toBe("dark");
      expect(p.colors.accent).toBe("#7aa2f7");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("empty home yields the fallback palette", () => {
    const home = mkdtempSync(path.join(tmpdir(), "atlas-theme-"));
    try {
      const p = omarchyPalette(home);
      expect(p.name).toBe("atlas-fallback");
      expect(p.colors.accent).toBe(FALLBACK_COLORS.accent);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});