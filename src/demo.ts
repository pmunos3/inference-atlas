// Demo/simulation mode: synthesizes a plausible snapshot with no GPU or engine.
import type { Snapshot } from "./types";

const t0 = Date.now();

function wave(period: number, phase = 0): number {
  return (Math.sin(((Date.now() - t0) / period) * Math.PI * 2 + phase) + 1) / 2;
}

export function demoSnapshot(): Snapshot {
  const load = Math.round(wave(9000) * 70 + 10);
  const gpuUtil = Math.round(wave(6000, 1) * 85 + 5);
  const vramUsed = Math.round(6000 + wave(12000, 2) * 4000);
  return {
    ts: Date.now(),
    host: "demo",
    demo: true,
    cpu: {
      model: "AMD Ryzen 9 7950X (demo)",
      cores: 16,
      threads: 32,
      loadPct: load,
      perCore: Array.from({ length: 32 }, (_, i) => ({ idx: i, pct: Math.round(wave(3000 + i * 137, i) * 100) })),
      clockMHz: 4200 + Math.round(wave(5000) * 1200),
      tempC: Math.round((45 + wave(8000) * 30) * 10) / 10,
      powerW: Math.round((25 + load * 1.4) * 10) / 10,
    },
    mem: {
      totalKb: 67108864,
      freeKb: 8388608,
      availableKb: 25165824,
      cachedKb: 12582912,
      buffersKb: 2097152,
      swapTotalKb: 0,
      swapFreeKb: 0,
      dimms: [
        { slot: "DIMM_A1", sizeMb: 32768, speedMts: 5600, type: "DDR5", populated: true, usedMb: 11264 },
        { slot: "DIMM_A2", sizeMb: 32768, speedMts: 5600, type: "DDR5", populated: true, usedMb: 7168 },
        { slot: "DIMM_B1", sizeMb: 0, speedMts: null, type: null, populated: false },
        { slot: "DIMM_B2", sizeMb: 0, speedMts: null, type: null, populated: false },
      ],
      dimmSource: "dmidecode",
    },
    gpus: [
      {
        index: 0,
        vendor: "nvidia",
        name: "NVIDIA GeForce RTX 4090 (demo)",
        vramTotalMb: 24576,
        vramUsedMb: vramUsed,
        utilPct: gpuUtil,
        tempC: Math.round(52 + wave(7000) * 18),
        powerDrawW: Math.round(120 + wave(4000) * 380),
        powerLimitW: 450,
        pcieGen: 4,
        pcieWidth: 16,
        displayActive: false,
        role: "inference",
      },
      {
        index: 1,
        vendor: "nvidia",
        name: "NVIDIA GeForce RTX 3060 (demo)",
        vramTotalMb: 12288,
        vramUsedMb: Math.round(vramUsed * 0.4),
        utilPct: Math.round(gpuUtil * 0.6),
        tempC: Math.round(46 + wave(9000, 2) * 14),
        powerDrawW: Math.round(60 + wave(5000, 1) * 90),
        powerLimitW: 170,
        pcieGen: 4,
        pcieWidth: 16,
        displayActive: false,
        role: "inference",
      },
      {
        index: 2,
        vendor: "nvidia",
        name: "NVIDIA T400 (demo)",
        vramTotalMb: 2048,
        vramUsedMb: 320,
        utilPct: Math.round(wave(11000, 3) * 8),
        tempC: 38,
        powerDrawW: 12,
        powerLimitW: 30,
        pcieGen: 3,
        pcieWidth: 4,
        displayActive: true,
        role: "display",
      },
    ],
    disks: [
      {
        name: "nvme0n1",
        model: "Samsung SSD 990 PRO 2TB (demo)",
        transport: "nvme",
        sizeBytes: 2000398934016,
        mountpoint: "/",
        usedBytes: 800000000000,
        readMBs: Math.round(wave(3000) * 3400) / 10,
        writeMBs: Math.round(wave(5000, 1) * 1200) / 10,
        tempC: 41,
        holdsModel: true,
      },
      {
        name: "sda",
        model: "Seagate Archive 8TB (demo)",
        transport: "sata",
        sizeBytes: 8001563222016,
        mountpoint: "/mnt/archive",
        usedBytes: 6100000000000,
        readMBs: 0,
        writeMBs: 0,
        tempC: null,
        holdsModel: false,
      },
    ],
    router: { mode: "router", url: "demo://llama-router", error: null, ts: Date.now() },
    engines: [
      {
        kind: "llamacpp",
        url: "demo://llamacpp",
        online: true,
        models: [
          {
            name: "llama-3.1-70B-instruct-Q4_K_M.gguf",
            sizeBytes: 42500000000,
            vramBytes: vramUsed * 1024 * 1024,
            quant: "Q4_K_M",
            params: "70.6B",
            ctxLen: 8192,
            layersGpu: 62,
            layersCpu: 18,
            kvCacheBytes: 2147483648,
          },
        ],
        tokensSec: Math.round(wave(2500, 0.5) * 40 + 5),
        phase: wave(15000) > 0.3 ? "decode" : "prefill",
        error: null,
      },
      {
        // llama-router status card (demo values only — public-facing)
        kind: "llama-router",
        url: "demo://llama-router",
        online: true,
        models: [],
        tokensSec: null,
        phase: wave(15000) > 0.3 ? "decode" : "prefill",
        error: null,
        router: {
          url: "demo://llama-router",
          totalModels: 3,
          loadedModels: ["demo-70b-instruct"],
          vramUsedBytes: vramUsed * 1024 * 1024,
          models: [
            { id: "demo-70b-instruct", state: "loaded", vramMb: vramUsed, lastRequestTs: Math.round(Date.now() / 1000 - wave(4000) * 600), pid: 42001, port: 18080, modelFile: null },
            { id: "demo-27b-uncensored", state: "idle", vramMb: 0, lastRequestTs: Math.round(Date.now() / 1000 - wave(7000, 1) * 3600), pid: null, port: null, modelFile: null },
            { id: "demo-3b-instruct", state: "stopped", vramMb: 0, lastRequestTs: null, pid: null, port: null, modelFile: null },
          ],
        },
      },
    ],
    network: [
      {
        name: "wlp5s0",
        type: "wifi",
        state: "up",
        carrier: true,
        mac: "3c:2d:b0:1f:2a:44",
        speedMbps: null,
        rxBytes: 812345678901,
        txBytes: 203456789012,
        rxMBs: Math.round((wave(7000, 1) * 40 + 1) * 10) / 10,
        txMBs: Math.round((wave(5000, 2) * 9 + 0.4) * 10) / 10,
      },
      {
        name: "enp9s0",
        type: "eth",
        state: "down",
        carrier: false,
        mac: "9c:3a:af:88:01:2e",
        speedMbps: 1000,
        rxBytes: 4512889001,
        txBytes: 1204338771,
        rxMBs: null,
        txMBs: null,
      },
    ],
  };
}