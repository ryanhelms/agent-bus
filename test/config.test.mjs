import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { loadConfig } from '../lib/config.mjs';

let dir;
beforeEach(() => { dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agent-bus-cfg-'))); });
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));
const put = (rel, obj) => { const f = path.join(dir, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, JSON.stringify(obj)); return f; };
const env = (extra = {}) => ({ AGENT_BUS_CONFIG: path.join(dir, 'user', 'config.json'), HOME: dir, ...extra });

describe('config', () => {
  it('works with no file at all: built-in defaults, state under the user state dir', () => {
    const { config, sources } = loadConfig({ cwd: dir, env: { AGENT_BUS_CONFIG: path.join(dir, 'none.json'), HOME: dir, XDG_STATE_HOME: path.join(dir, 'state') } });
    assert.deepEqual(sources, []);
    assert.equal(config.agent, null);
    assert.equal(config.root, path.join(dir, 'state', 'agent-bus'));
    assert.equal(config.record.queue_dir, path.join(dir, 'state', 'agent-bus', 'records'));
    assert.deepEqual(config.routes, ['local']);
  });

  it('layers: defaults, the user file, project files (outermost first), then the environment', () => {
    put('user/config.json', { agent: 'user-agent', limits: { max_body_bytes: 100 }, rooms: { max_open: 3 } });
    put('proj/.agent-bus.json', { agent: 'outer', rooms: { max_open: 5 } });
    put('proj/sub/.agent-bus.json', { agent: 'inner' });
    const cwd = path.join(dir, 'proj', 'sub', 'deep');
    fs.mkdirSync(cwd, { recursive: true });
    const { config, sources } = loadConfig({ cwd, env: env() });
    assert.equal(config.agent, 'inner');
    assert.equal(config.rooms.max_open, 5);
    assert.equal(config.rooms.private_by_default, true, 'unset keys keep their defaults');
    assert.equal(config.limits.max_body_bytes, 100);
    assert.equal(sources.length, 3);
    assert.equal(loadConfig({ cwd, env: env({ AGENT_BUS_AGENT: 'from-env' }) }).config.agent, 'from-env');
  });

  it('can ignore project files', () => {
    put('proj/.agent-bus.json', { agent: 'inner' });
    assert.equal(loadConfig({ cwd: path.join(dir, 'proj'), env: env({ AGENT_BUS_NO_PROJECT_CONFIG: '1' }) }).config.agent, null);
  });

  it('resolves relative paths against the file that names them', () => {
    put('proj/.agent-bus.json', { root: './state', record: { queue_dir: 'q' } });
    const { config } = loadConfig({ cwd: path.join(dir, 'proj'), env: env() });
    assert.equal(config.root, path.join(dir, 'proj', 'state'));
    assert.equal(config.record.queue_dir, path.join(dir, 'proj', 'q'));
  });

  it('reads the registry from a registry.json beside the user file, and inline entries win', () => {
    put('user/registry.json', { agents: { 'agent-a': { may_send: '*' }, 'agent-b': { may_send: ['ACK'] } }, roles: { lead: 'agent-a' } });
    put('user/config.json', { registry: { agents: { 'agent-b': { may_send: ['ACK', 'PROGRESS'] } } } });
    const { config } = loadConfig({ cwd: dir, env: env() });
    assert.deepEqual(config.registry.agents['agent-b'].may_send, ['ACK', 'PROGRESS']);
    assert.equal(config.registry.roles.lead, 'agent-a');
  });

  it('says what is wrong with a bad file', () => {
    fs.mkdirSync(path.join(dir, 'user'));
    fs.writeFileSync(path.join(dir, 'user', 'config.json'), '{oops');
    assert.throws(() => loadConfig({ cwd: dir, env: env() }), (e) => e.code === 'bad_config' && /not valid/.test(e.message));
    put('user/config.json', { agent: 'has space' });
    assert.throws(() => loadConfig({ cwd: dir, env: env() }), /not a valid agent id/);
    put('user/config.json', { routes: ['nowhere'] });
    assert.throws(() => loadConfig({ cwd: dir, env: env() }), /no entry under adapters/);
  });
});
