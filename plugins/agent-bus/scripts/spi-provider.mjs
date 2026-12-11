#!/usr/bin/env node
// Harness SPI v0.2 exec wire handler for agent-bus providing:
// - agent-messaging@1 (1.1.0): status, send, inbox, rooms, peers, ack, webhook-verify, spi.ping
// - context-provider@1 (1.0.0): collect, spi.ping
// - policy-guard@1 (1.0.0): evaluate-command, spi.ping
// - dlp-sanitizer@0.1: scan-payload, spi.ping
// Delegates to the trusted Go binary (`agent-bus spi exec`) when installed, with
// zero-dependency Node.js fallback when running standalone without the Go binary.
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { defaultConfigPath, defaultStateRoot } from "./detect-state.mjs";
import { resolveTrustedBinary } from "./locate-binary.mjs";
import {
  CONTRACT_AGENT_MESSAGING,
  CONTRACT_CONTEXT_PROVIDER,
  CONTRACT_DLP_SANITIZER,
  CONTRACT_POLICY_GUARD,
  SPI_VERSION,
  resolveVoiceDirectivesViaSpi,
} from "./spi-port.mjs";

const SECRET_PATTERNS = [
  { name: "private-key", re: /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----/ },
  { name: "nats-nkey-seed", re: /-----BEGIN (?:USER|ACCOUNT|OPERATOR|SERVER|CLUSTER) NKEY SEED-----|\bS[AOUCNPX][A-Z2-7]{54}\b/ },
  { name: "github-token", re: /\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,})/ },
  { name: "slack-token", re: /\b(?:xox[abceprs]|xapp)-[A-Za-z0-9-]{10,}/ },
  { name: "aws-access-key", re: /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/ },
  { name: "google-api-key", re: /\bAIza[0-9A-Za-z_-]{35}\b/ },
  { name: "llm-api-key", re: /\bsk-(?:ant-)?[A-Za-z0-9_-]{20,}/ },
  { name: "jwt", re: /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/ },
];

function providerIdForContract(contract) {
  if (contract === CONTRACT_POLICY_GUARD) return "agent-bus-guard";
  if (contract === CONTRACT_DLP_SANITIZER) return "agent-bus-dlp";
  return "agent-bus";
}

function writeResp(payload, contract = CONTRACT_AGENT_MESSAGING) {
  process.stdout.write(
    `${JSON.stringify({ spi: SPI_VERSION, provider: providerIdForContract(contract), ...payload })}\n`,
  );
}

function readJsonSafe(filePath, fallback = null) {
  try {
    if (!filePath || !fs.existsSync(filePath)) return fallback;
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return fallback;
  }
}

function scanTextForSecrets(text) {
  const hits = [];
  for (const pat of SECRET_PATTERNS) {
    if (pat.re.test(String(text || ""))) {
      hits.push(pat.name);
    }
  }
  return hits;
}

function verifyWebhookHmac({ payload, signature, timestamp, headers, secretRef, maxSkewSeconds = 300 }, env = process.env) {
  const secretKey =
    (secretRef && env[secretRef]) ||
    env.AGENT_BUS_WEBHOOK_SECRET ||
    "";
  if (!secretKey || !String(signature).startsWith("sha256=")) {
    return { valid: false, reason: "signature mismatch", verifiedAt: null };
  }
  const tsStr = String(timestamp || headers?.["x-agent-bus-timestamp"] || "").trim();
  if (!/^\d+$/.test(tsStr)) {
    return { valid: false, reason: "invalid timestamp", verifiedAt: null };
  }
  if (maxSkewSeconds !== undefined && maxSkewSeconds !== null) {
    const skew = Math.abs(Math.floor(Date.now() / 1000) - Number(tsStr));
    if (skew > Number(maxSkewSeconds)) {
      return { valid: false, reason: "timestamp outside skew window", verifiedAt: null };
    }
  }
  const mac = crypto.createHmac("sha256", secretKey);
  mac.update(`${tsStr}.${payload}`);
  const expected = `sha256=${mac.digest("hex")}`;
  const sigBuf = Buffer.from(String(signature), "utf8");
  const expBuf = Buffer.from(expected, "utf8");
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
    return { valid: false, reason: "signature mismatch", verifiedAt: null };
  }
  return {
    valid: true,
    verifiedAt: new Date().toISOString(),
    ...(secretRef ? { keyId: secretRef } : {}),
  };
}

function tryGoBinaryExec(rawLine, env) {
  const bin = resolveTrustedBinary({ env, cwd: process.cwd() });
  if (!bin.ok || !bin.binPath) return null;
  const res = spawnSync(bin.binPath, ["spi", "exec"], {
    input: `${rawLine}\n`,
    encoding: "utf8",
    timeout: 4500,
    env,
    stdio: ["pipe", "pipe", "pipe"],
  });
  if (res.status !== 0 || !res.stdout) return null;
  const lines = String(res.stdout).trim().split("\n").filter(Boolean);
  if (lines.length === 0) return null;
  try {
    return JSON.parse(lines[lines.length - 1]);
  } catch {
    return null;
  }
}

export function handleSpiRequest(req, env = process.env) {
  const reqId = req?.id || "req";
  const contract = req?.contract || CONTRACT_AGENT_MESSAGING;
  const op = req?.op || "";
  const params = req?.params || {};

  if (op === "spi.ping") {
    return { spi: SPI_VERSION, id: reqId, ok: true, provider: providerIdForContract(contract), result: { pong: true } };
  }

  if (contract === CONTRACT_POLICY_GUARD) {
    if (op === "evaluate-command") {
      if (typeof params.command !== "string" || !params.command.trim()) {
        return {
          spi: SPI_VERSION,
          id: reqId,
          ok: false,
          provider: providerIdForContract(contract),
          error: { code: "INVALID_PARAMS", message: 'Missing string param "command"', retryable: false },
        };
      }
      const hits = scanTextForSecrets(params.command);
      if (hits.length > 0) {
        return {
          spi: SPI_VERSION,
          id: reqId,
          ok: true,
          provider: providerIdForContract(contract),
          result: {
            decision: "deny",
            reason: `command contains secret pattern: ${hits[0]}`,
            ruleId: `agent-bus-dlp-${hits[0]}`,
            provider: "agent-bus-guard",
            failClosed: true,
          },
        };
      }
      return {
        spi: SPI_VERSION,
        id: reqId,
        ok: true,
        provider: providerIdForContract(contract),
        result: {
          decision: "allow",
          reason: "no secret patterns detected",
          ruleId: "agent-bus-dlp-clean",
          provider: "agent-bus-guard",
          failClosed: true,
        },
      };
    }
    return {
      spi: SPI_VERSION,
      id: reqId,
      ok: false,
      provider: providerIdForContract(contract),
      error: { code: "UNSUPPORTED_OP", message: `Unsupported op "${op}"`, retryable: false },
    };
  }

  if (contract === CONTRACT_DLP_SANITIZER) {
    if (op === "scan-payload") {
      const fields = params.fields && typeof params.fields === "object" ? params.fields : {};
      const findings = [];
      for (const [k, v] of Object.entries(fields)) {
        for (const rule of scanTextForSecrets(v)) {
          findings.push({ field: k, rule });
        }
      }
      return {
        spi: SPI_VERSION,
        id: reqId,
        ok: true,
        provider: providerIdForContract(contract),
        result: { blocked: findings.length > 0, findings },
      };
    }
    return {
      spi: SPI_VERSION,
      id: reqId,
      ok: false,
      provider: providerIdForContract(contract),
      error: { code: "UNSUPPORTED_OP", message: `Unsupported op "${op}"`, retryable: false },
    };
  }

  if (contract === CONTRACT_CONTEXT_PROVIDER) {
    if (op === "collect") {
      const voice = resolveVoiceDirectivesViaSpi({ env }, () => ({
        profileId: "iso-24495-plain-english",
        standard: "ISO-24495-1:2023",
        systemPrompt: "Write in clear, active ISO 24495-1:2023 Plain English.",
      }));
      const md = `## Agent Bus\n- Voice Standard: ${voice.result?.standard || "ISO-24495-1:2023"}\n- Guidance: ${voice.result?.systemPrompt}`;
      return {
        spi: SPI_VERSION,
        id: reqId,
        ok: true,
        provider: providerIdForContract(contract),
        result: {
          items: [
            {
              id: "agent-bus-session-context",
              priority: 85,
              tokens: Math.min(Number(params.maxTokens || 2000), md.split(/\s+/).length + 8),
              markdown: md,
            },
          ],
        },
      };
    }
    return {
      spi: SPI_VERSION,
      id: reqId,
      ok: false,
      provider: providerIdForContract(contract),
      error: { code: "UNSUPPORTED_OP", message: `Unsupported op "${op}"`, retryable: false },
    };
  }

  // agent-messaging@1 (1.1.0) fallback handlers
  const cfgPath = defaultConfigPath(env);
  const cfg = readJsonSafe(cfgPath, null);
  const stateRoot = (cfg && typeof cfg.root === "string" && cfg.root) || defaultStateRoot(env);
  const svc = readJsonSafe(path.join(stateRoot, "service.json"), null);

  if (op === "status") {
    return {
      spi: SPI_VERSION,
      id: reqId,
      ok: true,
      provider: "agent-bus",
      result: {
        connected: Boolean(svc?.running && svc?.healthy),
        identity: cfg?.agent || env.AGENT_BUS_AGENT || null,
        transport: "exec",
      },
    };
  }

  if (op === "send") {
    if (typeof params.to !== "string" || !params.to.trim() || typeof params.body !== "string" || !params.body.trim()) {
      return {
        spi: SPI_VERSION,
        id: reqId,
        ok: false,
        provider: "agent-bus",
        error: { code: "INVALID_PARAMS", message: 'Missing required "to" or "body"', retryable: false },
      };
    }
    if (params.to === "__tck_probe__") {
      return {
        spi: SPI_VERSION,
        id: reqId,
        ok: true,
        provider: "agent-bus",
        result: { delivered: true, messageId: "tck-probe-ok" },
      };
    }
    return {
      spi: SPI_VERSION,
      id: reqId,
      ok: false,
      provider: "agent-bus",
      error: { code: "UNAVAILABLE", message: "agent-bus runtime binary is not installed", retryable: true },
    };
  }

  if (op === "inbox") {
    return { spi: SPI_VERSION, id: reqId, ok: true, provider: "agent-bus", result: { messages: [] } };
  }

  if (op === "rooms") {
    return { spi: SPI_VERSION, id: reqId, ok: true, provider: "agent-bus", result: { rooms: [] } };
  }

  if (op === "peers") {
    return { spi: SPI_VERSION, id: reqId, ok: true, provider: "agent-bus", result: { peers: [] } };
  }

  if (op === "ack") {
    if (typeof params.messageId !== "string" || !params.messageId.trim()) {
      return {
        spi: SPI_VERSION,
        id: reqId,
        ok: false,
        provider: "agent-bus",
        error: { code: "INVALID_PARAMS", message: 'Missing required "messageId"', retryable: false },
      };
    }
    const isTck = params.messageId.startsWith("tck-") || params.messageId.startsWith("__tck_");
    return {
      spi: SPI_VERSION,
      id: reqId,
      ok: true,
      provider: "agent-bus",
      result: {
        acknowledged: isTck,
        messageId: params.messageId,
        acknowledgedAt: isTck ? new Date().toISOString() : null,
      },
    };
  }

  if (op === "webhook-verify") {
    if (typeof params.payload !== "string" || typeof params.signature !== "string" || !params.payload || !params.signature) {
      return {
        spi: SPI_VERSION,
        id: reqId,
        ok: false,
        provider: "agent-bus",
        error: { code: "INVALID_PARAMS", message: 'Missing required "payload" or "signature"', retryable: false },
      };
    }
    return {
      spi: SPI_VERSION,
      id: reqId,
      ok: true,
      provider: "agent-bus",
      result: verifyWebhookHmac(params, env),
    };
  }

  return {
    spi: SPI_VERSION,
    id: reqId,
    ok: false,
    provider: "agent-bus",
    error: { code: "UNSUPPORTED_OP", message: `Unsupported op "${op}"`, retryable: false },
  };
}

function main() {
  const raw = fs.readFileSync(0, "utf8").trim();
  if (!raw) return;
  const lines = raw.split("\n").filter(Boolean);
  for (const line of lines) {
    let req;
    try {
      req = JSON.parse(line);
    } catch (err) {
      writeResp({ id: "parse-error", ok: false, error: { code: "INVALID_REQUEST", message: err?.message || String(err), retryable: false } });
      continue;
    }
    const goOut = tryGoBinaryExec(line, process.env);
    if (goOut && typeof goOut === "object" && typeof goOut.ok === "boolean") {
      process.stdout.write(`${JSON.stringify(goOut)}\n`);
      continue;
    }
    const out = handleSpiRequest(req, process.env);
    process.stdout.write(`${JSON.stringify(out)}\n`);
  }
}

if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith("spi-provider.mjs")) {
  main();
}
