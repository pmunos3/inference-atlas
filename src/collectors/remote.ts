// Remote host collector: gpuwatch-style SSH probing for GPUs on other machines.
// Each configured host gets an nvidia-smi query over ssh (BatchMode, short
// connect timeout); results cache briefly so fast polling doesn't hammer the
// fleet. Degrades gracefully: an unreachable host yields a status entry, not
// a failed snapshot.
import { execFile } from "node:child_process";
import type { GpuInfo, RemoteHostStatus } from "../types";
import { NVMI_QUERY, parseNvidiaSmi } from "./gpu";

const TTL_MS = 15_000;
const SSH_TIMEOUT_MS = 12_000;
const NO_SMI_MARKER = "ATLAS_NO_NVIDIA_SMI";

interface RemoteResult {
  gpus: GpuInfo[];
  statuses: RemoteHostStatus[];
}

let cache: { at: number; result: RemoteResult } | null = null;
let inflight: Promise<RemoteResult> | null = null;

interface ProbeResult {
  gpus: GpuInfo[];
  reachable: boolean;
  error: string | null;
}

function sshProbe(host: string, extraDisplayNames: string[]): Promise<ProbeResult> {
  return new Promise((resolve) => {
    const remoteCmd =
      `nvidia-smi --query-gpu=${NVMI_QUERY} --format=csv,noheader,nounits 2>/dev/null ` +
      `|| echo ${NO_SMI_MARKER}`;
    const args = ["-o", "BatchMode=yes", "-o", "ConnectTimeout=5", host, remoteCmd];
    execFile(
      "ssh",
      args,
      { timeout: SSH_TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024 },
      (err, stdout) => {
        if (err) {
          resolve({ gpus: [], reachable: false, error: String(err.message ?? err).split("\n")[0].slice(0, 140) });
          return;
        }
        const trimmed = String(stdout).trim();
        if (trimmed.length === 0) {
          resolve({ gpus: [], reachable: true, error: "empty response" });
          return;
        }
        if (trimmed.split("\n").every((l) => l.trim() === NO_SMI_MARKER)) {
          resolve({ gpus: [], reachable: true, error: "no nvidia-smi on host" });
          return;
        }
        resolve({ gpus: parseNvidiaSmi(trimmed, extraDisplayNames, host), reachable: true, error: null });
      },
    );
  });
}

async function probeAll(hosts: string[], extraDisplayNames: string[]): Promise<RemoteResult> {
  const results = await Promise.all(hosts.map((h) => sshProbe(h, extraDisplayNames)));
  const gpus: GpuInfo[] = [];
  const statuses: RemoteHostStatus[] = [];
  results.forEach((r, i) => {
    gpus.push(...r.gpus);
    statuses.push({ host: hosts[i], ok: r.reachable, error: r.error, gpuCount: r.gpus.length });
  });
  return { gpus, statuses };
}

/** Probe configured remote hosts; cached for TTL_MS. Empty hosts => empty result. */
export function collectRemote(hosts: string[], extraDisplayNames: string[] = []): Promise<RemoteResult> {
  if (hosts.length === 0) return Promise.resolve({ gpus: [], statuses: [] });
  if (cache && Date.now() - cache.at < TTL_MS) return Promise.resolve(cache.result);
  if (inflight) return inflight;
  inflight = probeAll(hosts, extraDisplayNames)
    .then((result) => {
      cache = { at: Date.now(), result };
      inflight = null;
      return result;
    })
    .catch(() => {
      inflight = null;
      // never fail the whole snapshot because a remote host misbehaved
      return { gpus: [], statuses: hosts.map((h) => ({ host: h, ok: false, error: "probe failed", gpuCount: 0 })) };
    });
  return inflight;
}

// test hook
export function resetRemoteCache(): void {
  cache = null;
  inflight = null;
}
