#!/usr/bin/env node
import { ensureReady } from "../scripts/bootstrap.mjs";

const antigravityMode = process.argv.includes("--antigravity");
const lines = [];

function record(line) {
  lines.push(line);
  if (!antigravityMode) {
    process.stdout.write(`${line}\n`);
  }
}

function finish() {
  if (antigravityMode) {
    process.stdout.write(
      `${JSON.stringify({ decision: "continue", systemMessage: lines.join("\n") })}\n`,
    );
  }
}

let res;
try {
  res = await ensureReady({
    log: (line) => {
      if (line.includes("agent-bus is ready and connected")) return;
      record(line);
    },
  });
} catch (err) {
  const msg = err?.message || String(err);
  record(
    `[agent-bus] First-run setup could not complete automatically (${msg}). Run /bus-setup or call the setup_install MCP tool to retry.`,
  );
  finish();
  process.exit(0);
}

if (!res.ok) {
  const stateLabel = res.state || "unconfigured";
  record(
    `[agent-bus] Setup paused (state=${stateLabel}: ${res.reason}). Run /bus-setup or call the setup_install MCP tool when ready.`,
  );
  finish();
  process.exit(0);
}

if (res.performedSetup && !res.onPath && res.installDir) {
  record(
    `[agent-bus] Tip: add ${res.installDir} to your PATH to invoke the agent-bus CLI directly (MCP works automatically).`,
  );
}

const finalLine = `[agent-bus] ${res.readyMessage} — MCP tools and resources (agent-bus://protocol/active, agent-bus://inbox/unread) active.`;
record(finalLine);
finish();
