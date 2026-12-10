import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { cliRegistry, run as runCli } from '../lib/cli.mjs';
import { DoctorRegistry, createDefaultDoctorRegistry, runDoctor } from '../lib/doctor.mjs';
import { FileExtensionStore } from '../lib/extensions/host.mjs';
import { FakeAdapter, FakeHub } from '../lib/testing/index.mjs';

let dir;
beforeEach(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agent-bus-doc-plug-')));
  fs.mkdirSync(path.join(dir, 'work'));
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

const put = (rel, obj) => {
  const file = path.join(dir, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof obj === 'string' ? obj : JSON.stringify(obj));
  return file;
};
const mkEnv = (extra = {}) => ({
  AGENT_BUS_CONFIG: path.join(dir, 'user', 'config.json'),
  AGENT_BUS_ROOT: path.join(dir, 'root'),
  HOME: dir,
  ...extra,
});
const by = (report, id) => report.checks.find((c) => c.id === id);

const GOOD_REGISTRY = {
  agents: { 'agent-a': { kind: 'agent', may_send: '*' }, 'agent-b': { kind: 'agent', may_send: '*' } },
  roles: { coordinator: 'agent-b' },
};

describe('DoctorRegistry & pluggable adapter/custom checks', () => {
  it('supports register, unregister, list by category, immutable extend, and extraChecks in runDoctor', async () => {
    const base = createDefaultDoctorRegistry();
    assert.ok(base.has('mailbox'));
    assert.ok(base.has('extensions'));
    assert.ok(base.has('protocol'));
    assert.ok(base.has('identity'));
    assert.ok(base.has('enroll-auto'));
    assert.equal(base.list('extensions').length, 1);

    const extended = base.extend([
      { name: 'custom-ok', category: 'custom', run: () => ({ level: 'ok', id: 'custom.ok', text: 'all good' }) },
    ]);
    assert.equal(base.has('custom-ok'), false, 'extend must not mutate parent registry');
    assert.equal(extended.has('custom-ok'), true);
    assert.equal(extended.unregister('custom-ok'), true);
    assert.equal(extended.has('custom-ok'), false);

    put('user/config.json', {
      agent: 'agent-a',
      registry: GOOD_REGISTRY,
      enroll: { default_may_send: ['ACK', 'ANSWER', 'QUESTION', 'PROGRESS'] },
    });

    const report = await runDoctor({
      cwd: path.join(dir, 'work'),
      env: mkEnv(),
      offline: true,
      extraChecks: [
        { name: 'plugin-skip', category: 'custom', run: () => ({ level: 'skip', id: 'plugin.skipped' }) },
        { name: 'plugin-warn', category: 'custom', run: () => ({ level: 'warn', id: 'plugin.warn', text: 'custom warning', fix: 'fix custom' }) },
        { name: 'plugin-boom', category: 'custom', run: () => { throw new Error('check exploded'); } },
      ],
    });
    assert.equal(by(report, 'plugin.skipped'), undefined);
    assert.equal(by(report, 'plugin.warn').level, 'warn');
    assert.equal(by(report, 'doctor.plugin-boom').level, 'fail');
    assert.equal(report.exit, 1);
  });

  it('invokes adapter.doctorChecks() and respects adapter.capabilities().network for --read --offline', async () => {
    put('user/config.json', {
      agent: 'agent-a',
      routes: ['local'],
      registry: GOOD_REGISTRY,
      enroll: { default_may_send: ['ACK', 'ANSWER', 'QUESTION', 'PROGRESS'] },
    });

    const hub = new FakeHub();
    const customLocal = new FakeAdapter({ hub, agent: 'agent-a', name: 'local' });
    const origCaps = customLocal.capabilities.bind(customLocal);
    customLocal.capabilities = () => ({ ...origCaps(), network: false });
    customLocal.doctorChecks = async () => [
      { level: 'ok', id: 'adapter.local.custom', text: 'adapter plugin check ok' },
    ];

    const { createContext } = await import('../lib/context.mjs');
    const report = await runDoctor({
      cwd: path.join(dir, 'work'),
      env: mkEnv(),
      offline: true,
      read: true,
      wire: (opts) => createContext({ ...opts, adapters: new Map([['local', customLocal]]) }),
    });
    assert.equal(by(report, 'adapter.local.custom').level, 'ok');
    assert.equal(by(report, 'inbox.read').level, 'ok', 'network: false adapter still runs --read while offline');

    // Flip capability to network: true -> offline skips inbox.read without inspecting type name!
    customLocal.capabilities = () => ({ ...origCaps(), network: true });
    const offlineNet = await runDoctor({
      cwd: path.join(dir, 'work'),
      env: mkEnv(),
      offline: true,
      read: true,
      wire: (opts) => createContext({ ...opts, adapters: new Map([['local', customLocal]]) }),
    });
    assert.equal(by(offlineNet, 'inbox.read'), undefined);
  });
});

describe('new built-in doctor categories & domain-neutral records wording', () => {
  it('checks extensions backbone binding, pause state, and remains read-only', async () => {
    const tapPath = path.join(dir, 'tap.ndjson');
    put('user/config.json', {
      agent: 'agent-a',
      registry: GOOD_REGISTRY,
      enroll: { default_may_send: ['ACK', 'ANSWER', 'QUESTION', 'PROGRESS'] },
      extensions: {
        audit: { type: 'wiretap', mode: 'tap', path: tapPath },
      },
    });

    const r1 = await runDoctor({ cwd: path.join(dir, 'work'), env: mkEnv(), offline: true });
    assert.equal(by(r1, 'extensions.backbone').level, 'warn');
    assert.equal(by(r1, 'extensions.health').level, 'ok');
    assert.equal(fs.existsSync(path.join(dir, 'root')), false, 'extensions doctor check must remain read-only');

    // Mark extension paused in state dir and re-run
    const store = new FileExtensionStore(path.join(dir, 'root', 'state'));
    await store.setPaused('audit', true);
    const r2 = await runDoctor({ cwd: path.join(dir, 'work'), env: mkEnv(), offline: true });
    assert.equal(by(r2, 'extension.audit.paused').level, 'warn');
  });

  it('checks protocol keys, permissions, and registry directory', async () => {
    const pub = put('keys/public.pem', 'PUBLIC');
    const sign = put('keys/signing.pem', 'PRIVATE');
    fs.chmodSync(sign, 0o644);
    const regDir = path.join(dir, 'proto-reg');
    fs.mkdirSync(regDir);

    put('user/config.json', {
      agent: 'agent-a',
      registry: GOOD_REGISTRY,
      enroll: { default_may_send: ['ACK', 'ANSWER', 'QUESTION', 'PROGRESS'] },
      protocol: {
        registry: { type: 'filesystem', directory: regDir },
        public_key_file: pub,
        signing_key_file: sign,
      },
    });

    const badMode = await runDoctor({ cwd: path.join(dir, 'work'), env: mkEnv(), offline: true });
    assert.equal(by(badMode, 'protocol.public_key_file').level, 'ok');
    assert.equal(by(badMode, 'protocol.signing_key_file').level, 'fail');
    assert.match(by(badMode, 'protocol.signing_key_file').fix, /chmod 600/);
    assert.equal(by(badMode, 'protocol.registry').level, 'ok');

    fs.chmodSync(sign, 0o600);
    const goodMode = await runDoctor({ cwd: path.join(dir, 'work'), env: mkEnv(), offline: true });
    assert.equal(by(goodMode, 'protocol.signing_key_file').level, 'ok');
  });

  it('checks identity directory accessibility and enrollment auto_approve expiration/pause state', async () => {
    const missingIdDir = path.join(dir, 'missing-identities');
    put('user/config.json', {
      agent: 'agent-a',
      registry: {
        ...GOOD_REGISTRY,
        auto_approve: [
          {
            agent: 'worker-*',
            identity: [{ source: 'github', id: 'alice' }],
            adapters: ['local'],
            expires: '2026-01-01',
          },
        ],
      },
      identity: { directory: missingIdDir },
      enroll: { default_may_send: ['ACK', 'ANSWER', 'QUESTION', 'PROGRESS'] },
    });

    const r1 = await runDoctor({
      cwd: path.join(dir, 'work'),
      env: mkEnv({ AGENT_BUS_ENROLL_AUTO: 'off' }),
      offline: true,
      now: () => new Date('2026-06-01T00:00:00Z'),
    });
    assert.equal(by(r1, 'identity.directory').level, 'fail');
    assert.equal(by(r1, 'enroll.auto.paused').level, 'warn');
    assert.equal(by(r1, 'enroll.auto.expired').level, 'warn');

    fs.mkdirSync(missingIdDir);
    const r2 = await runDoctor({
      cwd: path.join(dir, 'work'),
      env: mkEnv(),
      offline: true,
      now: () => new Date('2025-12-01T00:00:00Z'),
    });
    assert.equal(by(r2, 'identity.directory').level, 'ok');
    assert.equal(by(r2, 'enroll.auto.rules').level, 'ok');
  });

  it('uses domain-neutral wording for stale pending records', async () => {
    put('user/config.json', {
      agent: 'agent-a',
      registry: GOOD_REGISTRY,
      enroll: { default_may_send: ['ACK', 'ANSWER', 'QUESTION', 'PROGRESS'] },
    });
    const pendingDir = path.join(dir, 'root', 'records', 'pending');
    fs.mkdirSync(pendingDir, { recursive: true });
    fs.writeFileSync(
      path.join(pendingDir, 'rec1.json'),
      JSON.stringify({ id: 'rec1', created_at: '2026-12-08T00:00:00.000Z', status: 'pending', attempts: 0, history: [] }),
    );
    const r = await runDoctor({
      cwd: path.join(dir, 'work'),
      env: mkEnv(),
      offline: true,
      now: () => new Date('2026-12-08T01:00:00Z'),
    });
    assert.equal(by(r, 'records.stale').level, 'warn');
    assert.match(by(r, 'records.stale').text, /flushed to the external record tracker/);
    assert.doesNotMatch(by(r, 'records.stale').text, /Jira/);
  });
});

describe('CLI CommandRegistry, focused per-command --help, --ref-id alias, and markdown protocol source', () => {
  const capture = () => {
    let out = '';
    let err = '';
    return {
      io: { out: (s) => { out += s; }, err: (s) => { err += s; } },
      get out() { return out; },
      get err() { return err; },
    };
  };

  it('prints focused per-command help instead of dumping every command and supports registry extensions', async () => {
    const c1 = capture();
    const code1 = await runCli(['doctor', '--help'], { io: c1.io });
    assert.equal(code1, 0);
    assert.match(c1.out, /^agent-bus doctor — /);
    assert.doesNotMatch(c1.out, /enroll auto-rule-template/);

    const c2 = capture();
    const code2 = await runCli(['help', 'room'], { io: c2.io });
    assert.equal(code2, 0);
    assert.match(c2.out, /^agent-bus room — /);

    const customReg = cliRegistry.extend([
      {
        name: 'ping-custom',
        summary: 'Custom plugin CLI command',
        usage: ['ping-custom [msg]'],
        requires: { config: false, identity: 'none', context: false },
        run({ args, out }) {
          out(`pong:${args[0] ?? 'ok'}`);
          return 0;
        },
      },
    ]);
    const c3 = capture();
    const code3 = await runCli(['ping-custom', 'hello'], { io: c3.io, registry: customReg });
    assert.equal(code3, 0);
    assert.equal(c3.out.trim(), 'pong:hello');
  });

  it('accepts domain-neutral --ref-id alias alongside --jira and compiles markdown protocol sources', async () => {
    put('user/config.json', { agent: 'agent-a', registry: { agents: {}, roles: {} } });
    const cSend = capture();
    const sendCode = await runCli(
      ['send', 'agent-b', 'ACK', 'PROJ-1', 'done', '--key', 'PROJ-1', '--state', 'ready', '--ref-id', '4242', '--json'],
      { cwd: path.join(dir, 'work'), env: mkEnv(), io: cSend.io },
    );
    assert.equal(sendCode, 0, cSend.err);
    const sent = JSON.parse(cSend.out);
    assert.match(sent.envelope.body, /jira=4242/);

    const mdFile = put('work/protocol.md', '# Team Protocol\n\nFollow the team rules.\n\n## Agent Bus rules\n\n```json\n{"rules":{"HANDOFF":{"required":["body"],"needs":"ack"}}}\n```\n');
    const cComp = capture();
    const compCode = await runCli(
      ['protocol', 'compile', '--source', 'markdown', '--title', 'Team Protocol', '--in', mdFile, '--json'],
      { cwd: path.join(dir, 'work'), env: mkEnv(), io: cComp.io },
    );
    assert.equal(compCode, 0, cComp.err);
    const compiled = JSON.parse(cComp.out);
    assert.equal(compiled.valid, true);
    assert.equal(compiled.source.type, 'markdown');
    assert.equal(compiled.rule_count, 1);
  });
});
