import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  HARNESS_ADAPTERS,
  checkHarnessAdapter,
  collectHarnessEnvVars,
  createHarnessRegistry,
  identityEnvironment,
  launchIdentity,
  mcpHostEnvironment,
  normalizedHost,
  registerHarnessAdapter,
  resolveHarnessAdapter,
} from '../lib/identity-host.mjs';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');

function computeRuntimePin(root) {
  const h = createHash('sha256');
  const walk = (dir) => fs.readdirSync(path.join(root, dir), { withFileTypes: true }).flatMap((entry) => {
    const rel = `${dir}/${entry.name}`;
    return entry.isDirectory() ? walk(rel) : [rel];
  });
  const files = ['package.json', 'scripts/agent-bus', ...walk('lib').filter((f) => f.endsWith('.mjs'))].sort();
  for (const f of files) {
    h.update(`${f}\0`).update(fs.readFileSync(path.join(root, f))).update('\0');
  }
  return h.digest('hex');
}

describe('HARNESS_ADAPTERS single source of truth', () => {
  it('defines first-class descriptors for claude, codex, antigravity, cursor, opencode, and gemini', () => {
    const expectedIds = ['antigravity', 'claude', 'codex', 'cursor', 'gemini', 'opencode'];
    assert.deepEqual(Object.keys(HARNESS_ADAPTERS).sort(), expectedIds);

    for (const id of expectedIds) {
      const adapter = HARNESS_ADAPTERS[id];
      assert.equal(adapter.id, id);
      assert.ok(Object.isFrozen(adapter));
      assert.ok(adapter.envSessionKeys.length >= 1, `${id} needs envSessionKeys`);
      assert.ok(adapter.envVars.length >= 1, `${id} needs envVars`);
      assert.ok(adapter.pluginRootEnvVars.length >= 1, `${id} needs pluginRootEnvVars`);
      assert.ok(adapter.configDirs.length >= 1, `${id} needs configDirs`);
      assert.equal(typeof adapter.sessionFromEvent, 'function');
      assert.equal(typeof adapter.titleFromEvent, 'function');
    }
  });

  it('resolves aliases, MCP client names, and metadata session hints across all 6 harnesses', () => {
    const aliasPairs = [
      ['claude-code', 'claude'],
      ['codex-cli', 'codex'],
      ['agy', 'antigravity'],
      ['cursor-ide', 'cursor'],
      ['cursor-agent', 'cursor'],
      ['open-code', 'opencode'],
      ['gemini-cli', 'gemini'],
    ];
    for (const [alias, canonical] of aliasPairs) {
      assert.equal(normalizedHost(alias), canonical);
      assert.equal(resolveHarnessAdapter(alias).id, canonical);
    }

    assert.equal(mcpHostEnvironment({ name: 'cursor-agent' }, {}).AGENT_BUS_HOST, 'cursor');
    assert.equal(mcpHostEnvironment({ name: 'opencode-cli' }, {}).AGENT_BUS_HOST, 'opencode');
    assert.equal(mcpHostEnvironment({ name: 'gemini-cli' }, {}).AGENT_BUS_HOST, 'gemini');

    assert.deepEqual(identityEnvironment({ 'cursor/session-id': 'cur-1' }, {}), {
      AGENT_BUS_HOST: 'cursor',
      AGENT_BUS_SESSION_ID: 'cur-1',
    });
    assert.deepEqual(identityEnvironment({ 'opencode/sessionId': 'oc-1' }, {}), {
      AGENT_BUS_HOST: 'opencode',
      AGENT_BUS_SESSION_ID: 'oc-1',
    });
    assert.deepEqual(identityEnvironment({ 'gemini/session-id': 'gem-1' }, {}), {
      AGENT_BUS_HOST: 'gemini',
      AGENT_BUS_SESSION_ID: 'gem-1',
    });
  });

  it('auto-detects cursor, opencode, and gemini sessions and titles in launchIdentity()', (t) => {
    const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'bus-harness-')));
    t.after(() => fs.rmSync(base, { recursive: true, force: true }));
    const config = { root: path.join(base, 'root') };

    const cur = launchIdentity({
      config,
      cwd: base,
      env: { HOME: base, CURSOR_SESSION_ID: 'cur-chat-1', CURSOR_SESSION_TITLE: 'Cursor Review' },
    });
    assert.equal(cur.host, 'cursor');
    assert.equal(cur.alias, 'cursor-review');
    assert.equal(cur.standalone, false);

    const oc = launchIdentity({
      config,
      cwd: base,
      env: { HOME: base, OPENCODE_SESSION_ID: 'oc-chat-2', OPENCODE_SESSION_TITLE: 'OpenCode Fix' },
    });
    assert.equal(oc.host, 'opencode');
    assert.equal(oc.alias, 'opencode-fix');

    const gem = launchIdentity({
      config,
      cwd: base,
      env: { HOME: base, GEMINI_SESSION_ID: 'gem-chat-3', GEMINI_SESSION_TITLE: 'Gemini Plan' },
    });
    assert.equal(gem.host, 'gemini');
    assert.equal(gem.alias, 'gemini-plan');
  });

  it('derives all harness env vars via collectHarnessEnvVars() and supports immutable overlay registries', () => {
    const vars = collectHarnessEnvVars();
    for (const expected of [
      'CLAUDE_CODE_SESSION_ID',
      'CLAUDE_PLUGIN_ROOT',
      'CODEX_THREAD_ID',
      'CODEX_PLUGIN_ROOT',
      'ANTIGRAVITY_CONVERSATION_ID',
      'ANTIGRAVITY_PLUGIN_ROOT',
      'CURSOR_SESSION_ID',
      'CURSOR_CHAT_ID',
      'CURSOR_PLUGIN_ROOT',
      'OPENCODE_SESSION_ID',
      'OPENCODE_PLUGIN_ROOT',
      'GEMINI_SESSION_ID',
      'GEMINI_PLUGIN_ROOT',
    ]) {
      assert.ok(vars.includes(expected), `missing ${expected}`);
    }

    const custom = {
      id: 'zed-agent',
      aliases: ['zed'],
      envSessionKeys: ['ZED_SESSION_ID'],
      envTitleKeys: ['ZED_SESSION_TITLE'],
      metaSessionKeys: ['zed/session-id'],
      envVars: ['ZED_SESSION_ID', 'ZED_SESSION_TITLE'],
      pluginRootEnvVars: ['ZED_PLUGIN_ROOT'],
      configDirs: [],
      sessionFromEvent: (e) => e?.session_id,
      titleFromEvent: (e) => e?.session_title,
    };
    const overlaid = registerHarnessAdapter(custom);
    assert.equal('zed-agent' in HARNESS_ADAPTERS, false, 'built-in HARNESS_ADAPTERS stays immutable');
    assert.equal(overlaid['zed-agent'].id, 'zed-agent');

    const reg = createHarnessRegistry([custom]);
    assert.equal(reg.normalize('zed'), 'zed-agent');
    assert.ok(reg.collectEnvVars().includes('ZED_SESSION_ID'));
    assert.throws(() => checkHarnessAdapter({ id: 'cli', sessionFromEvent: () => {}, titleFromEvent: () => {} }), (e) => e.code === 'bad_config');
  });

  it('mcp-launch discovers verified plugin roots in .cursor, .opencode, XDG_DATA_HOME, and new PLUGIN_ROOT vars', (t) => {
    const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'bus-launch-multi-')));
    t.after(() => fs.rmSync(base, { recursive: true, force: true }));
    const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
    const pin = computeRuntimePin(REPO_ROOT);
    const launchSrc = fs.readFileSync(path.join(REPO_ROOT, 'scripts', 'mcp-launch.cjs'), 'utf8');

    const stage = (dest) => {
      fs.mkdirSync(path.join(dest, 'scripts'), { recursive: true });
      fs.copyFileSync(path.join(REPO_ROOT, 'package.json'), path.join(dest, 'package.json'));
      fs.copyFileSync(path.join(REPO_ROOT, 'scripts', 'agent-bus'), path.join(dest, 'scripts', 'agent-bus'));
      fs.cpSync(path.join(REPO_ROOT, 'lib'), path.join(dest, 'lib'), { recursive: true });
    };
    const runLaunch = (extraEnv) => spawnSync(process.execPath, ['-e', launchSrc, pkg.version, pin], {
      input: '',
      encoding: 'utf8',
      env: { PATH: process.env.PATH, ...extraEnv },
    });

    const emptyHome = path.join(base, 'empty-home');
    fs.mkdirSync(emptyHome);

    // ~/.cursor/plugins/agent-bus
    const cursorHome = path.join(base, 'cursor-home');
    stage(path.join(cursorHome, '.cursor', 'plugins', 'agent-bus'));
    assert.equal(runLaunch({ HOME: cursorHome }).status, 0);

    // ~/.opencode/plugins/agent-bus
    const opencodeHome = path.join(base, 'opencode-home');
    stage(path.join(opencodeHome, '.opencode', 'plugins', 'agent-bus'));
    assert.equal(runLaunch({ HOME: opencodeHome }).status, 0);

    // $XDG_DATA_HOME/opencode/plugins/agent-bus
    const xdgData = path.join(base, 'xdg-data');
    stage(path.join(xdgData, 'opencode', 'plugins', 'agent-bus'));
    assert.equal(runLaunch({ HOME: emptyHome, XDG_DATA_HOME: xdgData }).status, 0);

    // Explicit CURSOR_PLUGIN_ROOT and OPENCODE_PLUGIN_ROOT
    const explicitCursor = path.join(base, 'explicit-cursor');
    stage(explicitCursor);
    assert.equal(runLaunch({ HOME: emptyHome, CURSOR_PLUGIN_ROOT: explicitCursor }).status, 0);
    assert.equal(runLaunch({ HOME: emptyHome, OPENCODE_PLUGIN_ROOT: explicitCursor }).status, 0);
  });
});
