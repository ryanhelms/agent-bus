#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { resolveTrustedBinary } from "../scripts/locate-binary.mjs";

const found = resolveTrustedBinary();
if (!found.ok) {
  process.stdout.write(
    `[agent-bus] binary not ready (${found.reason}). Install the Go agent-bus binary into ~/.local/bin or /usr/local/bin.\n`,
  );
  process.exit(0);
}

let statusSummary = "";
try {
  const raw = execFileSync(found.binPath, ["status", "--json"], {
    encoding: "utf8",
    timeout: 4000,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const st = JSON.parse(raw);
  const routes = Array.isArray(st?.routes) ? st.routes.join(",") : "";
  const idPart = st?.mailbox || st?.agent || "unregistered";
  statusSummary = ` identity=${idPart}${routes ? ` routes=${routes}` : ""}`;
} catch {
  statusSummary = "";
}

process.stdout.write(
  `[agent-bus v${found.version} wire=${found.wireVersion}]${statusSummary} — MCP tools and resources (agent-bus://protocol/active, agent-bus://inbox/unread) ready.\n`,
);
