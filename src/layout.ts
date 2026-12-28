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
const NET_ROW_H = 40; // one network interface row: label + rx/tx bars + slack
const NET_ROW_TAIL = 20; // painted bottom below the last net row

const TRACE_OFFSET = 5; // perpendicular separation of a link's TX/RX wire pair (px)

// Miter-offset an "M x y L x y ..." polyline sideways by `off` px (sign picks
// the side). Corners get a true miter join; near-reversals fall back to the
// segment normal so the offset can never spike. Pure string->string geometry.
function offsetPath(d: string, off: number): string {
  const nums = d.match(/-?\d+(?:\.\d+)?/g)!.map(Number);
  const pts: [number, number][] = [];
  for (let i = 0; i + 1 < nums.length; i += 2) {
    const p: [number, number] = [nums[i], nums[i + 1]];
    const last = pts[pts.length - 1];
    if (!last || last[0] !== p[0] || last[1] !== p[1]) pts.push(p);
  }
  if (pts.length < 2) return d;
  const normal = (a: [number, number], b: [number, number]): [number, number] => {
    const dx = b[0] - a[0], dy = b[1] - a[1];
    const len = Math.hypot(dx, dy);
    return len === 0 ? [0, 0] : [-dy / len, dx / len];
  };
  const r1 = (v: number) => Math.round(v * 10) / 10;
  const out = pts.map((p, i) => {
    if (i === 0 || i === pts.length - 1) {
      const j = i === 0 ? 0 : pts.length - 2;
      const [nx, ny] = normal(pts[j], pts[j + 1]);
      return [r1(p[0] + nx * off), r1(p[1] + ny * off)];
    }
    const [ax, ay] = normal(pts[i - 1], pts[i]);
    const [bx, by] = normal(pts[i], pts[i + 1]);
    const denom = 1 + (ax * bx + ay * by);
    if (denom < 0.2) return [r1(p[0] + ax * off), r1(p[1] + ay * off)]; // ~180° reversal: bevel, no spike
    return [r1(p[0] + (off * (ax + bx)) / denom), r1(p[1] + (off * (ay + by)) / denom)];
  });
  return out.map((p, i) => `${i === 0 ? "M" : "L"} ${p[0]} ${p[1]}`).join(" ");
}

// One bus link = two parallel wires: tx carries from→to traffic, rx the
// reverse. Per-direction activity lets disk lanes light up independently for
// reads vs writes; links with only aggregate telemetry pass the same state twice.
function tracePair(
  link: string, from: string, to: string, label: string, baseD: string, color: string,
  tx: { active: boolean; speed: number },
  rx: { active: boolean; speed: number },
): TraceLayout[] {
  return [
    { id: `${link}-tx`, link, dir: "tx", from, to, label, d: offsetPath(baseD, TRACE_OFFSET), active: tx.active, color, speed: tx.speed },
    { id: `${link}-rx`, link, dir: "rx", from, to, label, d: offsetPath(baseD, -TRACE_OFFSET), active: rx.active, color, speed: rx.speed },
  ];
}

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
  // v0.6.5 A3: the right column TOP-ALIGNS with the left column — the user's
  // annotated screenshot ("move this side up to level with left side") retired
  // band centering for mem. topH still drives cpuY (cpu stays band-centered) and
  // midY (the DDR trace entry, which mem spans either way).
  const memY = topY;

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

  // --- net card: column-width card stacked under the DRAM card -------------
  // v0.6.5 A1: relocated from the full-width strip below the disk row into
  // the right column under mem — opposite the display card, uniform with
  // the other column cards. Its presence shifts the disk row down (botY
  // below) so the card never collides with disk-2's cell.
  const netIfaces = snap.network ?? [];
  const netH = netIfaces.length
    ? CARD_TITLE_H + netIfaces.length * NET_ROW_H + NET_ROW_TAIL + CARD_PADDING
    : 0;
  const netY = netIfaces.length ? memY + memH + CARD_GAP : 0;
  if (netIfaces.length) {
    cards.push({ id: "net", kind: "net", x: memX, y: netY, w: colW, h: netH, ref: -1 });
  }

  // --- disk row: one card per storage device -------------------------------
  // Row top clears BOTH the top-row trace band and the net card stack.
  const botY = Math.max(
    topY + topH + TRACE_BAND_H,
    // v0.6.5 A3: lane zone starts directly below the net card — the user's
    // "tighten up more (remove space)" annotation. Dropping the CARD_GAP pulls
    // the disk row up 14px; lane wires still pass 17px below the card edge and
    // pills keep their 12.5px clearance above the disk row (band unchanged).
    netIfaces.length ? netY + netH + TRACE_BAND_H : 0,
  );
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

  // --- traces: one TX/RX wire pair per link --------------------------------
  const cpuCard = cards.find((c) => c.id === "cpu")!;
  const memCard = cards.find((c) => c.id === "mem")!;
  const midY = topY + topH / 2;

  if (hasGpus) {
    const poolCard = cards.find((c) => c.id === "gpu-pool")!;
    const maxUtil = Math.max(0, ...infer.map((g) => g.utilPct ?? 0));
    const width = (infer[0] ?? snap.gpus[0])?.pcieWidth ?? null;
    // aggregate util only — both directions share the same activity
    const act = { active: maxUtil > 0, speed: Math.min(1, maxUtil / 100 + 0.15) };
    traces.push(...tracePair("trace-pcie-gpu", "gpu-pool", "cpu", `PCIe${width ? ` x${width}` : ""}`,
      `M ${poolCard.x + poolCard.w} ${midY} L ${cpuX} ${midY}`, "#D97757", act, act));
  }
  if (disp.length > 0) {
    // back trace: display GPU card <-> CPU. Routed through the bus channel
    // below the PCIe pill: across, up, into the cpu's left edge — no crossings.
    const dispCard = cards.find((c) => c.id === "gpu-display")!;
    const startX = dispCard.x + dispCard.w;
    const startY = dispCard.y + Math.round(dispCard.h / 2);
    const chX = cpuCard.x - 30;
    const entryY = Math.min(cpuCard.y + cpuCard.h - 10, Math.round(midY + cpuCard.h * 0.22));
    const util = disp[0]?.utilPct ?? 0;
    const act = { active: util > 0, speed: Math.min(1, util / 100 + 0.15) };
    traces.push(...tracePair("trace-pcie-display", "gpu-display", "cpu", "PCIe",
      `M ${startX} ${startY} L ${chX} ${startY} L ${chX} ${entryY} L ${cpuCard.x} ${entryY}`, "#8A8578", act, act));
  }
  {
    const load = snap.cpu?.loadPct ?? 0;
    const act = { active: load > 5, speed: Math.min(1, load / 100 + 0.1) };
    traces.push(...tracePair("trace-ddr", "cpu", "mem", "DDR",
      `M ${cpuX + cpuCard.w} ${midY} L ${memCard.x} ${midY}`, "#C9A87C", act, act));
  }

  // one lane per storage device: CPU bottom edge -> down -> across -> disk top
  const cpuBottom = cpuCard.y + cpuCard.h;
  // lane channel sits TRACE_BAND_H/2 above the disk row — below the net
  // card when one shifted the row down, so lanes pass under it, never through
  const laneMidY = botY - TRACE_BAND_H / 2;
  const diskCards = cards.filter((c) => c.kind === "disk");
  const nLanes = Math.max(1, diskCards.length);
  diskCards.forEach((dc, i) => {
    const disk = snap.disks[dc.ref];
    const sx = Math.round(cpuCard.x + (cpuCard.w * (i + 1)) / (nLanes + 1));
    const dx = Math.round(dc.x + dc.w / 2);
    const transport = disk?.transport ?? "io";
    const label =
      transport === "nvme" ? "PCIe x4" : transport === "sata" ? "SATA" : transport === "usb" ? "USB" : transport.toUpperCase();
    // direction-aware: tx wire carries writes (cpu→disk), rx carries reads
    // (disk→cpu); each lights and speeds up from its own measured MB/s.
    const wMBs = disk?.writeMBs ?? 0;
    const rMBs = disk?.readMBs ?? 0;
    traces.push(...tracePair(`trace-disk-${dc.ref >= 0 ? dc.ref : i}`, "cpu", dc.id, label,
      `M ${sx} ${cpuBottom} L ${sx} ${laneMidY} L ${dx} ${laneMidY} L ${dx} ${dc.y}`,
      disk?.holdsModel ? "#D97757" : "#8A8578",
      { active: wMBs > 0.5, speed: Math.min(1, 0.15 + wMBs / 1200) },
      { active: rMBs > 0.5, speed: Math.min(1, 0.15 + rMBs / 1200) }));
  });

  if (netIfaces.length) {
    // v0.6.5 A1: a real cpu→net link pair (replaces the old uplink stub).
    // Routed through the cpu↔mem bus channel: out of the cpu's right edge
    // below the DDR trace, down the channel gap, into the net card's left
    // edge — no wire crosses a card. tx dots flow cpu→net (transmit), rx
    // dots flow back in (receive) — same wire language as the bus lanes.
    const netCard = cards.find((c) => c.id === "net")!;
    const chX = netCard.x - BUS_GAP / 2; // bus-channel centre, cpu↔mem gap
    const exitY = cpuCard.y + cpuCard.h - 12; // below the DDR midline
    const entryY = netCard.y + Math.round(netCard.h / 2);
    const scaleMBs = Math.max(
      12.5,
      ...netIfaces.map((n) => (n.speedMbps != null ? n.speedMbps / 8 : 0)),
    );
    const maxTx = Math.max(0, ...netIfaces.map((n) => n.txMBs ?? 0));
    const maxRx = Math.max(0, ...netIfaces.map((n) => n.rxMBs ?? 0));
    traces.push(...tracePair("trace-net", "cpu", "net", "NET",
      `M ${cpuCard.x + cpuCard.w} ${exitY} L ${chX} ${exitY} L ${chX} ${entryY} L ${netCard.x} ${entryY}`, "#8A8578",
      { active: maxTx > 0.05, speed: Math.min(1, 0.15 + maxTx / scaleMBs) },
      { active: maxRx > 0.05, speed: Math.min(1, 0.15 + maxRx / scaleMBs) }));
  }

  // Model-blocks footer strip removed 2026-12-27: the per-engine strips in
  // the inference panel carry it now (drawBlockStrip in ui.html).
  return { width: LAYOUT_W, height: Math.max(botY + DISK_ROW_H + PAD, netY + netH + PAD), headerH: HEADER_H, cards, traces };
}