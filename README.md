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
  temp, package power via RAPL), DRAM (DIMM slot tiles when `dmidecode` is available, per-DIMM
  estimated used-memory bars, used/cached/free bar), an **inference pool** card grouping every compute GPU (VRAM/util bars,
  power, temp per row), a separate **Display / OS** card for the GPU driving
  your monitors (detected via `display_active`, display-class names, or
  `gpu_display_names`), and **one card + one dedicated bus lane per disk**
  (capacity, used, live MB/s, `holds model` tag; idle drives dimmed).
  Bus traces (PCIe, DDR, disk lanes) are drawn as **TX/RX wire pairs** — two
  parallel traces per link with particles flowing one way per wire (tx =
  from→to, rx = to→from); disk lanes light and speed up per direction from
  measured read/write MB/s. Dash-flow speed matches measured transfer; idle
  wires are dim and solid. Each link carries one rounded label pill so it
  stays readable. Cards and the canvas are sized to
  their content — more GPUs or disks makes the board grow, not scroll awkwardly.
- **View 2 — Inference:** every online engine gets its own listing (separate
  cards: phase, tok/s, model rows), model block bar (segmented,
  colored by residency: VRAM terracotta / RAM sand / disk grey / split striped),
  quantization, param count, context length, KV-cache, GPU/CPU layer split,
  tokens/sec badge + footer readout, phase (idle/prefill/decode).
  Tokens/sec is measured by the app itself: a small probe transaction
  ("The quick brown fox", 24 tokens) runs against each engine with a loaded
  model every `token_probe_s` seconds — Ollama reports exact
  `eval_count`/`eval_duration`; OpenAI-compatible servers prefer the
  server-reported `timings.predicted_per_second` (llama.cpp) and fall back to
  wall-clock vs `usage.completion_tokens`. Preferring server timings keeps the
  badge honest when the engine serializes probes behind `--parallel 1`.
- **Demo mode:** `--demo` or the `demo` button simulates the spec's reference
  hardware (RTX 4090 / Ryzen 9 7950X) when no engine or GPU is present.
- **Theme:** `claude`, `omarchy` (reads the live Omarchy palette from
  `~/.local/state/omarchy/current/theme/colors.toml` — same source gpuwatch
  uses — including mode detection and key aliases), `dark`, or `auto`
  (omarchy when a theme is installed, else claude). Toggle in the header or
  set `theme = ` in config; the choice persists in localStorage.
- **Multi-node mirroring (gpuwatch-style remote access):** `node_urls` lists
  other atlas instances (`"name=http://host:port"`); each becomes a node tab in
  the header and renders that host's own full inference layout. The server
  proxies the selected node's snapshot/layout (`?node=<id>`), so one window can
  mirror a remote system while keeping the local node as its own tab. Unknown
  or unreachable nodes degrade to an error tab, never a crash. Connections are
  managed live from the settings panel — no restart, no editing config by hand.
- **Settings + hotkeys:** press `S` (or the settings button) for the in-app
  settings panel: theme, demo mode, token-probe interval, poll rate, and node
  connections — saved straight back to `config.toml` via `/api/settings`
  (comments and untouched lines preserved). Hotkeys: `S`/`,` settings ·
  `T` theme · `D` demo · `R` release/wake · `1`/`2` views · `[`/`]` cycle
  nodes · `E` export · `Esc` close.
- **VRAM release / wake:** monitoring polls are keep-alives — they reset the
  engine's idle timer, so on-demand unloading (e.g. a systemd socket proxy with
  `--exit-idle-time`) never fires. Press `R` (or an engine card's **release**
  button) to unload models and pause *all* monitoring traffic for that engine,
  letting the host's own idle-release reclaim VRAM; **wake** (or `R` again)
  resumes probing. Ollama engines unload immediately (`keep_alive=0`);
  llama.cpp/vLLM use a native `/release` when the build has one, otherwise
  idle-pause. Released state persists in `config.toml` (`released_urls`) and is
  recoverable from the settings panel across restarts. Release/wake buttons act
  on the viewed node's engines — on a mirrored node the action is forwarded to
  that node, which owns the engines and the released state. Full procedure: see
  [VRAM release & wake](#vram-release--wake--procedure).
- **llama-router (optional, off by default):** point `[llama_router]` at a
  router that fronts socket-activated llama.cpp backends (or set the
  `LLAMA_ROUTER_URL` env) and atlas treats it as the authoritative source for
  those models: ONE `GET /status` per `poll_interval_s` replaces per-backend
  probing, so backend sockets are never hit directly — a direct request would
  trigger socket activation and defeat the host's idle unload. The router
  renders as its own engine card (configured/loaded model counts, aggregate
  VRAM, per-model state with **preload**/**unload** wired to its `/admin`
  endpoints). If the router goes down, atlas falls back to direct per-backend
  discovery and logs the fallback in the UI. Router ≥ 0.4.2 also scrapes
  each *loaded* backend's Prometheus `/metrics` (counter deltas over wall
  time) and republishes `tokens_sec` in `/status`, so tok/s badges stay
  live for traffic that bypasses atlas's own probes — direct clients,
  other agents, streaming sessions. See [Config](#config).
- **Network visibility:** a Network card stacked under the DRAM card (right
  column, opposite the display card) lists every physical ethernet and
  wireless interface (virtual devices like docker0, tailscale0, veth* are
  excluded), with live ↓rx/↑tx MB/s from sysfs counter deltas, link state +
  carrier, link speed, and cumulative totals in tooltips. rx/tx bars scale
  to the negotiated link speed. A routed TX/RX link pair connects the card
  to the CPU through the bus channel and lights up with measured traffic —
  same wire language as the bus lanes.
- **About dialog:** press `A` (or open `/#about`) for the gpuwatch-style
  version modal: app icon, app version (baked from `package.json` at build
  time), UI build stamp, and a direct link into the settings panel.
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

`~/.config/inference-atlas/config.toml` (tiny TOML subset — multi-line arrays
and `[section]` headers OK):

```toml
port = 8790
poll_hz = 2                      # 2–10
engine_urls = [                  # engines bound to non-localhost IPs (e.g. tailnet)
  "http://127.0.0.1:11434",
  "http://192.0.2.55:11434",     # example: documentation-range IP, replace with yours
]
model_dirs = ["~/.ollama/models", "/mnt/data"]   # scanned to tag the disk holding models
theme = "auto"                   # auto | claude | omarchy | dark
token_probe_s = 10               # seconds between tok/s probe transactions; 0 = off
gpu_display_names = []            # extra substrings marking a GPU as display/OS-only
node_urls = []                    # other atlas instances to mirror as node tabs: "name=http://host:port"
released_urls = []                 # engines paused from monitoring (release button); see VRAM release above
bind = "127.0.0.1"               # set to "0.0.0.0" or a tailnet IP to expose the UI
open = true

[llama_router]                   # optional; unset = direct probing (current behavior)
url = "http://192.0.2.50:11450"  # example: documentation-range IP, replace with yours
poll_interval_s = 5              # 1–300; one GET /status per interval, replaces per-backend polls
```

The `LLAMA_ROUTER_URL` env var overrides the section's `url` (env wins; the
section's `poll_interval_s` still applies). While the router is healthy, atlas
polls only `/status` — the backend sockets it reports (`:11440`/`:11441`/
`:11436` in a typical setup) are never probed directly, so a released or
idle-loaded backend stays released. Engine identities persist per discovery
mode (`engines-cache.json` records `source: "router" | "direct"`), and entries
from the other mode are invalidated on startup.

### Hyprland window rule (optional)

Keep the atlas in a predictable floating window:

Omarchy 0.57+ uses Lua config — add to `~/.config/hypr/looknfeel.lua`:

```lua
o.window({ class = "inference-atlas", title = "Inference Atlas" },
  { float = true, size = "1300 864" })
```

(If your browser opens it in a tab instead, rule on the browser class or use
`--app` mode via a custom `.desktop` Exec.)

### systemd user service (optional)

```sh
mkdir -p ~/.config/systemd/user
cp share/inference-atlas.service ~/.config/systemd/user/
systemctl --user enable --now inference-atlas.service
```

## VRAM release & wake — procedure

Monitoring polls are keep-alives: every `/props`, `/health`, `/api/ps` request
— and the tok/s probe's full inference transaction — resets an engine's idle
timer. Engines behind an on-demand unload chain (e.g. a systemd socket proxy
running `systemd-socket-proxyd --exit-idle-time=30min`) therefore never sleep
while Atlas watches them. Release/wake is the per-engine override: it stops
*all* Atlas traffic for one engine and lets the host's own idle mechanism
reclaim VRAM.

**Recommended setup:** leave `token_probe_s = 10` (the default — it powers the
tok/s badges) and manage VRAM with release/wake, not the probe interval.
`token_probe_s = 0` disables probing for *every* engine (telemetry off
everywhere) and only makes sense as a blunt instrument. A released engine gets
zero Atlas traffic at any probe setting.

### Release — free VRAM

1. Open the inference view (`2`) on the node tab whose engines you want to
   act on — buttons work on the local node and on mirrored nodes alike.
2. Click an engine card's **release** button, or press `R`: it releases the
   first online engine, or wakes the first released engine if one exists
   (toggle behaviour).
3. What happens per engine type:
   - **Ollama** — Atlas POSTs `keep_alive=0` for each loaded model; the model
     unloads immediately (verify: `curl -s http://127.0.0.1:11434/api/ps`
     returns an empty model list).
   - **llama.cpp / vLLM** — Atlas tries a native `/release` when the build has
     one; current llama.cpp builds don't, so the result is `idle-pause`:
     Atlas goes quiet and VRAM stays until the *host's* idle timer fires.
4. The card flips to an amber **released** state and the URL is recorded in
   `released_urls` in `config.toml` — the state survives restarts, and the
   settings panel lists released engines with wake buttons. Released engines
   also persist their identity (kind + URL) in `engines-cache.json`, so the
   released card keeps rendering after a restart even though it receives
   zero probes.

### Verify VRAM actually frees

The released state only proves *Atlas* went quiet. Anything else talking to
the engine — another chat session, an agent whose model runs on it, a
script — restarts the idle window on every request. Check independently:

```sh
nvidia-smi --query-gpu=index,memory.used --format=csv,noheader   # VRAM dropping?
journalctl --user -u <engine-unit> -f                            # requests still arriving?
```

If requests keep arriving from a client you didn't expect, that client — not
Atlas — is what's holding the model. To free VRAM **now** instead of waiting
for the timer, stop the on-demand chain directly; a socket-activated proxy
restarts everything on the next request (cold model load ~60–90 s):

```sh
systemctl --user stop llama-server-qwen4-35b-proxy.service   # example unit name
```

### Wake — resume monitoring

Click **wake** on the released card, press `R` again (wakes the first released
engine), or use the settings panel's released list. Probing resumes; expect a
cold reload if the host unloaded the model in the meantime.

### Troubleshooting

- **No release/wake buttons:** they render in the inference view (local and
  mirrored nodes; demo engines are inert). A window opened before an upgrade
  can show stale HTML — hard-refresh (Ctrl+Shift+R); the server sends
  `Cache-Control: no-store` so a reload always picks up the current build.
- **UI unreachable on localhost:** `bind` may be set to a tailnet IP — open
  the UI at that address, not `127.0.0.1`. The service's startup log prints
  the exact URL — `journalctl --user -u inference-atlas | grep serving` —
  — use that same address for desktop app windows (`--app=<url>`).
- **VRAM not freeing after release:** another client is still using the model
  (see above); the idle window restarts on every request from any client.
- **Released state after a restart:** persisted via `released_urls` in
  `config.toml`; if it's gone, the file was edited or replaced.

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
| Engines | Ollama `/api/ps`, llama.cpp `/props`, vLLM `/v1/models`, LM Studio |
| Tokens/sec | app-side probe transactions (Ollama exact eval stats; server-reported timings preferred, wall-clock fallback) + router `/metrics` scrape republish (direct-bypass traffic) |
| Network interfaces | `/sys/class/net/<if>/{operstate,carrier,speed,address,mtu}` + `statistics/{rx,tx}_bytes` deltas (physical NICs + wifi only) |
| About dialog | app version baked from `package.json` at build time; UI build stamp from the served UI |
| Omarchy theme | `~/.local/state/omarchy/current/theme/colors.toml` + `theme.name` |

## Tests

`bin/test` runs `bun test tests/`: layout geometry (bounds, GPU-role grouping,
per-disk lanes, content-driven sizing), Omarchy theme parsing (colors.toml,
key aliases, mode detection), config parsing (scalars, multi-line arrays,
defaults), demo snapshot shape, the network sysfs collector (fake-sysfs
fixtures plus a live-tree filename guard), and live collectors asserting
well-formedness on the real host (never specific values, so CI passes
anywhere).

## Roadmap (planned)

Additional local-LLM engine families are **designed but not integrated** —
no engine code ships yet:

- **Strata** ([Niko1221/Strata](https://github.com/Niko1221/Strata), MIT) —
  local inference engine for 125B-class MoE models (e.g. Qwen3.8-Flash-Next)
  on consumer hardware: NVIDIA RTX 20–50 (8 GB+ per card), AMD RDNA2/3/4,
  Intel Arc, Apple Silicon; Windows/Linux/macOS; multi-GPU via layer-split
  pipeline parallelism; serves OpenAI- and Anthropic-compatible APIs.
  Integration plan: a static `openai_engines` config list (engine kind
  declared, not fingerprinted), probed via `/v1/models` plus a completion
  smoke test, rendered as ordinary engine cards with tok/s + residency.
- **Basalt** ([jesdga95/basalt](https://github.com/jesdga95/basalt), MIT,
  a CUDA-first fork of Strata by Jesús Gulfo) — same integration path,
  gated on hardware: Blackwell only (sm_120; sm_121 on DGX/RTX Spark),
  driver R580+ and CUDA 13. Ampere-and-older hosts (e.g. RTX 30-series,
  sm_86) cannot run it.

Both entries are documentation-only until their hardware or upstream
maturity criteria are met; the full design notes live in the project vault
(private).

## License

MIT — see [LICENSE](LICENSE).