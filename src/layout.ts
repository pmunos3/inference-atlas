// SVG layout engine: arranges hardware cards + bus traces from a snapshot.
// Pure geometry — no DOM. Deterministic and unit-testable.
// Cards are sized to their content: the inference pool grows per GPU row,
// the display card only exists when a display/OS GPU is present, every
// storage device gets its own lane to the CPU, and the canvas height
// follows the actual stack depth.
import { gpuRole } from "./collectors/gpu";
import type { CardLayout, GpuInfo, Layout, Snapshot, TraceLayout } from "./types";

export const LAYOUT_W = 1280;
const HEADER_H = 72;
const PAD = 24;
const CARD_GAP = 20;
const TRACE_BAND_H = 76; // lane space between the top row and the disk row
const DISK_ROW_H = 150;
const FOOTER_GAP = 28;
const FOOTER_H = 34;

// content metrics
const CARD_TITLE_H = 46; // title + subtitle zone
const GPU_ROW_H = 58; // one inference-GPU row in the pool card
const DISPLAY_ROW_H = 34; // one display-GPU row
const CARD_MIN_H = 240;
const CARD_PADDING = 14;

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
  const colW = Math.floor((innerW - CARD_GAP * (cols - 1)) / cols);

  const poolH = hasGpus ? CARD_TITLE_H + Math.max(1, infer.length) * GPU_ROW_H + CARD_PADDING : 0;
  const dispH = disp.length > 0 ? CARD_TITLE_H - 8 + disp.length * DISPLAY_ROW_H + CARD_PADDING : 0;
  const leftH = hasGpus ? poolH + (disp.length > 0 ? CARD_GAP + dispH : 0) : 0;
  const topH = Math.max(leftH, CARD_MIN_H);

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
    x += colW + CARD_GAP;
  }
  const cpuX = x;
  cards.push({ id: "cpu", kind: "cpu", x: cpuX, y: topY, w: colW, h: topH, ref: 0 });
  const memX = cpuX + colW + CARD_GAP;
  cards.push({ id: "mem", kind: "mem", x: memX, y: topY, w: colW, h: topH, ref: 0 });

  // --- disk row: one card per storage device -------------------------------
  const botY = topY + topH + TRACE_BAND_H;
  const diskCount = Math.max(1, snap.disks.length);
  const diskW = Math.floor((innerW - CARD_GAP * (diskCount - 1)) / diskCount);
  snap.disks.forEach((_d, i) => {
    cards.push({ id: `disk-${i}`, kind: "disk", x: PAD + i * (diskW + CARD_GAP), y: botY, w: diskW, h: DISK_ROW_H, ref: i });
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
  const cpuBottom = topY + topH;
  const laneMidY = cpuBottom + TRACE_BAND_H / 2;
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