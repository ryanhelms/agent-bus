import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, test } from "node:test";

import { isWorkspaceOrUnsafePath, resolveTrustedBinary } from "../plugins/agent-bus/scripts/locate-binary.mjs";

const tempDirs = [];
after(() => {
  for (const d of tempDirs) {
    rmSync(d, { recursive: true, force: true });
  }
});

function mkTemp(prefix) {
  const d = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(d);
  return d;
}

function writeFakeBin(dir, name, jsonObj) {
  const p = join(dir, name);
  writeFileSync(p, `#!/bin/sh\nif [ "$1" = "--version" ]; then\n  echo '${JSON.stringify(jsonObj)}'\n  exit 0\nfi\nexit 0\n`, "utf8");
  chmodSync(p, 0o755);
  return p;
}

function mcpCall(child, req) {
  return new Promise((resolvePromise, reject) => {
    const timer = setTimeout(() => reject(new Error(`timeout waiting for response id=${req.id}`)), 8000);
    let buf = "";
    const onData = (chunk) => {
      buf += chunk.toString("utf8");
      const lines = buf.split("\n");
      buf = lines.pop() ?? "";
      for (const line of lines) {
        if (!line.trim()) continue;
        const msg = JSON.parse(line);
        if (msg.id === req.id) {
          clearTimeout(timer);
          child.stdout.off("data", onData);
          resolvePromise(msg);
          return;
        }
      }
    };
    child.stdout.on("data", onData);
    child.stdin.write(`${JSON.stringify(req)}\n`);
  });
}

test("plugins/agent-bus contains only text files and zero binaries", () => {
  const pluginDir = resolve("plugins/agent-bus");
  const badExts = new Set([".exe", ".dll", ".so", ".dylib", ".bin", ".node", ".wasm", ".png", ".zip", ".gz"]);
  function walk(dir) {
    for (const ent of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, ent.name);
      if (ent.isDirectory()) {
        walk(full);
      } else {
        assert.ok(!badExts.has(ent.name.slice(ent.name.lastIndexOf(".")).toLowerCase()), `unexpected binary asset ${full}`);
        assert.ok(statSync(full).size < 64 * 1024, `suspiciously large file in thin plugin: ${full}`);
      }
    }
  }
  walk(pluginDir);
});

test("locate-binary rejects workspace binaries, wire mismatches, and old semver, and accepts trusted install dir", () => {
  const sandbox = mkTemp("ab-plugin-loc-");
  const ws = join(sandbox, "workspace");
  const gitRepo = join(sandbox, "git-project");
  const badTrustedOld = join(sandbox, "home-old", ".local", "bin");
  const badTrustedWire = join(sandbox, "home-wire", ".local", "bin");
  const fakeHome = join(sandbox, "fake-home");
  const goodDir = join(fakeHome, ".local", "bin");
  mkdirSync(ws, { recursive: true });
  mkdirSync(join(gitRepo, ".git"), { recursive: true });
  mkdirSync(badTrustedOld, { recursive: true });
  mkdirSync(badTrustedWire, { recursive: true });
  mkdirSync(goodDir, { recursive: true });

  const wsBin = writeFakeBin(ws, "agent-bus", { version: "2.0.0", wire_version: "1.4.0" });
  const gitBin = writeFakeBin(gitRepo, "agent-bus", { version: "2.0.0", wire_version: "1.4.0" });
  assert.equal(isWorkspaceOrUnsafePath(wsBin, ws), true);
  assert.equal(isWorkspaceOrUnsafePath(gitBin, ws), true);

  // Even explicit AGENT_BUS_BIN pointing inside workspace or .git must be rejected!
  const rejWs = resolveTrustedBinary({
    cwd: ws,
    env: { AGENT_BUS_BIN: wsBin, HOME: join(sandbox, "empty-home"), PATH: ws },
  });
  assert.equal(rejWs.ok, false);

  const rejGit = resolveTrustedBinary({
    cwd: ws,
    env: { AGENT_BUS_BIN: gitBin, HOME: join(sandbox, "empty-home"), PATH: gitRepo },
  });
  assert.equal(rejGit.ok, false);

  // Old semver rejected even in ~/.local/bin
  const oldBin = writeFakeBin(badTrustedOld, "agent-bus", { version: "1.4.0", wire_version: "1.4.0" });
  const rejOld = resolveTrustedBinary({
    cwd: ws,
    env: { AGENT_BUS_BIN: oldBin, HOME: join(sandbox, "empty-home"), PATH: "" },
  });
  assert.equal(rejOld.ok, false);

  // Wire mismatch rejected
  const wireBin = writeFakeBin(badTrustedWire, "agent-bus", { version: "2.0.0", wire_version: "9.9.9" });
  const rejWire = resolveTrustedBinary({
    cwd: ws,
    env: { AGENT_BUS_BIN: wireBin, HOME: join(sandbox, "empty-home"), PATH: "" },
  });
  assert.equal(rejWire.ok, false);

  // Valid external dir passes cleanly
  writeFakeBin(goodDir, "agent-bus", { version: "2.0.0", wire_version: "1.4.0" });
  const ok = resolveTrustedBinary({
    cwd: ws,
    env: { HOME: fakeHome, PATH: "" },
  });
  assert.equal(ok.ok, true);
  assert.equal(ok.version, "2.0.0");
  assert.equal(ok.wireVersion, "1.4.0");
});

test("mcp-launch.mjs locates real Go binary outside workspace and serves live MCP protocol + resources", async () => {
  const sandbox = mkTemp("ab-mcp-launch-");
  const fakeHome = join(sandbox, "trusted-home");
  const trustedBinDir = join(fakeHome, ".local", "bin");
  const work = join(sandbox, "repo");
  const stateRoot = join(sandbox, "state");
  mkdirSync(trustedBinDir, { recursive: true });
  mkdirSync(join(fakeHome, ".config", "agent-bus"), { recursive: true });
  mkdirSync(work, { recursive: true });
  mkdirSync(stateRoot, { recursive: true });

  const builtBin = join(trustedBinDir, process.platform === "win32" ? "agent-bus.exe" : "agent-bus");
  execFileSync("go", ["build", "-o", builtBin, "./cmd/agent-bus"], { cwd: resolve("."), stdio: "pipe" });

  writeFileSync(
    join(fakeHome, ".config", "agent-bus", "config.json"),
    JSON.stringify({ agent: "agent-alpha", root: stateRoot, routes: ["local"] }, null, 2),
    "utf8",
  );

  const child = spawn(process.execPath, [resolve("plugins/agent-bus/scripts/mcp-launch.mjs")], {
    cwd: work,
    env: {
      ...process.env,
      HOME: fakeHome,
      XDG_CONFIG_HOME: join(fakeHome, ".config"),
      XDG_STATE_HOME: join(fakeHome, ".local", "state"),
      AGENT_BUS_ROOT: stateRoot,
      AGENT_BUS_AGENT: "agent-alpha",
      PATH: "/usr/bin:/bin",
    },
    stdio: ["pipe", "pipe", "pipe"],
  });

  try {
    const initRes = await mcpCall(child, {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "test", version: "1.0.0" } },
    });
    assert.ok(initRes.result?.serverInfo?.name, "expected MCP initialize serverInfo");
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);

    const toolsRes = await mcpCall(child, { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
    const toolNames = (toolsRes.result?.tools || []).map((t) => t.name);
    assert.ok(toolNames.includes("service_status"), "missing service_status tool");
    assert.ok(toolNames.includes("update_status"), "missing update_status tool");
    assert.ok(toolNames.includes("send"), "missing send tool");

    const resList = await mcpCall(child, { jsonrpc: "2.0", id: 3, method: "resources/list", params: {} });
    const uris = (resList.result?.resources || []).map((r) => r.uri);
    assert.ok(uris.includes("agent-bus://protocol/active"), "missing agent-bus://protocol/active");
    assert.ok(uris.includes("agent-bus://inbox/unread"), "missing agent-bus://inbox/unread");

    const svcCall = await mcpCall(child, {
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: { name: "service_status", arguments: {} },
    });
    assert.ok(!svcCall.error, `service_status errored: ${JSON.stringify(svcCall)}`);

    const protoRead = await mcpCall(child, {
      jsonrpc: "2.0",
      id: 5,
      method: "resources/read",
      params: { uri: "agent-bus://protocol/active" },
    });
    assert.ok(protoRead.result?.contents?.[0]?.text, "expected active protocol resource text");
  } finally {
    child.kill("SIGTERM");
    await new Promise((r) => child.once("exit", r));
  }
});
