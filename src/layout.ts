// SVG layout engine: arranges hardware cards + bus traces from a snapshot.
// Pure geometry — no DOM. Deterministic and unit-testable.
// Cards are sized to their content: the inference pool grows per GPU row,
// the display card only exists when a display/OS GPU is present, every
// storage device gets its own lane to the CPU, and the canvas height
// follows the actual stack depth.
import { gpuRole } from "./collectors/gpu";
import type { CardLayout, GpuInfo, Layout, Snapshot, TraceLayout } from "./types";

export const LAYOUT_W = 1280;
const HEADER_H = 40;
const PAD = 16;
const CARD_GAP = 14;
const BUS_GAP = 88; // visible bus channel between top-row cards: room for labeled traces (PCIe/DDR pills)
const TRACE_BAND_H = 44; // lane space between the top row and the disk row
const DISK_ROW_H = 120;
const FOOTER_GAP = 28; // model-blocks label + bar clear the disk-row cards above them (cosmetic adjustment 3)
const FOOTER_H = 26;

// content metrics — mirror the drawCard geometry in ui.html exactly so cards
// hug their painted content: no dead space, no clipped overflow.
const CARD_MIN_H = 208;
const CARD_PADDING = 14;
const CARD_TITLE_H = 62; // title+sub baselines to the first content row (gpu/mem branches)
const GPU_ROW_H = 48; // one inference-GPU row: label + 2 bars + gap
const GPU_ROW_TAIL = 32; // painted bottom below a gpu row's top (vram bar bottom)
const DISP_TITLE_H = 58; // display card: title+sub to the first row
const DISP_ROW_H = 30; // one display-GPU row
const DISP_ROW_TAIL = 19; // painted bottom below a display row's top (util bar bottom)
const DIMM_TILE_H = 68; // DIMM tile height — doubled from 34 (cosmetic adjustment 2)
const MEM_DIMM_ZONE = DIMM_TILE_H + 60; // tiles + label/bar/stat/slack below them
const MEM_STAT_ZONE = 48; // label + bar + stat + slack when there are no DIMM tiles

function roleOf(g: GpuInfo): "inference" | "display" {
  return g.role ?? gpuRole(g.name, g.displayActive ?? null);
}

export function computeLayout(snap: Snapshot): Layout {
  const cards: CardLayout[] = [];
  const traces: TraceLayout[] = [];
  const innerW = LAYOUT_W - PAD * 2;

  const infer = snap.gpus.filter((g) => roleOf(g) === "inference");
  const disp = snap.gpus.filter((g) => roleOf(g) === "display");
  const hasGpus = snap.gpus.length > 0;

  // --- top row: [gpu pool (+display below)] [cpu] [mem] -------------------
  const topY = HEADER_H + PAD;
  const cols = hasGpus ? 3 : 2;
  const colW = Math.floor((innerW - BUS_GAP * (cols - 1)) / cols);

  const poolH = hasGpus ? CARD_TITLE_H + Math.max(0, infer.length - 1) * GPU_ROW_H + GPU_ROW_TAIL + CARD_PADDING : 0;
  const dispH = disp.length > 0 ? DISP_TITLE_H + Math.max(0, disp.length - 1) * DISP_ROW_H + DISP_ROW_TAIL + CARD_PADDING : 0;
  const leftH = hasGpus ? poolH + (disp.length > 0 ? CARD_GAP + dispH : 0) : 0;

  // CPU card is sized to its content (mirrors the drawCard geometry in ui.html)
  // and vertically centered in the band: a node on the bus, not a stretched
  // panel with dead space.
  const perCoreN = snap.cpu?.perCore?.length ?? 0;
  const heatCols = Math.min(16, Math.max(1, perCoreN));
  const heatRows = perCoreN > 0 ? Math.ceil(perCoreN / heatCols) : 0;
  const heatInner = colW - CARD_PADDING * 2;
  const heatCell = Math.min(14, Math.floor((heatInner - (heatCols - 1) * 3) / heatCols));
  const cpuH = snap.cpu == null ? 60 : perCoreN === 0 ? 92 : 92 + heatRows * (heatCell + 3);
  // DRAM card: content-fit (DIMM tiles doubled) and vertically centered like
  // the cpu — it sits on the bus, not stretched to the full band.
  const hasDimms = (snap.mem?.dimms?.length ?? 0) > 0;
  const memH = snap.mem == null ? 60 : CARD_TITLE_H + (hasDimms ? MEM_DIMM_ZONE : MEM_STAT_ZONE);
  const topH = Math.max(leftH, CARD_MIN_H, cpuH, memH);
  const cpuY = topY + Math.max(0, Math.round((topH - cpuH) / 2));
  const memY = topY + Math.max(0, Math.round((topH - memH) / 2));

  let x = PAD;
  if (hasGpus) {
    cards.push({
      id: "gpu-pool",
      kind: "gpu",
      x,
      y: topY,
      w: colW,
      h: poolH,
      ref: snap.gpus.findIndex((g) => roleOf(g) === "inference"),
    });
    if (disp.length > 0) {
      cards.push({
        id: "gpu-display",
        kind: "gpu-display",
        x,
        y: topY + poolH + CARD_GAP,
        w: colW,
        h: dispH,
        ref: snap.gpus.findIndex((g) => roleOf(g) === "display"),
      });
    }
    x += colW + BUS_GAP;
  }
  const cpuX = x;
  cards.push({ id: "cpu", kind: "cpu", x: cpuX, y: cpuY, w: colW, h: cpuH, ref: 0 });
  const memX = cpuX + colW + BUS_GAP;
  cards.push({ id: "mem", kind: "mem", x: memX, y: memY, w: colW, h: memH, ref: 0 });

  // --- disk row: one card per storage device -------------------------------
  const botY = topY + topH + TRACE_BAND_H;
  const diskCount = Math.max(1, snap.disks.length);
  // align disk cards under the top-row grid when they fit; else adapt equally
  const disksFit = diskCount * colW + (diskCount - 1) * BUS_GAP <= innerW;
  const diskW = disksFit ? colW : Math.floor((innerW - CARD_GAP * (diskCount - 1)) / diskCount);
  const diskGap = disksFit ? BUS_GAP : CARD_GAP;
  snap.disks.forEach((_d, i) => {
    cards.push({ id: `disk-${i}`, kind: "disk", x: PAD + i * (diskW + diskGap), y: botY, w: diskW, h: DISK_ROW_H, ref: i });
  });
  if (snap.disks.length === 0) {
    cards.push({ id: "disk-0", kind: "disk", x: PAD, y: botY, w: innerW, h: DISK_ROW_H, ref: -1 });
  }

  // --- traces ----------------------------------------------------------------
  const cpuCard = cards.find((c) => c.id === "cpu")!;
  const memCard = cards.find((c) => c.id === "mem")!;
  const midY = topY + topH / 2;

  if (hasGpus) {
    const poolCard = cards.find((c) => c.id === "gpu-pool")!;
    const maxUtil = Math.max(0, ...infer.map((g) => g.utilPct ?? 0));
    const width = (infer[0] ?? snap.gpus[0])?.pcieWidth ?? null;
    traces.push({
      id: "trace-pcie-gpu",
      from: "gpu-pool",
      to: "cpu",
      label: `PCIe${width ? ` x${width}` : ""}`,
      d: `M ${poolCard.x + poolCard.w} ${midY} L ${cpuX} ${midY}`,
      active: maxUtil > 0,
      color: "#D97757",
      speed: Math.min(1, maxUtil / 100 + 0.15),
    });
  }
  if (disp.length > 0) {
    // back trace: display GPU card <-> CPU. Routed through the bus channel
    // below the PCIe pill: across, up, into the cpu's left edge — no crossings.
    const dispCard = cards.find((c) => c.id === "gpu-display")!;
    const startX = dispCard.x + dispCard.w;
    const startY = dispCard.y + Math.round(dispCard.h / 2);
    const chX = cpuCard.x - 30;
    const entryY = Math.min(cpuCard.y + cpuCard.h - 10, Math.round(midY + cpuCard.h * 0.22));
    traces.push({
      id: "trace-pcie-display",
      from: "gpu-display",
      to: "cpu",
      label: "PCIe",
      d: `M ${startX} ${startY} L ${chX} ${startY} L ${chX} ${entryY} L ${cpuCard.x} ${entryY}`,
      active: (disp[0]?.utilPct ?? 0) > 0,
      color: "#8A8578",
      speed: Math.min(1, (disp[0]?.utilPct ?? 0) / 100 + 0.15),
    });
  }
  traces.push({
    id: "trace-ddr",
    from: "cpu",
    to: "mem",
    label: "DDR",
    d: `M ${cpuX + cpuCard.w} ${midY} L ${memCard.x} ${midY}`,
    active: (snap.cpu?.loadPct ?? 0) > 5,
    color: "#C9A87C",
    speed: Math.min(1, (snap.cpu?.loadPct ?? 0) / 100 + 0.1),
  });

  // one lane per storage device: CPU bottom edge -> down -> across -> disk top
  const cpuBottom = cpuCard.y + cpuCard.h;
  const laneMidY = topY + topH + TRACE_BAND_H / 2;
  const diskCards = cards.filter((c) => c.kind === "disk");
  const nLanes = Math.max(1, diskCards.length);
  diskCards.forEach((dc, i) => {
    const disk = snap.disks[dc.ref];
    const sx = Math.round(cpuCard.x + (cpuCard.w * (i + 1)) / (nLanes + 1));
    const dx = Math.round(dc.x + dc.w / 2);
    const transport = disk?.transport ?? "io";
    const label =
      transport === "nvme" ? "PCIe x4" : transport === "sata" ? "SATA" : transport === "usb" ? "USB" : transport.toUpperCase();
    const rw = (disk?.readMBs ?? 0) + (disk?.writeMBs ?? 0);
    traces.push({
      id: `trace-disk-${dc.ref >= 0 ? dc.ref : i}`,
      from: "cpu",
      to: dc.id,
      label,
      d: `M ${sx} ${cpuBottom} L ${sx} ${laneMidY} L ${dx} ${laneMidY} L ${dx} ${dc.y}`,
      active: rw > 0.5,
      color: disk?.holdsModel ? "#D97757" : "#8A8578",
      speed: Math.min(1, 0.15 + rw / 1200),
    });
  });

  const footerBar = { x: PAD, y: botY + DISK_ROW_H + FOOTER_GAP, w: innerW, h: FOOTER_H };
  return { width: LAYOUT_W, height: footerBar.y + footerBar.h + PAD, headerH: HEADER_H, cards, traces, footerBar };
}