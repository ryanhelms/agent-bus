import assert from "node:assert/strict";
import { execFile, execFileSync, spawn } from "node:child_process";
import { promisify } from "node:util";
import { createHash, generateKeyPairSync, sign as cryptoSign } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, test } from "node:test";
import { gzipSync } from "node:zlib";

import { isWorkspaceOrUnsafePath, resolveTrustedBinary } from "../plugins/agent-bus/scripts/locate-binary.mjs";
import { detectState, mapPlatformArch } from "../plugins/agent-bus/scripts/detect-state.mjs";
import { ensureReady, installSignedBinary } from "../plugins/agent-bus/scripts/bootstrap.mjs";

const execFileAsync = promisify(execFile);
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

  // Valid external dir passes cleanly (including when user launches from $HOME, while direct $HOME/agent-bus is still rejected)
  writeFakeBin(goodDir, "agent-bus", { version: "2.0.0", wire_version: "1.4.0" });
  const homeRootBin = writeFakeBin(fakeHome, "agent-bus", { version: "2.0.0", wire_version: "1.4.0" });
  assert.equal(isWorkspaceOrUnsafePath(homeRootBin, fakeHome, { HOME: fakeHome }), true);
  assert.equal(isWorkspaceOrUnsafePath(join(goodDir, "agent-bus"), fakeHome, { HOME: fakeHome }), false);
  const okFromHome = resolveTrustedBinary({
    cwd: fakeHome,
    env: { HOME: fakeHome, PATH: "" },
  });
  assert.equal(okFromHome.ok, true);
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

function buildTarGz(entries) {
  const blocks = [];
  for (const { name, content } of entries) {
    const hdr = Buffer.alloc(512, 0);
    hdr.write(name, 0, Math.min(name.length, 100), "utf8");
    hdr.write("0000755\0", 100, 8, "ascii");
    hdr.write("0000000\0", 108, 8, "ascii");
    hdr.write("0000000\0", 116, 8, "ascii");
    hdr.write(`${content.length.toString(8).padStart(11, "0")}\0`, 124, 12, "ascii");
    hdr.write(`${Math.floor(Date.now() / 1000).toString(8).padStart(11, "0")}\0`, 136, 12, "ascii");
    hdr.fill(0x20, 148, 156);
    hdr[156] = 48; // '0' regular file
    hdr.write("ustar\0", 257, 6, "ascii");
    hdr.write("00", 263, 2, "ascii");
    let sum = 0;
    for (let i = 0; i < 512; i += 1) sum += hdr[i];
    hdr.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, 8, "ascii");
    blocks.push(hdr, content);
    const rem = content.length % 512;
    if (rem !== 0) blocks.push(Buffer.alloc(512 - rem, 0));
  }
  blocks.push(Buffer.alloc(1024, 0));
  return gzipSync(Buffer.concat(blocks));
}

async function startMockReleaseServer(binBytes, { version = "2.0.0", tamperSig = false, tamperArchive = false } = {}) {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const publicKeyPEM = publicKey.export({ type: "spki", format: "pem" }).toString();
  const { goos, goarch } = mapPlatformArch();
  const exeName = goos === "windows" ? "agent-bus.exe" : "agent-bus";
  const archiveName = `agent-bus_${version}_${goos}_${goarch}.tar.gz`;
  const archiveBuf = buildTarGz([{ name: exeName, content: binBytes }]);
  const manifestBuf = Buffer.from(
    JSON.stringify({ version, channel: "stable", wire_version: "1.4.0", min_plugin_version: "2.0.0" }, null, 2) + "\n",
    "utf8",
  );
  const sha = (b) => createHash("sha256").update(b).digest("hex");
  const checksumsBuf = Buffer.from(
    `${sha(manifestBuf)}  release-manifest.json\n${sha(archiveBuf)}  ${archiveName}\n`,
    "utf8",
  );
  const sigBuf = cryptoSign(null, checksumsBuf, privateKey);
  const servedSig = tamperSig ? Buffer.from(sigBuf.toString("hex").replace(/^./, (c) => (c === "a" ? "b" : "a")), "hex") : sigBuf;
  const servedArchive = tamperArchive ? Buffer.concat([archiveBuf, Buffer.from("tamper")]) : archiveBuf;

  let baseUrl = "";
  const server = http.createServer((req, res) => {
    if (req.url === "/repos/ryanhelms/agent-bus/releases/latest") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          tag_name: `v${version}`,
          assets: [
            { name: "release-manifest.json", browser_download_url: `${baseUrl}/assets/release-manifest.json` },
            { name: "checksums.txt", browser_download_url: `${baseUrl}/assets/checksums.txt` },
            { name: "checksums.txt.sig", browser_download_url: `${baseUrl}/assets/checksums.txt.sig` },
            { name: archiveName, browser_download_url: `${baseUrl}/assets/${archiveName}` },
          ],
        }),
      );
      return;
    }
    if (req.url === "/assets/release-manifest.json") {
      res.writeHead(200);
      res.end(manifestBuf);
      return;
    }
    if (req.url === "/assets/checksums.txt") {
      res.writeHead(200);
      res.end(checksumsBuf);
      return;
    }
    if (req.url === "/assets/checksums.txt.sig") {
      res.writeHead(200);
      res.end(servedSig);
      return;
    }
    if (req.url === `/assets/${archiveName}`) {
      res.writeHead(200);
      res.end(servedArchive);
      return;
    }
    res.writeHead(404);
    res.end("not found");
  });

  await new Promise((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  const addr = server.address();
  baseUrl = `http://127.0.0.1:${addr.port}`;
  return {
    baseUrl,
    publicKeyPEM,
    close: () => new Promise((r) => server.close(() => r())),
  };
}

test("detectState accurately classifies all five first-run onboarding states", () => {
  const sandbox = mkTemp("ab-detect-");
  const ws = join(sandbox, "ws");
  const home = join(sandbox, "home");
  const binDir = join(home, ".local", "bin");
  const cfgDir = join(home, ".config", "agent-bus");
  const stateRoot = join(home, ".local", "state", "agent-bus");
  mkdirSync(ws, { recursive: true });
  mkdirSync(binDir, { recursive: true });
  mkdirSync(cfgDir, { recursive: true });
  mkdirSync(stateRoot, { recursive: true });

  const baseEnv = {
    HOME: home,
    XDG_CONFIG_HOME: join(home, ".config"),
    XDG_STATE_HOME: join(home, ".local", "state"),
    PATH: "/usr/bin:/bin",
  };

  // 1. missing_binary
  assert.equal(detectState({ env: baseEnv, cwd: ws }).state, "missing_binary");

  // 2. incompatible_binary
  writeFakeBin(binDir, "agent-bus", { version: "1.4.0", wire_version: "1.4.0" });
  assert.equal(detectState({ env: baseEnv, cwd: ws }).state, "incompatible_binary");

  // 3. unconfigured
  writeFakeBin(binDir, "agent-bus", { version: "2.0.0", wire_version: "1.4.0" });
  assert.equal(detectState({ env: baseEnv, cwd: ws }).state, "unconfigured");

  // 4. service_stopped (local NATS configured, no healthy service.json)
  writeFileSync(
    join(cfgDir, "config.json"),
    JSON.stringify({
      root: stateRoot,
      routes: ["nats"],
      adapters: { nats: { type: "nats", servers: ["tls://127.0.0.1:4222"] } },
    }),
  );
  assert.equal(detectState({ env: baseEnv, cwd: ws }).state, "service_stopped");

  // 5. ready (healthy service.json)
  writeFileSync(
    join(stateRoot, "service.json"),
    JSON.stringify({ running: true, healthy: true, draining: false, nats_url: "tls://127.0.0.1:4222" }),
  );
  assert.equal(detectState({ env: baseEnv, cwd: ws }).state, "ready");
});

test("first-run bootstrap rejects tampered signatures/checksums and auto-bootstraps SessionStart + MCP with zero restart", async () => {
  const sandbox = mkTemp("ab-bootstrap-e2e-");
  const buildDir = join(sandbox, "build");
  const work = join(sandbox, "work");
  mkdirSync(buildDir, { recursive: true });
  mkdirSync(work, { recursive: true });

  const builtBin = join(buildDir, process.platform === "win32" ? "agent-bus.exe" : "agent-bus");
  execFileSync("go", ["build", "-o", builtBin, "./cmd/agent-bus"], { cwd: resolve("."), stdio: "pipe" });
  const binBytes = readFileSync(builtBin);

  // 1. Tampered Ed25519 signature must fail closed.
  const badSigSrv = await startMockReleaseServer(binBytes, { tamperSig: true });
  try {
    const h = join(sandbox, "home-badsig");
    await assert.rejects(
      () =>
        installSignedBinary({
          env: {
            HOME: h,
            AGENT_BUS_RELEASE_API_URL: badSigSrv.baseUrl,
            AGENT_BUS_RELEASE_PUBLIC_KEY_PEM: badSigSrv.publicKeyPEM,
          },
          cwd: work,
          installDir: join(h, ".local", "bin"),
          stateRoot: join(h, ".local", "state", "agent-bus"),
        }),
      /Ed25519 signature verification failed/,
    );
    assert.equal(existsSync(join(h, ".local", "bin", "agent-bus")), false);
  } finally {
    await badSigSrv.close();
  }

  // 2. Tampered archive SHA-256 must fail closed.
  const badShaSrv = await startMockReleaseServer(binBytes, { tamperArchive: true });
  try {
    const h = join(sandbox, "home-badsha");
    await assert.rejects(
      () =>
        installSignedBinary({
          env: {
            HOME: h,
            AGENT_BUS_RELEASE_API_URL: badShaSrv.baseUrl,
            AGENT_BUS_RELEASE_PUBLIC_KEY_PEM: badShaSrv.publicKeyPEM,
          },
          cwd: work,
          installDir: join(h, ".local", "bin"),
          stateRoot: join(h, ".local", "state", "agent-bus"),
        }),
      /SHA-256 mismatch/,
    );
    assert.equal(existsSync(join(h, ".local", "bin", "agent-bus")), false);
  } finally {
    await badShaSrv.close();
  }

  // 3. Valid signed release -> SessionStart hook auto-bootstraps end-to-end and outputs "agent-bus is ready and connected".
  const goodSrv = await startMockReleaseServer(binBytes);
  try {
    const h1 = join(sandbox, "home-hook");
    const hookEnv = {
      ...process.env,
      HOME: h1,
      XDG_CONFIG_HOME: join(h1, ".config"),
      XDG_STATE_HOME: join(h1, ".local", "state"),
      PATH: "/usr/bin:/bin",
      AGENT_BUS_AUTO_SETUP: "1",
      AGENT_BUS_SETUP_MODE: "local",
      AGENT_BUS_AGENT: "agent-new",
      AGENT_BUS_RELEASE_API_URL: goodSrv.baseUrl,
      AGENT_BUS_RELEASE_PUBLIC_KEY_PEM: goodSrv.publicKeyPEM,
    };
    const { stdout: firstOut } = await execFileAsync(process.execPath, [resolve("plugins/agent-bus/hooks/session-start.mjs")], {
      cwd: work,
      env: hookEnv,
      encoding: "utf8",
    });
    assert.match(firstOut, /Verifying Ed25519 signature/, `expected transparent progress in:\n${firstOut}`);
    assert.match(firstOut, /agent-bus is ready and connected/, `expected ready banner in:\n${firstOut}`);
    assert.equal(existsSync(join(h1, ".local", "bin", "agent-bus")), true);
    assert.equal(existsSync(join(h1, ".local", "state", "agent-bus", "onboarding.json")), true);

    // Second run is fast-path ready without re-downloading.
    const { stdout: secondOut } = await execFileAsync(process.execPath, [resolve("plugins/agent-bus/hooks/session-start.mjs")], {
      cwd: work,
      env: { ...hookEnv, AGENT_BUS_RELEASE_API_URL: "http://127.0.0.1:1" },
      encoding: "utf8",
    });
    assert.match(secondOut, /agent-bus is ready and connected/);
    assert.doesNotMatch(secondOut, /Fetching latest signed release/);

    // 4. mcp-launch.mjs automatic first-run bootstrap on empty HOME -> live Go MCP tools on turn 1.
    const h2 = join(sandbox, "home-mcp-auto");
    const autoMcp = spawn(process.execPath, [resolve("plugins/agent-bus/scripts/mcp-launch.mjs")], {
      cwd: work,
      env: {
        ...process.env,
        HOME: h2,
        XDG_CONFIG_HOME: join(h2, ".config"),
        XDG_STATE_HOME: join(h2, ".local", "state"),
        PATH: "/usr/bin:/bin",
        AGENT_BUS_AUTO_SETUP: "1",
        AGENT_BUS_SETUP_MODE: "local",
        AGENT_BUS_AGENT: "agent-auto",
        AGENT_BUS_RELEASE_API_URL: goodSrv.baseUrl,
        AGENT_BUS_RELEASE_PUBLIC_KEY_PEM: goodSrv.publicKeyPEM,
      },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let autoStderr = "";
    autoMcp.stderr.on("data", (d) => {
      autoStderr += d.toString("utf8");
    });
    try {
      const initRes = await mcpCall(autoMcp, {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "test", version: "1.0.0" } },
      });
      assert.ok(initRes.result?.serverInfo?.name, "expected live Go MCP serverInfo");
      autoMcp.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
      const toolsRes = await mcpCall(autoMcp, { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
      const names = (toolsRes.result?.tools || []).map((t) => t.name);
      assert.ok(names.includes("send") && names.includes("service_status"), `expected live tools, got ${names}`);
      assert.match(autoStderr, /agent-bus is ready and connected/);
    } finally {
      autoMcp.kill("SIGTERM");
      await new Promise((r) => autoMcp.once("exit", r));
    }

    // 5. Bootstrap Mode fallback + zero-restart hot handoff via setup_install tool.
    const h3 = join(sandbox, "home-mcp-bootstrap-handoff");
    const handoffMcp = spawn(process.execPath, [resolve("plugins/agent-bus/scripts/mcp-launch.mjs")], {
      cwd: work,
      env: {
        ...process.env,
        HOME: h3,
        XDG_CONFIG_HOME: join(h3, ".config"),
        XDG_STATE_HOME: join(h3, ".local", "state"),
        PATH: "/usr/bin:/bin",
        AGENT_BUS_NO_AUTO_SETUP: "1",
        AGENT_BUS_AGENT: "agent-handoff",
        AGENT_BUS_RELEASE_API_URL: goodSrv.baseUrl,
        AGENT_BUS_RELEASE_PUBLIC_KEY_PEM: goodSrv.publicKeyPEM,
      },
      stdio: ["pipe", "pipe", "pipe"],
    });
    const notifications = [];
    handoffMcp.stdout.on("data", (chunk) => {
      for (const line of chunk.toString("utf8").split("\n")) {
        if (!line.trim()) continue;
        try {
          const m = JSON.parse(line);
          if (m.method && m.id === undefined) notifications.push(m.method);
        } catch {}
      }
    });
    try {
      const initBoot = await mcpCall(handoffMcp, {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "test", version: "1.0.0" } },
      });
      assert.equal(initBoot.result?.serverInfo?.name, "agent-bus-bootstrap");
      const bootTools = await mcpCall(handoffMcp, { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
      assert.deepEqual(
        (bootTools.result?.tools || []).map((t) => t.name),
        ["setup_status", "setup_install"],
      );

      const installCall = await mcpCall(handoffMcp, {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "setup_install", arguments: { mode: "local" } },
      });
      assert.equal(installCall.result?.isError, false, JSON.stringify(installCall));
      assert.match(installCall.result?.content?.[0]?.text || "", /agent-bus is ready and connected/);
      assert.ok(notifications.includes("notifications/tools/list_changed"), `missing tools list_changed: ${notifications}`);
      assert.ok(notifications.includes("notifications/resources/list_changed"), `missing resources list_changed: ${notifications}`);

      // Same stdio connection now routes directly to live Go agent-bus mcp!
      const liveTools = await mcpCall(handoffMcp, { jsonrpc: "2.0", id: 4, method: "tools/list", params: {} });
      const liveNames = (liveTools.result?.tools || []).map((t) => t.name);
      assert.ok(liveNames.includes("send") && liveNames.includes("service_status"), `expected live tools after handoff, got ${liveNames}`);
    } finally {
      handoffMcp.kill("SIGTERM");
      await new Promise((r) => handoffMcp.once("exit", r));
    }

    // 6. Concurrent first-run setup (SessionStart + mcp-launch firing together) serializes cleanly via setup.lock.
    const h4 = join(sandbox, "home-concurrent");
    const concEnv = {
      ...process.env,
      HOME: h4,
      XDG_CONFIG_HOME: join(h4, ".config"),
      XDG_STATE_HOME: join(h4, ".local", "state"),
      PATH: "/usr/bin:/bin",
      AGENT_BUS_AUTO_SETUP: "1",
      AGENT_BUS_SETUP_MODE: "local",
      AGENT_BUS_AGENT: "agent-race",
      AGENT_BUS_RELEASE_API_URL: goodSrv.baseUrl,
      AGENT_BUS_RELEASE_PUBLIC_KEY_PEM: goodSrv.publicKeyPEM,
    };
    const [rA, rB] = await Promise.all([
      ensureReady({ env: concEnv, cwd: work, log: () => {} }),
      ensureReady({ env: concEnv, cwd: work, log: () => {} }),
    ]);
    assert.equal(rA.ok, true);
    assert.equal(rB.ok, true);
    assert.match(rA.readyMessage, /agent-bus is ready and connected/);
    assert.match(rB.readyMessage, /agent-bus is ready and connected/);
    assert.equal(Number(rA.performedSetup) + Number(rB.performedSetup), 1, "exactly one caller should run setup while the sibling waits");
  } finally {
    await goodSrv.close();
  }
});
