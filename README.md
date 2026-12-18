# Inference Atlas

Live hardware + inference visualization for Omarchy (Arch + Hyprland, Wayland).
Renders a stylized motherboard map of your real CPU/DRAM/GPU/storage with animated
bus traces, and attaches to local LLM engines (Ollama, llama.cpp, vLLM, LM Studio)
to show where a running model actually lives — disk, RAM, or VRAM.

Built in the Claude design language: cream/charcoal grounds, terracotta accent,
serif headings, monospace numerals. No neon, no gamer styling. An Omarchy theme
mode recolors everything from your live `colors.toml` (gpuwatch-style).

![layout view](docs/screenshot.png)
![inference view](docs/inference-view.png)

## Features

- **View 1 — Layout:** top-down board with CPU (per-core load heatmap, clock,
  temp), DRAM (DIMM slot tiles when `dmidecode` is available, used/cached/free
  bar), an **inference pool** card grouping every compute GPU (VRAM/util bars,
  power, temp per row), a separate **Display / OS** card for the GPU driving
  your monitors (detected via `display_active`, display-class names, or
  `gpu_display_names`), and **one card + one dedicated bus lane per disk**
  (capacity, used, live MB/s, `holds model` tag; idle drives dimmed).
  Bus traces (PCIe, DDR) animate with dash-flow whose speed matches measured
  transfer; idle traces are dim and solid. Every link carries a rounded label
  pill at its midpoint so it stays readable. Cards and the canvas are sized to
  their content — more GPUs or disks makes the board grow, not scroll awkwardly.
- **View 2 — Inference:** engine auto-detection, model block bar (segmented,
  colored by residency: VRAM terracotta / RAM sand / disk grey / split striped),
  quantization, param count, context length, KV-cache, GPU/CPU layer split,
  tokens/sec badge + footer readout, phase (idle/prefill/decode).
  Tokens/sec is measured by the app itself: a small probe transaction
  ("The quick brown fox", 24 tokens) runs against each engine with a loaded
  model every `token_probe_s` seconds — Ollama reports exact
  `eval_count`/`eval_duration`; OpenAI-compatible servers are timed wall-clock
  against `usage.completion_tokens`.
- **Demo mode:** `--demo` or the `demo` button simulates the spec's reference
  hardware (RTX 4090 / Ryzen 9 7950X) when no engine or GPU is present.
- **Theme:** `claude`, `omarchy` (reads the live Omarchy palette from
  `~/.local/state/omarchy/current/theme/colors.toml` — same source gpuwatch
  uses — including mode detection and key aliases), `dark`, or `auto`
  (omarchy when a theme is installed, else claude). Toggle in the header or
  set `theme = ` in config; the choice persists in localStorage.
- **Degrades gracefully:** missing `dmidecode`, no NVIDIA, no engine, no `lsblk`
  all render placeholders instead of crashing.

## Build

```sh
bun install          # no runtime deps; bun is the only toolchain requirement
bin/build            # → dist/inference-atlas (single self-contained ELF)
bin/test             # bun test tests/
```

## Run

```sh
./dist/inference-atlas              # serves http://127.0.0.1:8790 and opens browser
./dist/inference-atlas --demo       # simulation mode
./dist/inference-atlas --no-open --port 9100
```

### Config

`~/.config/inference-atlas/config.toml` (tiny TOML subset, multi-line arrays OK):

```toml
port = 8790
poll_hz = 2                      # 2–10
engine_urls = [                  # engines bound to non-localhost IPs (e.g. tailnet)
  "http://127.0.0.1:11434",
  "http://100.64.0.1:11434",
]
model_dirs = ["~/.ollama/models", "/mnt/data"]   # scanned to tag the disk holding models
theme = "auto"                   # auto | claude | omarchy | dark
token_probe_s = 10               # seconds between tok/s probe transactions; 0 = off
gpu_display_names = []            # extra substrings marking a GPU as display/OS-only
open = true
```

### Hyprland window rule (optional)

Keep the atlas in a predictable floating window:

```conf
windowrulev2 = float, class:^(inference-atlas)$, title:^(Inference Atlas)$
windowrulev2 = size 1300 900, class:^(inference-atlas)$, title:^(Inference Atlas)$
```

(If your browser opens it in a tab instead, rule on the browser class or use
`--app` mode via a custom `.desktop` Exec.)

### systemd user service (optional)

```sh
mkdir -p ~/.config/systemd/user
cp share/inference-atlas.service ~/.config/systemd/user/
systemctl --user enable --now inference-atlas.service
```

## AUR packaging

`PKGBUILD` builds from the GitHub tag with `bun build --compile` and installs
the binary to `/usr/bin/inference-atlas` plus the `.desktop` entry.

## Data sources

| Component | Source |
|---|---|
| CPU model/cores | `/proc/cpuinfo` |
| CPU load (total + per-core) | `/proc/stat` deltas |
| CPU clock | `/sys/devices/system/cpu/cpu0/cpufreq/scaling_cur_freq` |
| CPU temp | hwmon `k10temp` (AMD) / `coretemp` (Intel) |
| Memory | `/proc/meminfo` |
| DIMM slots | `dmidecode -t 17` (needs root; cached 10 min; optional) |
| NVIDIA GPUs | `nvidia-smi --query-gpu=...` CSV (incl. `display_active`, link width max) |
| AMD GPUs | `/sys/class/drm/card*/device/mem_info_vram_*` |
| GPU role (inference vs display/OS) | `display_active`, display-class name patterns, `gpu_display_names` |
| Disks | `lsblk -b -J -p` (mountpoints inherited from partitions) |
| Disk I/O | `/sys/block/*/stat` sector deltas |
| NVMe temp | `/sys/class/block/*/device/hwmon/*/temp1_input` |
| Model residency | scan `model_dirs` for largest file → matching disk |
| Engines | Ollama `/api/ps`, llama.cpp `/props` + `/metrics`, vLLM `/v1/models`, LM Studio |
| Tokens/sec | app-side probe transactions (Ollama exact eval stats; wall-clock vs usage tokens) |
| Omarchy theme | `~/.local/state/omarchy/current/theme/colors.toml` + `theme.name` |

## Tests

`bin/test` runs `bun test tests/`: layout geometry (bounds, GPU-role grouping,
per-disk lanes, content-driven sizing), Omarchy theme parsing (colors.toml,
key aliases, mode detection), config parsing (scalars, multi-line arrays,
defaults), demo snapshot shape, and live collectors asserting well-formedness
on the real host (never specific values, so CI passes anywhere).

## License

MIT — see [LICENSE](LICENSE).