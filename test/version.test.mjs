import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { createEnvelope, parseText, problems, toText } from '../lib/envelope.mjs';
import { gitCommit, pluginVersion, versionNote } from '../lib/version.mjs';

describe('plugin version', () => {
  it('reports the packaged runtime digest from a versioned marketplace install', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-bus-versioned-'));
    try {
      const root = path.join(dir, '0.2.0');
      fs.mkdirSync(root);
      const pin = 'abcd'.repeat(16);
      fs.writeFileSync(path.join(root, '.mcp.json'), JSON.stringify({
        mcpServers: { 'agent-bus': { args: ['-e', 'fixture', '0.2.0', pin] } },
      }));
      assert.equal(pluginVersion({ env: {}, root }), pin.slice(0, 12));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('is the install directory name (a 12-character commit)', () => {
    assert.equal(pluginVersion({ env: {}, root: '/x/cache/market/agent-bus/aa81e4dd50b3' }), 'aa81e4dd50b3');
  });

  it('is null for a directory that is neither an install nor in a git checkout', () => {
    assert.equal(pluginVersion({ env: {}, root: '/nonexistent/src/plugins/agent-bus' }), null);
  });

  it('AGENT_BUS_VERSION=none means no version, even in a checkout', () => {
    assert.equal(pluginVersion({ env: { AGENT_BUS_VERSION: 'none' }, root: import.meta.dirname }), null);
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
    const env = { PATH: process.env.PATH, HOME: dir, AGENT_BUS_CONFIG: path.join(dir, 'config.json'), AGENT_BUS_ROOT: path.join(dir, 'root'), AGENT_BUS_NO_PROJECT_CONFIG: '1', AGENT_BUS_AGENT: agent, AGENT_BUS_VERSION: version ?? 'none' };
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

describe('version from a git checkout, read without git', () => {
  const A = 'a'.repeat(8) + '0123456789abcdef0123456789abcdef';
  const B = 'b'.repeat(40);
  let t;
  beforeEach(() => { t = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agent-bus-git-'))); });
  afterEach(() => fs.rmSync(t, { recursive: true, force: true }));
  const w = (p, text) => { fs.mkdirSync(path.dirname(path.join(t, p)), { recursive: true }); fs.writeFileSync(path.join(t, p), text); };
  const plugin = () => { fs.mkdirSync(path.join(t, 'repo/plugins/agent-bus'), { recursive: true }); return path.join(t, 'repo/plugins/agent-bus'); };

  it('a loose branch ref, found from the plugin directory two levels down', () => {
    const root = plugin();
    w('repo/.git/HEAD', 'ref: refs/heads/main\n');
    w('repo/.git/refs/heads/main', A + '\n');
    assert.equal(gitCommit(root), A.slice(0, 12));
    assert.equal(pluginVersion({ env: {}, root }), A.slice(0, 12));
  });

  it('a packed ref, and a detached HEAD', () => {
    const root = plugin();
    w('repo/.git/HEAD', 'ref: refs/heads/main\n');
    w('repo/.git/packed-refs', `# pack-refs with: peeled\n${B} refs/heads/other\n${A} refs/heads/main\n`);
    assert.equal(gitCommit(root), A.slice(0, 12));
    w('repo/.git/HEAD', B + '\n');
    assert.equal(gitCommit(root), B.slice(0, 12));
  });

  it('a linked worktree: .git file -> <repo>/.git/worktrees/<name>, refs from the common directory', () => {
    w('main/.git/refs/heads/feat', A + '\n');
    w('main/.git/worktrees/wt/HEAD', 'ref: refs/heads/feat\n');
    w('main/.git/worktrees/wt/commondir', '../..\n');
    fs.mkdirSync(path.join(t, 'wt/plugins/agent-bus'), { recursive: true });
    w('wt/.git', `gitdir: ${path.join(t, 'main/.git/worktrees/wt')}\n`);
    assert.equal(gitCommit(path.join(t, 'wt/plugins/agent-bus')), A.slice(0, 12));
  });

  it('refuses a .git file whose gitdir is not a worktrees entry, or whose commondir points elsewhere', () => {
    fs.mkdirSync(path.join(t, 'wt'), { recursive: true });
    w('elsewhere/HEAD', A + '\n');
    w('wt/.git', `gitdir: ${path.join(t, 'elsewhere')}\n`);
    assert.equal(gitCommit(path.join(t, 'wt')), null);
    w('main/.git/worktrees/wt/HEAD', A + '\n');
    w('main/.git/worktrees/wt/commondir', '../../../other/.git\n');
    fs.mkdirSync(path.join(t, 'other/.git'), { recursive: true });
    w('wt/.git', `gitdir: ${path.join(t, 'main/.git/worktrees/wt')}\n`);
    assert.equal(gitCommit(path.join(t, 'wt')), null);
  });

  it('refuses a ref that climbs out, and a ref file that links outside the git directory', () => {
    const root = plugin();
    w('secret', A + '\n');
    w('repo/.git/HEAD', 'ref: refs/../../secret\n');
    assert.equal(gitCommit(root), null);
    w('repo/.git/HEAD', 'ref: refs/heads/main\n');
    fs.mkdirSync(path.join(t, 'repo/.git/refs/heads'), { recursive: true });
    fs.symlinkSync(path.join(t, 'secret'), path.join(t, 'repo/.git/refs/heads/main'));
    assert.equal(gitCommit(root), null);
  });

  it('gives null for a HEAD that is not a commit or a ref, and when no .git is near', () => {
    const root = plugin();
    w('repo/.git/HEAD', 'garbage\n');
    assert.equal(gitCommit(root), null);
    assert.equal(gitCommit(path.join(t, 'nothing-here')), null);
  });

  it('matches git itself on this checkout, when git is there', (ctx) => {
    const here = path.join(import.meta.dirname, '..');
    const r = spawnSync('git', ['-C', here, 'rev-parse', 'HEAD'], { encoding: 'utf8' });
    if (r.status !== 0) return ctx.skip('no git checkout here');
    assert.equal(gitCommit(here), r.stdout.trim().slice(0, 12));
  });
});
