#!/usr/bin/env node
import { spawn } from "node:child_process";
import { resolveTrustedBinary } from "./locate-binary.mjs";

const res = resolveTrustedBinary();
if (!res.ok) {
  process.stderr.write(`agent-bus mcp launcher error: ${res.reason}\n`);
  process.exit(1);
}

const extraArgs = process.argv.slice(2);
const child = spawn(res.binPath, ["mcp", ...extraArgs], {
  stdio: "inherit",
  env: process.env,
});

for (const sig of ["SIGINT", "SIGTERM"]) {
  process.on(sig, () => {
    if (!child.killed) {
      child.kill(sig);
    }
  });
}

child.on("error", (err) => {
  process.stderr.write(`failed to spawn ${res.binPath} mcp: ${err?.message || err}\n`);
  process.exit(1);
});

child.on("exit", (code, signal) => {
  if (signal) {
    process.kill(process.pid, signal);
    return;
  }
  process.exit(code ?? 0);
});
