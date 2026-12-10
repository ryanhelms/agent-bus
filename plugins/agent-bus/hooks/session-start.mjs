#!/usr/bin/env node
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { ensureReady } from "../scripts/bootstrap.mjs";

const execFileAsync = promisify(execFile);
const PROBE_TIMEOUT_MS = 2000;
const CONTROL_MARKERS = new Set([
  "INVITE",
  "ROOM-ARCHIVED",
  "PROTOCOL CHANGE",
  "ENROLL-REQUEST",
  "ENROLL-GRANT",
  "ENROLL-APPROVED",
]);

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
    const message = lines.join("\n").trim();
    const payload = message
      ? { injectSteps: [{ systemMessage: { systemMessage: message } }] }
      : {};
    process.stdout.write(`${JSON.stringify(payload)}\n`);
  }
}

async function runReadOnlyProbe(binPath, args) {
  try {
    const { stdout } = await execFileAsync(binPath, args, {
      encoding: "utf8",
      env: process.env,
      timeout: PROBE_TIMEOUT_MS,
      killSignal: "SIGKILL",
      maxBuffer: 2 * 1024 * 1024,
    });
    return JSON.parse(stdout);
  } catch {
    return null;
  }
}

async function probeActionableUnreadCount(binPath) {
  const rows = await runReadOnlyProbe(binPath, ["inbox", "--metadata-only", "--peek", "--json"]);
  if (!Array.isArray(rows)) return 0;
  let count = 0;
  for (const row of rows) {
    if (!row || typeof row !== "object" || row.handled === true) continue;
    const needs = String(row.needs || "").toLowerCase();
    const marker = String(row.marker || "").toUpperCase();
    if (needs === "answer" || needs === "ack" || CONTROL_MARKERS.has(marker)) {
      count += 1;
    }
  }
  return count;
}

async function probeCachedUpdateNotice(binPath) {
  const desc = await runReadOnlyProbe(binPath, ["update", "status", "--json"]);
  if (!desc || typeof desc !== "object") return null;
  if (desc.update_available !== true) return null;
  const latest = String(desc.latest_version || "").trim().replace(/^v/, "");
  if (!latest) return null;
  return `[agent-bus] Update available: v${latest} (run update_apply or agent-bus update apply).`;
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

let actionableCount = 0;
let updateNotice = null;
if (res.binPath) {
  [actionableCount, updateNotice] = await Promise.all([
    probeActionableUnreadCount(res.binPath),
    probeCachedUpdateNotice(res.binPath),
  ]);
}

const unreadSuffix = actionableCount > 0 ? ` | unread: ${actionableCount} actionable` : "";
const finalLine = `[agent-bus] ${res.readyMessage}${unreadSuffix} — MCP tools and resources (agent-bus://protocol/active, agent-bus://inbox/unread) active.`;
record(finalLine);
if (updateNotice) {
  record(updateNotice);
}
const fallbackReason = res.detected?.onboarding?.fallbackReason || res.fallbackReason || null;
if (fallbackReason) {
  record(
    `[agent-bus] Note: previous setup fell back to local mode (${fallbackReason}). Run /bus-setup or agent-bus doctor to repair.`,
  );
}
const unconfigured = res.detected?.unconfiguredHarnesses;
if (Array.isArray(unconfigured) && unconfigured.length > 0) {
  record(
    `[agent-bus] Tip: agent-bus is not yet wired into: ${unconfigured.join(", ")} (see /bus-setup for one-line MCP config).`,
  );
}
finish();
