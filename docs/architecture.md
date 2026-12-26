# Architecture — Inference Atlas

## Stack decision: Bun + TypeScript (not Tauri 2, not Python/GTK4)

The build spec offered Tauri 2 (Rust + Svelte/React) or Python + GTK4/libadwaita
+Cairo and said "justify your choice." We chose **Bun + TypeScript**, compiling
to a single self-contained ELF binary via `bun build --compile`.

### Why

1. **House-style consistency.** Every app in this repo family (camcast, gpuwatch,
   gpufancontrol) ships as one compiled binary with `bin/build`, `bin/test`,
   `share/*.desktop`, and a PKGBUILD. Tauri would add a Rust toolchain, a webview
   dependency (WebKitGTK on Arch is a rolling-target risk), and a two-language
   codebase for zero user-visible benefit.
2. **Wayland compliance without a toolkit.** The spec's Wayland requirements are
   about *launching and window placement*, not widget rendering:
   - Launch from Walker/Omarchy menu → standard `.desktop` file (shipped in `share/`).
   - Hyprland floating-window rule → one line in `hyprland.conf` (documented in README).
   - The UI is a local web page opened with `xdg-open`, which routes through the
     desktop's default browser/window manager natively on Wayland. No X11 assumptions.
3. **Zero runtime dependencies.** `bun build --compile` embeds the runtime and the
   HTML/CSS/JS UI (imported as text) into one ~100 MB static ELF. GTK4 would
   require linking against system libadwaita; Tauri would require WebKitGTK +
   rustc at build time and a webview at run time.
4. **Data collection is 95% shell/procfs.** Every data source in the spec
   (`/proc/cpuinfo`, `/proc/meminfo`, `/proc/stat`, `lsblk`, `/sys/block/*/stat`,
   `/sys/class/hwmon`, `nvidia-smi`, `dmidecode`, HTTP probes of Ollama/llama.cpp/
   vLLM/LM Studio) is trivially callable from Bun via `child_process`/`fetch`.
   Python+GTK4 would need PyGObject plumbing for the same work; Tauri would need
   a Rust sidecar or Tauri commands.
5. **SVG/Canvas rendering is the spec's own suggestion.** The visualization is a
   deterministic SVG scene (see `src/layout.ts` — pure geometry, unit-tested)
   rendered client-side. A webview renders this better than Cairo bindings, and
   the layout engine is testable without a GUI.

### When we would revisit

If the app ever needs a *native window* (no browser), system-tray integration,
or <50 MB binaries, Tauri 2 becomes the right call — the collectors and layout
engine here are UI-agnostic and would port as-is (TS → Rust or stay as a sidecar).

## Components

```
src/
  index.ts        entry: args, server start, xdg-open, signals
  config.ts       ~/.config/inference-atlas/config.toml (tiny TOML-subset parser)
  server.ts       Bun.serve: /, /api/snapshot, /api/layout, /api/theme, /api/demo,
                  /api/settings, /api/nodes (+ ?node= mirror proxy), /api/release,
                  /api/wake (both forward to the owning node when targeted)
  ui.html         self-contained UI (Claude design language, SVG scene, animation)
  layout.ts       pure geometry: cards + TX/RX bus-trace pairs from a snapshot (unit-tested)
  demo.ts         simulation mode (spec's placeholder RTX 4090 / Ryzen 9 7950X)
  types.ts        Snapshot data model
  collectors/
    cpu.ts        /proc/cpuinfo, /proc/stat deltas (per-core), cpufreq, k10temp/coretemp, RAPL package power (powercap delta)
    memory.ts     /proc/meminfo + dmidecode DIMM slots (cached 10 min, degrades if absent)
    gpu.ts        nvidia-smi CSV; AMD sysfs fallback; Intel → graceful empty
    storage.ts    lsblk JSON (mountpoints inherited from partitions), /sys/block stat
                  deltas → MB/s, nvme hwmon temps, model-file disk tagging
    engines.ts    Ollama /api/ps, llama.cpp /props, vLLM /v1/models, LM Studio;
                  tok/s probe prefers server-reported timings.predicted_per_second;
                  router-first discovery when configured (see router.ts)
    router.ts     llama-router contract client: tolerant GET /status parser,
                  POST /admin/preload|unload, router engine-card builder
```

## Data flow

Collectors run on a timer (`poll_hz`, default 2, clamped 2–10). Each poll builds
a `Snapshot`; delta-based metrics (CPU load, disk MB/s) keep previous raw
counters in module state; CPU package power instead measures its own short wrap-corrected delta-energy window per poll. When a llama-router is configured, engine discovery polls its `/status` at most once per `poll_interval_s` instead of probing each backend — the backend sockets are never hit directly, because a direct request would trigger socket activation and defeat the idle unload; an unreachable router falls back to direct probing (logged in the UI). The server caches the latest snapshot; the UI polls
`/api/snapshot` every second and renders via the pure layout engine.

## Degradation matrix (spec requirement)

| Missing source        | Behavior                                  |
|-----------------------|-------------------------------------------|
| dmidecode (no root)   | DIMM tiles hidden, `dimmSource: unavailable`, total from /proc/meminfo |
| nvidia-smi absent     | AMD sysfs path tried; else GPU card shows "none detected" |
| engine offline        | engines[] empty; footer bar shows dashed placeholder |
| lsblk missing         | disks[] empty; placeholder disk card      |
| sensors/hwmon absent  | temp fields render as "—"                 |
| RAPL energy_uj unreadable | CPU power field renders as a dash |
| llama-router unreachable | fallback to direct per-backend probing; UI logs the fallback |

## Verified on target (home-lab AMD box, 2026-12-17)

- Ryzen 5 5600 (6c/12t), 64 GB, 4× NVIDIA (RTX 3060 ×2, RTX 3060 LHR, Quadro T400 Mobile),
  2× 1 TB NVMe + 1 TB SATA — all rendered from live collectors.
- Ollama (`:11434`) and llama.cpp (`:11441`, bound to tailnet IP — configured via
  `engine_urls`, not hardcoded localhost) detected; llama.cpp reports the real
  33.1 GB `Qwen4-35B-A3B-abliterated-Mix-33G.gguf` (Q4_K), and `nvme1n1`
  (`/mnt/data`) is tagged `holdsModel` by scanning `model_dirs`.
- `bun test`: 26 tests green; binary builds and serves.