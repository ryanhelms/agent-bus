#!/usr/bin/env node
import { ensureReady } from "../scripts/bootstrap.mjs";

const emitted = [];
let res;
try {
  res = await ensureReady({
    log: (line) => {
      if (line.includes("agent-bus is ready and connected")) return;
      emitted.push(line);
      process.stdout.write(`${line}\n`);
    },
  });
} catch (err) {
  const msg = err?.message || String(err);
  process.stdout.write(
    `[agent-bus] First-run setup could not complete automatically (${msg}). Run /bus-setup or call the setup_install MCP tool to retry.\n`,
  );
  process.exit(0);
}

if (!res.ok) {
  const stateLabel = res.state || "unconfigured";
  process.stdout.write(
    `[agent-bus] Setup paused (state=${stateLabel}: ${res.reason}). Run /bus-setup or call the setup_install MCP tool when ready.\n`,
  );
  process.exit(0);
}

if (res.performedSetup && !res.onPath && res.installDir) {
  process.stdout.write(
    `[agent-bus] Tip: add ${res.installDir} to your PATH to invoke the agent-bus CLI directly (MCP works automatically).\n`,
  );
}

const finalLine = `[agent-bus] ${res.readyMessage} — MCP tools and resources (agent-bus://protocol/active, agent-bus://inbox/unread) active.`;
if (!emitted.includes(finalLine)) {
  process.stdout.write(`${finalLine}\n`);
}
