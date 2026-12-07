import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { EnvStore, FileStore, KeychainStore, credentialDir, insideRepo, openStore } from '../lib/enroll-store.mjs';

const SENTINEL = ['store-', 'sentinel-', '0004'].join('');
const dirs = [];
const tmp = () => { const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agent-bus-store-'))); dirs.push(d); return d; };
afterEach(() => { while (dirs.length) fs.rmSync(dirs.pop(), { recursive: true, force: true }); });

describe('credential stores', () => {
  it('the file store keeps one private file per key, 0600 in a 0700 directory, and deletes', () => {
    const dir = path.join(tmp(), 'creds');
    const s = new FileStore({ dir });
    s.set('teams/TEAMS_SECRET', SENTINEL);
    assert.equal(s.get('teams/TEAMS_SECRET'), SENTINEL);
    assert.equal(fs.statSync(path.join(dir, 'teams', 'TEAMS_SECRET')).mode & 0o777, 0o600);
    assert.equal(fs.statSync(dir).mode & 0o077, 0);
    assert.equal(fs.statSync(path.join(dir, 'teams')).mode & 0o077, 0);
    s.set('teams/TEAMS_SECRET', 'second');
    assert.equal(s.get('teams/TEAMS_SECRET'), 'second', 'a second set replaces');
    s.delete('teams/TEAMS_SECRET');
    assert.equal(s.get('teams/TEAMS_SECRET'), undefined);
    assert.equal(s.get('teams/NEVER_SET'), undefined);
    assert.deepEqual(fs.readdirSync(path.join(dir, 'teams')), [], 'no scratch file is left behind');
  });

  it('refuses keys that could leave the directory', () => {
    const s = new FileStore({ dir: path.join(tmp(), 'creds') });
    for (const bad of ['../x/y', 'a/../b', '/abs/key', 'nokey', 'a/b/c/d', 'a b/c', 'a/']) assert.throws(() => s.set(bad, 'v'), (e) => e.code === 'bad_key', bad);
  });

  it('refuses a directory inside a git work tree, but not the home directory itself', () => {
    const repo = tmp();
    fs.mkdirSync(path.join(repo, '.git'));
    assert.throws(() => new FileStore({ dir: path.join(repo, 'sub', 'creds') }), (e) => e.code === 'store_in_repo');
    assert.equal(insideRepo(path.join(repo, 'sub'), os.tmpdir()), true);
    // a home directory that is itself a repository (dotfiles) does not count
    assert.equal(insideRepo(path.join(repo, 'state', 'agent-bus'), repo), false);
    assert.ok(new FileStore({ dir: path.join(repo, 'state', 'creds'), home: repo }));
  });

  it('derives the directory from the environment only', () => {
    assert.equal(credentialDir({ HOME: '/h' }), path.join('/h', '.local', 'state', 'agent-bus', 'credentials'));
    assert.equal(credentialDir({ HOME: '/h', XDG_STATE_HOME: '/x' }), path.join('/x', 'agent-bus', 'credentials'));
    assert.equal(credentialDir({ AGENT_BUS_CREDENTIAL_DIR: '/c' }), '/c');
  });

  it('the keychain store passes the value on stdin, never in a command line, and never reaches a real keychain here', () => {
    const calls = [];
    const items = new Map();
    const run = (args, input) => {
      calls.push({ args, input });
      if (args[0] === '-i') { const m = /-s (\S+) -X ([0-9a-f]+)/.exec(input); items.set(m[1], Buffer.from(m[2], 'hex').toString()); return { status: 0, stdout: '' }; }
      const svc = args[args.indexOf('-s') + 1];
      if (args[0] === 'find-generic-password') return items.has(svc) ? { status: 0, stdout: `${items.get(svc)}\n` } : { status: 44, stdout: '' };
      if (args[0] === 'delete-generic-password') { items.delete(svc); return { status: 0, stdout: '' }; }
      return { status: 1, stdout: '' };
    };
    const s = new KeychainStore({ run, account: 'tester' });
    s.set('slack/SLACK_BOT_TOKEN', SENTINEL);
    assert.equal(s.get('slack/SLACK_BOT_TOKEN'), SENTINEL);
    assert.equal(s.get('slack/NOT_THERE'), undefined);
    s.delete('slack/SLACK_BOT_TOKEN');
    assert.equal(s.get('slack/SLACK_BOT_TOKEN'), undefined);
    for (const c of calls) assert.ok(!c.args.join(' ').includes(SENTINEL) && !c.args.join(' ').includes(Buffer.from(SENTINEL).toString('hex')), `the value is in a command line: ${c.args}`);
    assert.ok(calls.some((c) => c.args[0] === '-i' && c.input.includes('-s agent-bus/slack/SLACK_BOT_TOKEN')), 'the service is prefixed so it cannot collide with other items');
    assert.ok(calls.every((c) => !c.args.includes('agent-bus-slack-bot')));
    assert.throws(() => new KeychainStore({ run, account: 'bad name' }), (e) => e.code === 'store_failed');
    assert.throws(() => new KeychainStore({ run: () => ({ status: 1, stdout: '' }), account: 't' }).set('a/B', SENTINEL), (e) => e.code === 'store_failed' && !e.message.includes(SENTINEL));
  });

  it('the environment store is a read-only passthrough', () => {
    const s = new EnvStore({ A_VAR: 'v' }, { 'x/A': 'A_VAR', 'x/B': 'B_VAR' });
    assert.equal(s.get('x/A'), 'v');
    assert.equal(s.get('x/B'), undefined);
    assert.throws(() => s.set('x/A', 'y'), (e) => e.code === 'store_readonly');
  });

  it('openStore picks the file store off macOS or without `security`, and honours an override', () => {
    const home = tmp();
    const env = { HOME: home, AGENT_BUS_CREDENTIAL_DIR: path.join(home, 'c') };
    assert.ok(openStore({ env, platform: 'linux', home }) instanceof FileStore);
    assert.ok(openStore({ env, platform: 'darwin', run: () => ({ status: null, stdout: '', error: new Error('ENOENT') }), home }) instanceof FileStore);
    assert.ok(openStore({ env, platform: 'darwin', run: () => ({ status: 0, stdout: '' }), home }) instanceof KeychainStore);
    assert.ok(openStore({ env: { ...env, AGENT_BUS_CREDENTIAL_STORE: 'file' }, platform: 'darwin', run: () => assert.fail('must not look for security'), home }) instanceof FileStore);
    assert.throws(() => openStore({ env: { ...env, AGENT_BUS_CREDENTIAL_STORE: 'cloud' }, home }), (e) => e.code === 'bad_config');
  });
});
