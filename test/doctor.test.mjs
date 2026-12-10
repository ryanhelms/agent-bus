import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { formatReport, runDoctor } from '../lib/doctor.mjs';
import { SlackAdapter } from '../lib/adapters/slack.mjs';
import { FakeSlack } from './helpers/fake-slack.mjs';

const BIN = path.join(import.meta.dirname, '..', 'scripts', 'agent-bus');
// Made-up credentials, assembled at run time so no file in the repository contains a token-shaped string.
const BOT = ['xo', 'xb-', '1111111111-2222222222-', 'abcdefABCDEF1234567890'].join('');
const APP = ['xa', 'pp-1-A0APP00001-', '3333333333-', 'abcdef0123456789abcdef'].join('');

let dir;
beforeEach(() => { dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agent-bus-doc-'))); fs.mkdirSync(path.join(dir, 'work')); });
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));
const put = (rel, obj) => { const f = path.join(dir, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, JSON.stringify(obj)); return f; };
const env = (extra = {}) => ({ AGENT_BUS_CONFIG: path.join(dir, 'user', 'config.json'), AGENT_BUS_ROOT: path.join(dir, 'root'), HOME: dir, ...extra });
const doctor = (over = {}) => runDoctor({ cwd: path.join(dir, 'work'), env: env(over.env), offline: true, ...over, ...(over.env ? { env: env(over.env) } : {}) });
const by = (r, id) => r.checks.find((c) => c.id === id);

const GOOD_REGISTRY = {
  agents: { 'agent-a': { kind: 'agent', may_send: ['ACK', 'ANSWER', 'QUESTION', 'PROGRESS'] }, 'agent-b': { kind: 'agent', may_send: '*' } },
  roles: { coordinator: 'agent-b' },
};

describe('doctor', () => {
  it('a machine with no identity fails with one fix line, and exits 1', async () => {
    const r = await doctor();
    assert.equal(r.exit, 1);
    assert.equal(by(r, 'agent').level, 'fail');
    assert.match(by(r, 'agent').fix, /AGENT_BUS_AGENT/);
  });

  it('supports open local multi-harness mode without false agent failure while keeping closed registries strict', async () => {
    put('user/config.json', { agent: null });
    const root = path.join(dir, 'root');
    // Unregistered harness session in open registry -> ok (no fail on agent) and strictly read-only.
    const harness = await doctor({ env: { ANTIGRAVITY_CONVERSATION_ID: 'conv-doc-1' } });
    assert.equal(by(harness, 'agent').level, 'ok');
    assert.match(by(harness, 'agent').text, /open local multi-harness mode/);
    assert.equal(harness.exit, 4); // only open-registry/coordinator warnings, zero failures
    assert.equal(fs.existsSync(root), false, 'doctor must remain read-only');

    // Registered session binding in open registry -> detects exact session address read-only and supports --read.
    const ensured = spawnSync(process.execPath, [BIN, 'identity', 'ensure', '--json'], {
      env: { PATH: process.env.PATH, ...env({ ANTIGRAVITY_CONVERSATION_ID: 'conv-doc-1' }) },
      cwd: path.join(dir, 'work'),
      encoding: 'utf8',
    });
    assert.equal(ensured.status, 0, ensured.stderr);
    const sessionAddr = JSON.parse(ensured.stdout).address;
    const withBinding = await doctor({ env: { ANTIGRAVITY_CONVERSATION_ID: 'conv-doc-1' }, read: true });
    assert.equal(by(withBinding, 'agent').level, 'ok');
    assert.ok(by(withBinding, 'agent').text.includes(sessionAddr));
    assert.equal(by(withBinding, 'inbox.read').level, 'ok');
    assert.equal(withBinding.exit, 4);

    // Closed registry with agent: null STILL fails even when running inside a harness.
    put('user/config.json', { agent: null, registry: GOOD_REGISTRY });
    const closed = await doctor({ env: { ANTIGRAVITY_CONVERSATION_ID: 'conv-doc-1' } });
    assert.equal(by(closed, 'agent').level, 'fail');
    assert.equal(closed.exit, 1);
  });

  it('a sound local setup is all ok and exits 0', async () => {
    put('user/config.json', { agent: 'agent-a', registry: GOOD_REGISTRY, enroll: { default_may_send: ['ACK', 'ANSWER', 'QUESTION', 'PROGRESS'] } });
    const r = await doctor();
    assert.deepEqual(r.checks.filter((c) => c.level !== 'ok'), []);
    assert.equal(r.exit, 0);
  });

  it('a bad config file is a failure that names the file, not a crash', async () => {
    fs.mkdirSync(path.join(dir, 'user'));
    fs.writeFileSync(path.join(dir, 'user', 'config.json'), '{oops');
    const r = await doctor();
    assert.equal(r.exit, 1);
    assert.match(by(r, 'config.parse').text, /config\.json/);
  });

  it('an agent missing from a closed registry fails; a missing marker only warns', async () => {
    put('user/config.json', { agent: 'agent-c', registry: GOOD_REGISTRY });
    assert.equal(by(await doctor(), 'registry.self').level, 'fail');
    put('user/config.json', { agent: 'agent-a', registry: { ...GOOD_REGISTRY, agents: { ...GOOD_REGISTRY.agents, 'agent-a': { kind: 'agent', may_send: ['ACK', 'QUESTION', 'PROGRESS'] } } } });
    const r = await doctor();
    assert.equal(by(r, 'registry.may_send').level, 'warn');
    assert.match(by(r, 'registry.may_send').text, /ANSWER/);
    assert.match(by(r, 'registry.may_send').fix, /ANSWER/);
    assert.equal(r.exit, 4, 'warnings only');
  });

  it('warns when new enrollments could not send a marker, and when a role names an unknown agent', async () => {
    put('user/config.json', { agent: 'agent-a', registry: { ...GOOD_REGISTRY, roles: { coordinator: 'nobody' } }, enroll: { default_may_send: ['ACK'] } });
    const r = await doctor();
    assert.match(by(r, 'enroll.default_may_send').text, /ANSWER, QUESTION, PROGRESS/);
    assert.equal(by(r, 'roles.coordinator').level, 'fail');
    assert.equal(r.exit, 1);
  });

  it('warns about identity and policy keys in a project file, naming the keys and never the values', async () => {
    put('user/config.json', { agent: 'agent-a', registry: GOOD_REGISTRY });
    put('work/.agent-bus.json', { registry: { roles: { coordinator: 'mallory-secret-name' } }, adapters: { slack: { users: { attacker: 'U0ATTACKER1' }, channel: 'x' } }, gate_markers: [] });
    const r = await doctor();
    const c = by(r, 'config.project');
    assert.equal(c.level, 'warn');
    assert.match(c.text, /adapters\.slack\.channel, adapters\.slack\.users, gate_markers, registry|registry|gate_markers/);
    for (const k of ['registry', 'gate_markers', 'adapters.slack.users']) assert.ok(c.text.includes(k), k);
    assert.ok(!c.text.includes('mallory-secret-name') && !formatReport(r).includes('U0ATTACKER1'), 'values are never printed');
  });

  it('a Slack person with no registry entry is flagged (their messages would be refused)', async () => {
    put('user/config.json', { agent: 'agent-a', routes: ['slack'], registry: { ...GOOD_REGISTRY, agents: { ...GOOD_REGISTRY.agents, 'person-a': { kind: 'person', may_send: '*' } } }, adapters: { slack: { type: 'slack', channel: 'agent-bus', users: { 'person-a': 'U0USERAAAA1', 'person-b': 'U0USERBBBB1' } } } });
    const r = await doctor({ env: { SLACK_BOT_TOKEN: BOT } });
    const c = by(r, 'adapter.slack.users');
    assert.equal(c.level, 'warn');
    assert.match(c.text, /^person-b can write as a person/);
    assert.ok(!formatReport(r).includes('U0USERBBBB1'), 'Slack user ids are not printed');
  });

  it('reports a credential as present or missing, never its value or its length', async () => {
    put('user/config.json', { agent: 'agent-a', routes: ['slack'], registry: GOOD_REGISTRY, adapters: { slack: { type: 'slack', channel: 'agent-bus' } } });
    const missing = await doctor();
    assert.equal(by(missing, 'credential.slack.SLACK_BOT_TOKEN').level, 'fail');
    assert.equal(by(missing, 'credential.slack.SLACK_APP_TOKEN').level, 'warn', 'the app token is optional');
    assert.match(by(missing, 'credential.slack.SLACK_BOT_TOKEN').text, /missing/);
    const now = () => new Date('2026-12-08T00:00:00Z');
    const present = await doctor({ now, env: { SLACK_BOT_TOKEN: BOT, SLACK_APP_TOKEN: APP } });
    assert.equal(by(present, 'credential.slack.SLACK_BOT_TOKEN').level, 'ok');
    const out = JSON.stringify(present) + formatReport(present);
    assert.ok(!out.includes(BOT) && !out.includes(APP));
    const changed = await doctor({ now, env: { SLACK_BOT_TOKEN: BOT + 'xyz', SLACK_APP_TOKEN: APP + 'abcdef' } });
    assert.deepEqual(changed, present, 'changing both credential lengths must yield an identical report');
    assert.match(out, /SLACK_BOT_TOKEN: present/);
  });

  it('warns about a record that waited too long', async () => {
    put('user/config.json', { agent: 'agent-a', registry: GOOD_REGISTRY, enroll: { default_may_send: ['ACK', 'ANSWER', 'QUESTION', 'PROGRESS'] } });
    const rec = path.join(dir, 'root', 'records', 'pending');
    fs.mkdirSync(rec, { recursive: true });
    fs.writeFileSync(path.join(rec, 'a1b2c3d4.json'), JSON.stringify({ id: 'a1b2c3d4', created_at: '2026-12-08T00:00:00.000Z', status: 'pending', attempts: 0, history: [] }));
    const r = await doctor({ now: () => new Date('2026-12-08T01:00:00Z') });
    assert.equal(by(r, 'records.stale').level, 'warn');
    assert.match(by(r, 'records.stale').fix, /flush-records|records next/);
  });

  it('online: checks Slack with its latency and times one inbox read, then never writes a file of its own', async () => {
    const fake = await new FakeSlack({ botToken: BOT, appToken: APP }).start();
    fake.addChannel({ name: 'agent-bus' });
    try {
      put('user/config.json', { agent: 'agent-a', routes: ['slack'], registry: GOOD_REGISTRY, adapters: { slack: { type: 'slack', channel: 'agent-bus', api_base: fake.apiBase, min_interval_ms: 0 } } });
      const before = fs.readdirSync(path.join(dir, 'user')).sort();
      const r = await runDoctor({ cwd: path.join(dir, 'work'), env: env({ SLACK_BOT_TOKEN: BOT, SLACK_APP_TOKEN: APP }), offline: false });
      assert.match(by(r, 'health.slack').text, /answered in \d+ ms/);
      assert.equal(by(r, 'inbox.read'), undefined, 'no inbox read unless --read');
      assert.ok(!fake.requests.some((q) => /conversations\./.test(q.method)), 'default doctor makes only the auth check');
      const r2 = await runDoctor({ cwd: path.join(dir, 'work'), env: env({ SLACK_BOT_TOKEN: BOT, SLACK_APP_TOKEN: APP }), offline: false, read: true });
      assert.match(by(r2, 'inbox.read').text, /took \d+ ms/);
      assert.deepEqual(fs.readdirSync(path.join(dir, 'user')).sort(), before, 'doctor wrote no config');
      assert.ok(!JSON.stringify(r).includes(BOT));
    } finally {
      await fake.stop();
    }
  });

  it('online: a bad token is a failed health check with a fix line, and no token in the report', async () => {
    const fake = await new FakeSlack({ botToken: BOT, appToken: APP }).start();
    fake.addChannel({ name: 'agent-bus' });
    try {
      put('user/config.json', { agent: 'agent-a', routes: ['slack'], registry: GOOD_REGISTRY, adapters: { slack: { type: 'slack', channel: 'agent-bus', api_base: fake.apiBase, min_interval_ms: 0 } } });
      const wrong = ['xo', 'xb-', '9999999999-8888888888-', 'zzzzzzZZZZZZ9999999999'].join('');
      const r = await runDoctor({ cwd: path.join(dir, 'work'), env: env({ SLACK_BOT_TOKEN: wrong }), offline: false });
      assert.equal(by(r, 'health.slack').level, 'fail');
      assert.ok(by(r, 'health.slack').fix);
      assert.ok(!JSON.stringify(r).includes(wrong));
      assert.equal(r.exit, 1);
    } finally {
      await fake.stop();
    }
  });
});

describe('doctor through the command line', () => {
  const run = (args, extra = {}) => {
    const r = spawnSync(process.execPath, [BIN, ...args], { env: { PATH: process.env.PATH, ...env(extra) }, cwd: path.join(dir, 'work'), encoding: 'utf8' });
    return { code: r.status, out: r.stdout, err: r.stderr };
  };
  it('prints a line per check with its fix and exits with the level', () => {
    const r = run(['doctor', '--offline']);
    assert.equal(r.code, 1);
    assert.match(r.out, /FAIL {2}agent: no agent identity\n {8}fix: set AGENT_BUS_AGENT/);
  });
  it('--json prints the checks and the exit code', () => {
    put('user/config.json', { agent: 'agent-a', registry: GOOD_REGISTRY });
    const r = run(['doctor', '--offline', '--json']);
    const j = JSON.parse(r.out);
    assert.ok(Array.isArray(j.checks));
    assert.equal(j.exit, r.code);
  });
  it('loads and reports a named trusted profile via --profile', () => {
    put('user/config.json', { agent: null, registry: GOOD_REGISTRY });
    put('user/profiles/team.json', { agent: 'agent-b' });
    const r = run(['--profile', 'team', 'doctor', '--offline', '--json']);
    const j = JSON.parse(r.out);
    assert.equal(j.exit, 0);
    assert.match(j.checks.find((c) => c.id === 'config.files').text, /profile team/);
    assert.match(j.checks.find((c) => c.id === 'agent').text, /agent-b/);
  });
});

describe('doctor is read-only', () => {
  const tree = (d) => (fs.existsSync(d) ? fs.readdirSync(d, { recursive: true }).sort() : null);
  const cfg = (agents) => put('user/config.json', { agent: 'agent-b', registry: { agents, roles: { coordinator: 'agent-b' } } });
  const sendAs = (agent, args) => spawnSync(process.execPath, [BIN, ...args], { env: { PATH: process.env.PATH, ...env({ AGENT_BUS_AGENT: agent }) }, cwd: path.join(dir, 'work'), encoding: 'utf8' });

  it('creates no state or any other directory, even when the root does not exist', async () => {
    put('user/config.json', { agent: 'agent-a', registry: GOOD_REGISTRY });
    const root = path.join(dir, 'root');
    assert.equal(fs.existsSync(root), false);
    await doctor();
    await doctor({ read: true });
    assert.equal(fs.existsSync(root), false, 'doctor must not create the state root');
  });

  it('a read marks no message handled, even one from an unlisted sender', async () => {
    cfg({ zed: { may_send: '*' }, 'agent-b': { may_send: '*' } });
    assert.equal(sendAs('zed', ['send', 'agent-b', 'QUESTION', 'hello', 'x']).status, 0);
    cfg({ 'agent-b': { may_send: '*' } }); // zed is not in the registry any more: a normal read rejects and marks it handled
    const before = tree(path.join(dir, 'root'));
    const r = await doctor({ read: true });
    assert.match(by(r, 'inbox.read').text, /took \d+ ms/);
    assert.deepEqual(tree(path.join(dir, 'root')), before, 'doctor changed nothing under the root');
    assert.ok(!fs.existsSync(path.join(dir, 'root', 'state', 'handled')) || fs.readdirSync(path.join(dir, 'root', 'state', 'handled')).length === 0);
  });

  it('--read counts unhandled messages that sit below the floor, and says how to read them', async () => {
    cfg({ 'agent-a': { may_send: '*' }, 'agent-b': { may_send: '*' } });
    assert.equal(sendAs('agent-a', ['send', 'agent-b', 'QUESTION', 'hello', 'x']).status, 0);
    const clean = await doctor({ read: true });
    assert.equal(by(clean, 'inbox.below_floor').level, 'ok');
    const floors = path.join(dir, 'root', 'state', 'floors', 'agent-b');
    fs.mkdirSync(floors, { recursive: true });
    fs.writeFileSync(path.join(floors, 'local'), '999999999999\nepoch=2\n'); // a floor past a message nobody handled
    const r = await doctor({ read: true });
    const c = by(r, 'inbox.below_floor');
    assert.equal(c.level, 'warn');
    assert.match(c.text, /1 unhandled message/);
    assert.match(c.fix, /inbox --unhandled/);
    assert.equal(fs.readdirSync(path.join(dir, 'root', 'state')).includes('handled') ? fs.readdirSync(path.join(dir, 'root', 'state', 'handled')).length : 0, 0, 'still read-only');
  });

  it('honours --agent over the configuration', async () => {
    put('user/config.json', { agent: 'agent-a', registry: GOOD_REGISTRY });
    const r = await runDoctor({ cwd: path.join(dir, 'work'), env: env(), offline: true, agent: 'agent-b' });
    assert.match(by(r, 'agent').text, /agent-b/);
    const cli = spawnSync(process.execPath, [BIN, 'doctor', '--offline', '--json', '--agent', 'agent-b'], { env: { PATH: process.env.PATH, ...env() }, cwd: path.join(dir, 'work'), encoding: 'utf8' });
    assert.match(JSON.parse(cli.stdout).checks.find((c) => c.id === 'agent').text, /agent-b/);
  });
});

describe('credentialStatus', () => {
  it('says only set or missing, never a length', () => {
    const a = new SlackAdapter({ agent: 'agent-a', env: { SLACK_BOT_TOKEN: BOT } });
    assert.deepEqual(a.credentialStatus(), { SLACK_BOT_TOKEN: 'set', SLACK_APP_TOKEN: 'missing' });
  });
});

