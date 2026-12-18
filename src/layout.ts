// SVG layout engine: arranges hardware cards + bus traces from a snapshot.
// Pure geometry — no DOM. Deterministic and unit-testable.
import type { CardLayout, Layout, Snapshot, TraceLayout } from "./types";

export const LAYOUT_W = 1280;
export const LAYOUT_H = 860;
const HEADER_H = 72;
const PAD = 24;
const CARD_GAP = 20;
const TOP_ROW_H = 300;
const BOTTOM_ROW_H = 150;

export function computeLayout(snap: Snapshot): Layout {
  const cards: CardLayout[] = [];
  const traces: TraceLayout[] = [];

  const gpuCount = Math.max(1, snap.gpus.length);
  const diskCount = Math.max(1, snap.disks.length);

  // Top row: GPU card(s) left, CPU center, DRAM right.
  const topY = HEADER_H + PAD;
  const innerW = LAYOUT_W - PAD * 2;
  const gpuW = Math.max(280, Math.min(420, Math.floor(innerW * 0.34)));
  const cpuW = Math.max(280, Math.min(420, Math.floor(innerW * 0.33)));
  const memW = innerW - gpuW - cpuW - CARD_GAP * 2;

  // GPU card shows the first GPU; additional GPUs are listed inside it.
  cards.push({ id: "gpu-0", kind: "gpu", x: PAD, y: topY, w: gpuW, h: TOP_ROW_H, ref: 0 });
  const cpuX = PAD + gpuW + CARD_GAP;
  cards.push({ id: "cpu", kind: "cpu", x: cpuX, y: topY, w: cpuW, h: TOP_ROW_H, ref: 0 });
  cards.push({ id: "mem", kind: "mem", x: cpuX + cpuW + CARD_GAP, y: topY, w: Math.max(220, memW), h: TOP_ROW_H, ref: 0 });

  // Bottom row: one card per disk.
  const botY = topY + TOP_ROW_H + CARD_GAP + 90; // leave room for bus traces
  const diskW = Math.floor((innerW - CARD_GAP * (diskCount - 1)) / diskCount);
  for (let i = 0; i < snap.disks.length; i++) {
    cards.push({ id: `disk-${i}`, kind: "disk", x: PAD + i * (diskW + CARD_GAP), y: botY, w: diskW, h: BOTTOM_ROW_H, ref: i });
  }
  if (snap.disks.length === 0) {
    cards.push({ id: "disk-0", kind: "disk", x: PAD, y: botY, w: innerW, h: BOTTOM_ROW_H, ref: -1 });
  }

  // Bus traces (dashed animated lines between cards).
  const gpuCard = cards.find((c) => c.id === "gpu-0");
  const cpuCard = cards.find((c) => c.id === "cpu")!;
  const memCard = cards.find((c) => c.id === "mem")!;
  const diskCard = cards.find((c) => c.kind === "disk")!;

  const midGpuCpuY = topY + TOP_ROW_H / 2;
  traces.push({
    id: "trace-pcie-gpu",
    from: "gpu-0",
    to: "cpu",
    label: gpuCard ? `PCIe${gpuCard ? ` x${snap.gpus[0]?.pcieWidth ?? "?"}` : ""}` : "PCIe",
    d: `M ${gpuCard ? gpuCard.x + gpuCard.w : cpuX} ${midGpuCpuY} L ${cpuX} ${midGpuCpuY}`,
    active: (snap.gpus[0]?.utilPct ?? 0) > 0,
    color: "#D97757",
    speed: Math.min(1, (snap.gpus[0]?.utilPct ?? 0) / 100 + 0.15),
  });
  traces.push({
    id: "trace-ddr",
    from: "cpu",
    to: "mem",
    label: "DDR",
    d: `M ${cpuX + cpuCard.w} ${midGpuCpuY} L ${memCard.x} ${midGpuCpuY}`,
    active: (snap.cpu?.loadPct ?? 0) > 5,
    color: "#C9A87C",
    speed: Math.min(1, (snap.cpu?.loadPct ?? 0) / 100 + 0.1),
  });
  traces.push({
    id: "trace-nvme",
    from: "cpu",
    to: diskCard.id,
    label: `PCIe x${snap.disks[0]?.transport === "nvme" ? 4 : 2}`,
    d: `M ${cpuX + cpuCard.w / 2} ${topY + TOP_ROW_H} L ${cpuX + cpuCard.w / 2} ${botY} L ${diskCard.x + diskCard.w / 2} ${botY}`,
    active: (diskCard && (snap.disks[diskCard.ref]?.readMBs ?? 0) > 0) || (snap.disks[diskCard.ref]?.writeMBs ?? 0) > 0,
    color: "#8A8578",
    speed: 0.4,
  });

  const footerBar = {
    x: PAD,
    y: botY + BOTTOM_ROW_H + 28,
    w: innerW,
    h: 34,
  };

  return { width: LAYOUT_W, height: Math.max(LAYOUT_H, footerBar.y + footerBar.h + PAD), headerH: HEADER_H, cards, traces, footerBar };
}