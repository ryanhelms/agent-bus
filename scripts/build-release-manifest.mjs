#!/usr/bin/env node
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

function parseArgs(argv) {
  const opts = {
    version: "",
    channel: process.env.AGENT_BUS_CHANNEL || "stable",
    wireVersion: process.env.AGENT_BUS_WIRE_VERSION || "1.4.0",
    minPluginVersion: process.env.AGENT_BUS_MIN_PLUGIN_VERSION || "2.0.0",
    out: "dist/release-manifest.json",
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--version" && argv[i + 1]) {
      opts.version = argv[++i];
    } else if (a === "--channel" && argv[i + 1]) {
      opts.channel = argv[++i];
    } else if (a === "--wire-version" && argv[i + 1]) {
      opts.wireVersion = argv[++i];
    } else if (a === "--min-plugin-version" && argv[i + 1]) {
      opts.minPluginVersion = argv[++i];
    } else if (a === "--out" && argv[i + 1]) {
      opts.out = argv[++i];
    }
  }
  return opts;
}

const opts = parseArgs(process.argv.slice(2));
let ver = opts.version.replace(/^v/, "").trim();
if (!ver) {
  const vSrc = readFileSync(resolve("internal/version/version.go"), "utf8");
  const m = vSrc.match(/Version\s*=\s*"([^"]+)"/);
  ver = m ? m[1] : "2.0.0";
}

const manifest = {
  version: ver,
  channel: opts.channel,
  wire_version: opts.wireVersion,
  min_plugin_version: opts.minPluginVersion,
  tag: `v${ver}`,
  published_at: new Date().toISOString(),
};

const outPath = resolve(opts.out);
mkdirSync(dirname(outPath), { recursive: true });
writeFileSync(outPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
process.stdout.write(`${outPath}\n`);
