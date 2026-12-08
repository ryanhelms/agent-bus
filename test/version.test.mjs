import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { createEnvelope, parseText, problems, toText } from '../lib/envelope.mjs';
import { pluginVersion, versionNote } from '../lib/version.mjs';

describe('plugin version', () => {
  it('is the install directory name (a 12-character commit)', () => {
    assert.equal(pluginVersion({ env: {}, root: '/x/cache/market/agent-bus/aa81e4dd50b3' }), 'aa81e4dd50b3');
  });

  it('is null for a checkout that is not an install', () => {
    assert.equal(pluginVersion({ env: {}, root: '/x/src/plugins/agent-bus' }), null);
  });

  it('AGENT_BUS_VERSION overrides it, lower case, 12 characters; a bad value is ignored', () => {
    assert.equal(pluginVersion({ env: { AGENT_BUS_VERSION: 'AA81E4DD50B3FFFF' }, root: '/x/agent-bus' }), 'aa81e4dd50b3');
    assert.equal(pluginVersion({ env: { AGENT_BUS_VERSION: 'v1.2.3' }, root: '/x/agent-bus' }), null);
  });

  it('a note only when both sides are known and differ; a prefix is the same version', () => {
    assert.equal(versionNote(null, 'aa81e4dd50b3'), null);
    assert.equal(versionNote('aa81e4dd50b3', null), null);
    assert.equal(versionNote('aa81e4d', 'aa81e4dd50b3'), null);
    assert.deepEqual(versionNote('16b6b42965f8', 'aa81e4dd50b3'), { sender: '16b6b42965f8', mine: 'aa81e4dd50b3', differs: true });
  });
});

describe('envelope v', () => {
  const base = { from: 'agent-a', to: 'agent-b', marker: 'PROGRESS', subject: 'PROJ-1', body: 'x' };

  it('is absent unless given, and checked when given', () => {
    assert.equal('v' in createEnvelope(base), false);
    assert.equal('v' in createEnvelope({ ...base, v: null }), false);
    assert.equal(createEnvelope({ ...base, v: 'aa81e4dd50b3' }).v, 'aa81e4dd50b3');
    assert.throws(() => createEnvelope({ ...base, v: '1.0.0' }), /v must be/);
    assert.deepEqual(problems({ ...createEnvelope(base), v: 'not hex' }).filter((p) => p.startsWith('v ')), ['v must be absent, null or a commit (7-40 lower-case hex)']);
  });

  it('rides in bus-meta and survives the text round trip; an older envelope without it still parses', () => {
    const e = createEnvelope({ ...base, v: 'aa81e4dd50b3' });
    assert.match(toText(e), /"v":"aa81e4dd50b3"/);
    assert.equal(parseText(toText(e)).v, 'aa81e4dd50b3');
    const old = createEnvelope(base);
    assert.doesNotMatch(toText(old), /"v":/);
    assert.equal('v' in parseText(toText(old)), false);
  });
});

describe('version on the wire (CLI, local adapter)', () => {
  const BIN = path.join(import.meta.dirname, '..', 'scripts', 'agent-bus');
  let dir;
  beforeEach(() => { dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agent-bus-ver-'))); fs.mkdirSync(path.join(dir, 'work')); });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));
  const as = (agent, version) => (args) => {
    const env = { PATH: process.env.PATH, HOME: dir, AGENT_BUS_CONFIG: path.join(dir, 'config.json'), AGENT_BUS_ROOT: path.join(dir, 'root'), AGENT_BUS_NO_PROJECT_CONFIG: '1', AGENT_BUS_AGENT: agent, ...(version ? { AGENT_BUS_VERSION: version } : {}) };
    const r = spawnSync(process.execPath, [BIN, ...args], { env, cwd: path.join(dir, 'work'), encoding: 'utf8' });
    return { code: r.status, out: r.stdout, err: r.stderr };
  };

  it('a different version is a warning on inbox, never a refusal', () => {
    assert.equal(as('agent-a', '16b6b42965f8')(['send', 'agent-b', 'PROGRESS', 'PROJ-1', 'hi']).code, 0);
    const r = as('agent-b', 'aa81e4dd50b3')(['inbox', '--json']);
    assert.equal(r.code, 0);
    const [m] = JSON.parse(r.out);
    assert.equal(m.v, '16b6b42965f8');
    assert.deepEqual(m.version, { sender: '16b6b42965f8', mine: 'aa81e4dd50b3', differs: true });
    assert.match(r.err, /warning: 1 message\(s\) from a different plugin version than yours \(aa81e4dd50b3\): agent-a 16b6b42965f8/);
    assert.match(as('agent-b', 'aa81e4dd50b3')(['inbox']).out, /v=16b6b42965f8 \(yours aa81e4dd50b3: plugin versions differ\)/);
  });

  it('the same version, or none on either side, gives no warning', () => {
    as('agent-a', 'aa81e4dd50b3')(['send', 'agent-b', 'PROGRESS', 'PROJ-1', 'one']);
    as('agent-a')(['send', 'agent-b', 'PROGRESS', 'PROJ-1', 'two']);
    const r = as('agent-b', 'aa81e4dd50b3')(['inbox', '--json']);
    assert.doesNotMatch(r.err, /warning/);
    const msgs = JSON.parse(r.out);
    assert.deepEqual(msgs.map((m) => m.version), [null, null]);
    assert.equal('v' in msgs[1], false);
    assert.doesNotMatch(as('agent-b')(['inbox']).err, /warning/);
  });

  it('status shows the version of this copy', () => {
    assert.match(as('agent-a', 'aa81e4dd50b3')(['status']).out, /version: {3}aa81e4dd50b3/);
    assert.match(as('agent-a')(['status']).out, /version: {3}\(not an installed copy: none sent\)/);
  });
});
