// Entry point: parse args, start server, optionally open browser.
import { parseArgs } from "node:util";
import { loadConfig } from "./config";
import { startServer } from "./server";

const { values } = parseArgs({
  options: {
    port: { type: "string" },
    demo: { type: "boolean", default: false },
    "no-open": { type: "boolean", default: false },
    help: { type: "boolean", short: "h", default: false },
  },
  allowPositionals: false,
});

if (values.help) {
  console.log(`inference-atlas — live hardware + inference visualization for Omarchy

usage: inference-atlas [--port N] [--demo] [--no-open]

config: ~/.config/inference-atlas/config.toml
`);
  process.exit(0);
}

const cfg = loadConfig();
if (values.port) cfg.port = Number(values.port);
if (values.demo) cfg.demo = true;

const handles = startServer(cfg);
console.log(`inference-atlas serving on ${handles.url} (poll ${cfg.pollHz}Hz${cfg.demo ? ", DEMO" : ""})`);

if (cfg.open && !values["no-open"]) {
  const { spawn } = await import("node:child_process");
  const child = spawn("xdg-open", [handles.url], { stdio: "ignore", detached: true });
  child.on("error", () => {
    // no xdg-open (headless/SSH): stay quiet, server keeps running
  });
  child.unref();
}

const shutdown = () => {
  handles.stop();
  process.exit(0);
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);