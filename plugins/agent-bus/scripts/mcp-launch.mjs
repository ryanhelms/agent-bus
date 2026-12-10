#!/usr/bin/env node
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { detectState } from "./detect-state.mjs";
import { ensureReady } from "./bootstrap.mjs";

const extraArgs = process.argv.slice(2);
const SUPPORTED_PROTOCOL_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];

function execLiveMCP(binPath, args) {
  const child = spawn(binPath, ["mcp", ...args], {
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
    process.stderr.write(`[agent-bus] failed to spawn ${binPath} mcp: ${err?.message || err}\n`);
    process.exit(1);
  });

  child.on("exit", (code, signal) => {
    if (signal) {
      process.kill(process.pid, signal);
      return;
    }
    process.exit(code ?? 0);
  });
}

function sendJSON(obj) {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}

function serveBootstrapMCP(initialError) {
  let savedInitParams = {
    protocolVersion: SUPPORTED_PROTOCOL_VERSIONS[0],
    capabilities: {},
    clientInfo: { name: "agent-bus-bootstrap-proxy", version: "2.1.0" },
  };
  let lastError = initialError || null;
  let proxyChild = null;
  let proxyReady = false;
  let pendingQueue = [];
  const internalInitID = "__agent_bus_bootstrap_init__";

  const bootstrapTools = [
    {
      name: "setup_status",
      description:
        "Inspect local Agent Bus installation, config, and service readiness without modifying anything.",
      inputSchema: {
        type: "object",
        properties: {
          profile: { type: "string", description: "Optional trusted profile name to inspect." },
        },
      },
    },
    {
      name: "setup_install",
      description:
        "Download and verify the signed Go agent-bus binary (Ed25519 + SHA-256), run idempotent setup, verify connectivity, and activate live MCP tools without restarting.",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        properties: {
          mode: {
            type: "string",
            enum: ["auto", "service", "local", "external"],
            description: "Setup mode (default: auto -> embedded NATS service with local fallback).",
          },
          external_nats: {
            type: "string",
            description: "External NATS server URL when mode is external (never embed credentials in URL).",
          },
          profile: {
            type: "string",
            description: "Optional named trusted profile.",
          },
          ca_file: {
            type: "string",
            description: "Optional PEM CA certificate file path for external TLS NATS brokers.",
          },
          token_env: {
            type: "string",
            pattern: "^[A-Za-z_][A-Za-z0-9_]*$",
            description: "Environment variable name holding a NATS auth token (never a literal secret).",
          },
          user_env: {
            type: "string",
            pattern: "^[A-Za-z_][A-Za-z0-9_]*$",
            description: "Environment variable name holding a NATS username (never a literal secret).",
          },
          password_env: {
            type: "string",
            pattern: "^[A-Za-z_][A-Za-z0-9_]*$",
            description: "Environment variable name holding a NATS password (never a literal secret).",
          },
          creds_file: {
            type: "string",
            description: "Optional path to a NATS .creds file (JWT + NKey).",
          },
        },
      },
    },
  ];

  function upgradeToLiveChild(binPath) {
    return new Promise((resolveUpgrade, rejectUpgrade) => {
      const child = spawn(binPath, ["mcp", ...extraArgs], {
        stdio: ["pipe", "pipe", "inherit"],
        env: process.env,
      });

      let settled = false;
      const childRL = createInterface({ input: child.stdout, crlfDelay: Infinity });
      childRL.on("line", (line) => {
        if (!line.trim()) return;
        if (!proxyReady) {
          try {
            const msg = JSON.parse(line);
            if (msg && msg.id === internalInitID) {
              proxyReady = true;
              child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
              for (const queued of pendingQueue) {
                child.stdin.write(`${queued}\n`);
              }
              pendingQueue = [];
              if (!settled) {
                settled = true;
                resolveUpgrade(child);
              }
              return;
            }
          } catch {
            // Fall through if unexpected output appears.
          }
        }
        process.stdout.write(`${line}\n`);
      });

      child.on("error", (err) => {
        if (!settled) {
          settled = true;
          rejectUpgrade(err);
        }
      });

      child.on("exit", (code, signal) => {
        if (!settled) {
          settled = true;
          rejectUpgrade(new Error(`live agent-bus mcp exited prematurely (code=${code}, signal=${signal})`));
          return;
        }
        if (signal) process.kill(process.pid, signal);
        else process.exit(code ?? 0);
      });

      proxyChild = child;
      child.stdin.write(
        `${JSON.stringify({
          jsonrpc: "2.0",
          id: internalInitID,
          method: "initialize",
          params: savedInitParams,
        })}\n`,
      );
    });
  }

  for (const sig of ["SIGINT", "SIGTERM"]) {
    process.on(sig, () => {
      if (proxyChild && !proxyChild.killed) proxyChild.kill(sig);
      process.exit(0);
    });
  }

  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on("line", async (line) => {
    if (!line.trim()) return;
    if (proxyChild) {
      if (proxyReady) {
        proxyChild.stdin.write(`${line}\n`);
      } else {
        pendingQueue.push(line);
      }
      return;
    }

    let req;
    try {
      req = JSON.parse(line);
    } catch {
      sendJSON({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Invalid JSON" } });
      return;
    }
    if (!req || req.jsonrpc !== "2.0") {
      if (req?.id !== undefined) {
        sendJSON({ jsonrpc: "2.0", id: req.id, error: { code: -32600, message: "Invalid JSON-RPC request" } });
      }
      return;
    }
    if (req.id === undefined || req.id === null) {
      return;
    }

    const ok = (result) => sendJSON({ jsonrpc: "2.0", id: req.id, result });
    const fail = (code, message) => sendJSON({ jsonrpc: "2.0", id: req.id, error: { code, message } });

    switch (req.method) {
      case "initialize": {
        const params = req.params && typeof req.params === "object" ? req.params : {};
        const pv = SUPPORTED_PROTOCOL_VERSIONS.includes(params.protocolVersion)
          ? params.protocolVersion
          : SUPPORTED_PROTOCOL_VERSIONS[0];
        savedInitParams = { ...params, protocolVersion: pv };
        ok({
          protocolVersion: pv,
          capabilities: {
            tools: { listChanged: true },
            resources: { subscribe: true, listChanged: true },
            logging: {},
          },
          serverInfo: { name: "agent-bus-bootstrap", version: "2.1.0" },
        });
        break;
      }
      case "ping":
        ok({});
        break;
      case "tools/list":
        ok({ tools: bootstrapTools });
        break;
      case "resources/list":
        ok({ resources: [] });
        break;
      case "tools/call": {
        const name = req.params?.name;
        const args = req.params?.arguments && typeof req.params.arguments === "object" ? req.params.arguments : {};
        if (name === "setup_status") {
          const detected = detectState({ profile: args.profile || process.env.AGENT_BUS_PROFILE || "" });
          const payload = { ...detected, last_error: lastError, bootstrap_mode: true };
          ok({
            content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
            structuredContent: payload,
            isError: false,
          });
          break;
        }
        if (name === "setup_install") {
          const logs = [];
          try {
            if ("token" in args || "password" in args || "secret" in args) {
              throw new Error(
                "literal credentials are not accepted; pass token_env, user_env/password_env, or creds_file instead",
              );
            }
            const res = await ensureReady({
              mode: args.mode || "",
              externalNats: args.external_nats || "",
              profile: args.profile || process.env.AGENT_BUS_PROFILE || "",
              caFile: args.ca_file || "",
              tokenEnv: args.token_env || "",
              userEnv: args.user_env || "",
              passwordEnv: args.password_env || "",
              credsFile: args.creds_file || "",
              force: true,
              log: (ln) => {
                logs.push(ln);
                process.stderr.write(`${ln}\n`);
              },
            });
            if (!res.ok) {
              lastError = res.reason || "setup did not complete";
              ok({
                content: [{ type: "text", text: JSON.stringify({ ...res, logs }, null, 2) }],
                structuredContent: { ...res, logs },
                isError: true,
              });
              break;
            }
            lastError = null;
            await upgradeToLiveChild(res.binPath);
            sendJSON({ jsonrpc: "2.0", method: "notifications/tools/list_changed" });
            sendJSON({ jsonrpc: "2.0", method: "notifications/resources/list_changed" });
            const payload = {
              ok: true,
              ready: true,
              connected: true,
              message: res.readyMessage,
              bin_path: res.binPath,
              version: res.version,
              wire_version: res.wireVersion,
              mode: res.mode,
              on_path: res.onPath,
              install_dir: res.installDir,
              logs,
            };
            ok({
              content: [{ type: "text", text: `${res.readyMessage}\n\n${JSON.stringify(payload, null, 2)}` }],
              structuredContent: payload,
              isError: false,
            });
          } catch (err) {
            const msg = err?.message || String(err);
            lastError = msg;
            const payload = { ok: false, error: msg, logs };
            ok({
              content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
              structuredContent: payload,
              isError: true,
            });
          }
          break;
        }
        fail(-32601, `Unknown bootstrap tool: ${name}`);
        break;
      }
      default:
        fail(-32601, `Method not available in bootstrap mode: ${req.method}`);
        break;
    }
  });

  rl.on("close", () => {
    if (proxyChild && !proxyChild.killed) {
      proxyChild.stdin.end();
    }
  });
}

// Primary startup path: automatically run verified first-run setup if needed, then exec live Go MCP server.
// Skip network status probes when already ready so MCP initialize + tools/list respond immediately without
// blocking harness startup on remote WAN NATS RTTs.
let bootstrapErr = null;
let readyRes = null;
try {
  readyRes = await ensureReady({
    skipStatusQuery: true,
    log: (line) => process.stderr.write(`${line}\n`),
  });
} catch (err) {
  bootstrapErr = err?.message || String(err);
  process.stderr.write(`[agent-bus] automatic first-run setup failed: ${bootstrapErr}\n`);
}

if (readyRes && readyRes.ok && readyRes.binPath) {
  if (readyRes.alreadyReady && readyRes.readyMessage) {
    process.stderr.write(`[agent-bus] ${readyRes.readyMessage}\n`);
  }
  execLiveMCP(readyRes.binPath, extraArgs);
} else if (readyRes?.skipped && readyRes?.detected?.binary?.ok && readyRes.detected.binary.binPath) {
  process.stderr.write(
    `[agent-bus] auto-setup skipped (${readyRes.reason}); launching installed agent-bus mcp directly.\n`,
  );
  execLiveMCP(readyRes.detected.binary.binPath, extraArgs);
} else {
  const reason = bootstrapErr || readyRes?.reason || "agent-bus binary not ready";
  process.stderr.write(
    `[agent-bus] starting MCP Bootstrap Mode (${reason}); call setup_install or /bus-setup once ready.\n`,
  );
  serveBootstrapMCP(reason);
}
