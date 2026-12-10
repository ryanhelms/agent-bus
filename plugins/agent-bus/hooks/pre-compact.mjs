#!/usr/bin/env node
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { detectState } from "../scripts/detect-state.mjs";

const execFileAsync = promisify(execFile);
const PROBE_TIMEOUT_MS = 2000;
const antigravityMode = process.argv.includes("--antigravity");

function finish(message = "") {
  if (antigravityMode) {
    const payload = message
      ? { decision: "continue", systemMessage: message }
      : { decision: "continue" };
    process.stdout.write(`${JSON.stringify(payload)}\n`);
  } else if (message) {
    process.stdout.write(`${message}\n`);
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

async function main() {
  const detected = detectState();
  if (!detected.binary?.ok || !detected.binary.binPath) {
    finish();
    return;
  }

  const binPath = detected.binary.binPath;
  const [inboxRows, recordRows] = await Promise.all([
    runReadOnlyProbe(binPath, ["inbox", "--needs", "answer", "--metadata-only", "--peek", "--json"]),
    runReadOnlyProbe(binPath, ["records", "list", "--json"]),
  ]);

  let openQuestions = 0;
  if (Array.isArray(inboxRows)) {
    for (const row of inboxRows) {
      if (!row || typeof row !== "object" || row.handled === true) continue;
      if (row.needs === undefined || String(row.needs).toLowerCase() === "answer") {
        openQuestions += 1;
      }
    }
  }

  let claimedRecords = 0;
  if (Array.isArray(recordRows)) {
    for (const row of recordRows) {
      if (!row || typeof row !== "object") continue;
      const st = String(row.state || row.status || "").toLowerCase();
      if (st === "claimed") {
        claimedRecords += 1;
      }
    }
  }

  const parts = [];
  if (openQuestions > 0) {
    parts.push(`${openQuestions} open question(s) (needs=answer)`);
  }
  if (claimedRecords > 0) {
    parts.push(`${claimedRecords} claimed record lease(s)`);
  }

  if (parts.length > 0) {
    finish(
      `[agent-bus] Pre-compact reminder: ${parts.join(" and ")} active — preserve message IDs/leases or resolve via inbox/reply and records before compacting.`,
    );
  } else {
    finish();
  }
}

try {
  await main();
} catch {
  finish();
}
process.exit(0);
