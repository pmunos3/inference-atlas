// Network collector tests (v0.6.4 task 5): fake sysfs tree, injectable clock.
import { test, expect } from "bun:test";
import { mkdirSync, writeFileSync, symlinkSync, rmSync } from "node:fs";
import path from "node:path";
import { collectNetwork, physicalIfaces } from "../src/collectors/network";

const ROOT = `/tmp/atlas-net-test-${process.pid}`;

function mkIface(name: string, opts: { wifi?: boolean; device?: boolean } = {}): string {
  const base = path.join(ROOT, name);
  mkdirSync(path.join(base, "statistics"), { recursive: true });
  if (opts.wifi) mkdirSync(path.join(base, "wireless"), { recursive: true });
  if (opts.device) {
    const target = path.join(ROOT, "_dev", name);
    mkdirSync(target, { recursive: true });
    symlinkSync(target, path.join(base, "device"));
  }
  return base;
}

function setStats(base: string, rx: number, tx: number): void {
  writeFileSync(path.join(base, "statistics/rx_bytes"), String(rx));
  writeFileSync(path.join(base, "statistics/tx_bytes"), String(tx));
}

function setFile(base: string, name: string, v: string): void {
  writeFileSync(path.join(base, name), v);
}

test("physicalIfaces selects wifi + device-backed NICs and skips virtuals", () => {
  rmSync(ROOT, { recursive: true, force: true });
  mkIface("wlp5s0", { wifi: true });
  mkIface("enp9s0", { device: true });
  // virtuals without wireless/ or device/ must be skipped
  for (const v of ["lo", "docker0", "tailscale0", "veth9abc", "br-0"]) {
    mkdirSync(path.join(ROOT, v, "statistics"), { recursive: true });
  }
  expect(physicalIfaces(ROOT)).toEqual(["enp9s0", "wlp5s0"]);
  rmSync(ROOT, { recursive: true, force: true });
});

test("collectNetwork: first sample has no rates; deltas compute; resets null out", () => {
  rmSync(ROOT, { recursive: true, force: true });
  const w = mkIface("wlp5s0", { wifi: true });
  setStats(w, 1000, 2000);
  setFile(w, "operstate", "up");
  setFile(w, "carrier", "1");
  setFile(w, "address", "aa:bb:cc:dd:ee:ff");

  const e = mkIface("enp9s0", { device: true });
  setStats(e, 500, 600);
  setFile(e, "operstate", "down");
  setFile(e, "carrier", "0");
  setFile(e, "speed", "-1"); // down/unknown link speed
  setFile(e, "address", "11:22:33:44:55:66");

  const first = collectNetwork(ROOT, 1000);
  expect(first.map((n) => n.name)).toEqual(["enp9s0", "wlp5s0"]);
  const w0 = first.find((n) => n.name === "wlp5s0")!;
  expect(w0.type).toBe("wifi");
  expect(w0.state).toBe("up");
  expect(w0.carrier).toBe(true);
  expect(w0.mac).toBe("aa:bb:cc:dd:ee:ff");
  expect(w0.speedMbps).toBeNull(); // no sysfs speed for wifi
  expect(w0.rxMBs).toBeNull(); // first sample: no baseline yet
  expect(w0.txMBs).toBeNull();
  const e0 = first.find((n) => n.name === "enp9s0")!;
  expect(e0.type).toBe("eth");
  expect(e0.state).toBe("down");
  expect(e0.carrier).toBe(false);
  expect(e0.speedMbps).toBeNull(); // -1 → null

  // +5 MB rx / +1 MB tx over exactly 1 s → 5.0 / 1.0 MB/s
  setStats(w, 1000 + 5e6, 2000 + 1e6);
  const second = collectNetwork(ROOT, 2000);
  const w1 = second.find((n) => n.name === "wlp5s0")!;
  expect(w1.rxMBs).toBeCloseTo(5, 1);
  expect(w1.txMBs).toBeCloseTo(1, 1);
  expect(w1.rxBytes).toBe(1000 + 5e6);

  // counter reset (interface re-created) → rates null again, baseline re-seeds
  setStats(w, 10, 20);
  const third = collectNetwork(ROOT, 3000);
  expect(third.find((n) => n.name === "wlp5s0")!.rxMBs).toBeNull();

  // interface disappears → pruned from baseline map, gone from output
  rmSync(w, { recursive: true, force: true });
  const fourth = collectNetwork(ROOT, 4000);
  expect(fourth.map((n) => n.name)).toEqual(["enp9s0"]);

  rmSync(ROOT, { recursive: true, force: true });
});

test("collectNetwork tolerates a missing sysfs root", () => {
  expect(collectNetwork("/tmp/atlas-net-test-nonexistent", 1)).toEqual([]);
});

test("real sysfs tree: byte counters parse (guards the tx_bytes file name)", () => {
  // The fake-tree tests above can't catch a wrong sysfs FILE NAME because the
  // fixture writes whatever the code reads. This hits the live /sys/class/net
  // and asserts every collected iface has non-null counters. Trivially passes
  // on hosts with no physical NICs.
  const real = collectNetwork();
  for (const n of real) {
    expect(n.rxBytes, `${n.name} rx_bytes`).not.toBeNull();
    expect(n.txBytes, `${n.name} tx_bytes`).not.toBeNull();
  }
});