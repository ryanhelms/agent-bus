#!/usr/bin/env node
import { readFileSync, writeFileSync } from "node:fs";
import { sign } from "node:crypto";

function parseArgs(argv) {
  const opts = { inPath: "", outPath: "", keyPath: "" };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--in" && argv[i + 1]) {
      opts.inPath = argv[++i];
    } else if (a === "--out" && argv[i + 1]) {
      opts.outPath = argv[++i];
    } else if (a === "--key" && argv[i + 1]) {
      opts.keyPath = argv[++i];
    }
  }
  return opts;
}

const opts = parseArgs(process.argv.slice(2));
if (!opts.inPath || !opts.outPath) {
  process.stderr.write("usage: sign-checksums.mjs --in <file> --out <sigfile> [--key <pem>]\n");
  process.exit(2);
}

const pemRaw = opts.keyPath
  ? readFileSync(opts.keyPath, "utf8")
  : (process.env.AGENT_BUS_RELEASE_SIGNING_KEY || "");

if (!pemRaw.trim()) {
  process.stderr.write("missing Ed25519 private signing key (pass --key or set AGENT_BUS_RELEASE_SIGNING_KEY)\n");
  process.exit(1);
}

const payload = readFileSync(opts.inPath);
const sig = sign(null, payload, pemRaw);
writeFileSync(opts.outPath, `${sig.toString("base64")}\n`, "utf8");
