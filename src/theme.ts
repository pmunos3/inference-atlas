// Omarchy theme resolution: parse the active theme's colors.toml the same way
// gpuwatch does (~/.local/state/omarchy/current/theme/colors.toml), with key
// aliases, mode detection, and a fallback palette when no theme is installed.
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

export interface ThemePalette {
  name: string;
  mode: "light" | "dark";
  colors: Record<string, string>;
}

// gpuwatch-compatible fallback (Omarchy default accent on near-black).
export const FALLBACK_COLORS: Record<string, string> = {
  accent: "#FFD60A",
  background: "#0e0e10",
  foreground: "#e6e6e9",
  selection: "#3a3a40",
  muted: "#5c5c66",
  red: "#f7768e",
  green: "#9ece6a",
  yellow: "#e0af68",
  orange: "#ff9e64",
  blue: "#7aa2f7",
  magenta: "#bb9af7",
  cyan: "#7dcfff",
};

// Canonical key -> accepted source keys, first match wins (gpuwatch parity).
const KEY_ALIASES: Array<[string, string[]]> = [
  ["background", ["background", "bg", "color0"]],
  ["foreground", ["foreground", "fg", "color7"]],
  ["red", ["red", "color1"]],
  ["green", ["green", "color2"]],
  ["yellow", ["yellow", "color3"]],
  ["blue", ["blue", "color4"]],
  ["magenta", ["magenta", "color5", "purple"]],
  ["cyan", ["cyan", "color6"]],
  ["muted", ["muted", "color8", "dark_foreground"]],
  ["selection", ["selection", "selection_background", "color8", "background"]],
  ["orange", ["orange", "yellow"]],
];

const ENTRY_RE = /^\s*([a-z0-9_]+)\s*=\s*(?:"|#)?(#[0-9a-fA-F]{6}|light|dark)/;

/** Parse colors.toml content into a raw key->value map + optional mode. */
export function parseColorsToml(text: string): { colors: Record<string, string>; mode: string | null } {
  const colors: Record<string, string> = {};
  let mode: string | null = null;
  for (const line of text.split("\n")) {
    const m = ENTRY_RE.exec(line);
    if (!m) continue;
    const key = m[1];
    const val = m[2];
    if (val === "light" || val === "dark") {
      if (key === "mode" || key === "theme_type") mode = val;
      continue;
    }
    colors[key] = val;
  }
  return { colors, mode };
}

/** gpuwatch's heuristic: sum of RGB channels > 382 => light background. */
export function isLightHex(hex: string): boolean {
  const n = parseInt(hex.slice(1), 16);
  if (!Number.isFinite(n)) return false;
  const r = (n >> 16) & 0xff;
  const g = (n >> 8) & 0xff;
  const b = n & 0xff;
  return r + g + b > 382;
}

/** Resolve aliases into canonical keys; fill gaps from fallbacks. */
export function resolveAliases(raw: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = { ...FALLBACK_COLORS };
  for (const [canon, sources] of KEY_ALIASES) {
    for (const src of sources) {
      const v = raw[src];
      if (v && /^#[0-9a-fA-F]{6}$/.test(v)) {
        out[canon] = v;
        break;
      }
    }
  }
  // accent: explicit key, else color4/blue, else yellow
  const accent = raw.accent ?? raw.color4 ?? raw.blue ?? raw.yellow;
  if (accent && /^#[0-9a-fA-F]{6}$/.test(accent)) out.accent = accent;
  return out;
}

function themeDirs(home: string): string[] {
  return [
    path.join(home, ".local", "state", "omarchy", "current", "theme"),
    path.join(home, ".config", "omarchy", "current", "theme"),
  ];
}

function readThemeName(dir: string): string | null {
  // Omarchy puts theme.name as a sibling of the theme dir, not inside it.
  const candidates = [
    path.join(dir, "theme.name"),
    path.join(dir, "name"),
    path.join(dir, "..", "theme.name"),
  ];
  for (const p of candidates) {
    if (existsSync(p)) {
      try {
        const t = readFileSync(p, "utf8").trim();
        if (t.length > 0) return t;
      } catch {
        /* ignore */
      }
    }
  }
  return null;
}

/** Load the active Omarchy theme; returns null when no colors.toml exists. */
export function loadOmarchyTheme(home: string): ThemePalette | null {
  for (const dir of themeDirs(home)) {
    const p = path.join(dir, "colors.toml");
    if (!existsSync(p)) continue;
    let text: string;
    try {
      text = readFileSync(p, "utf8");
    } catch {
      continue;
    }
    const { colors, mode } = parseColorsToml(text);
    if (Object.keys(colors).length === 0) continue;
    let resolvedMode: "light" | "dark" = "dark";
    if (mode === "light" || mode === "dark") {
      resolvedMode = mode;
    } else if (existsSync(path.join(dir, "light.mode"))) {
      resolvedMode = "light";
    } else if (colors.background && isLightHex(colors.background)) {
      resolvedMode = "light";
    }
    return { name: readThemeName(dir) ?? "omarchy", mode: resolvedMode, colors: resolveAliases(colors) };
  }
  return null;
}

/** The palette the UI should use for the "omarchy" theme, fallback included. */
export function omarchyPalette(home: string): ThemePalette {
  const t = loadOmarchyTheme(home);
  if (t) return t;
  return { name: "atlas-fallback", mode: "dark", colors: { ...FALLBACK_COLORS } };
}