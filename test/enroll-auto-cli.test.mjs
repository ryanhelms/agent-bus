import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { agentToken } from '../lib/adapters/nats-subjects.mjs';

const BIN = path.join(import.meta.dirname, '..', 'scripts', 'agent-bus');
const cat = (...p) => p.join('');
const BOT = cat('xo', 'xb-', 'TEST-SENTINEL-bot-0301');
const APP = cat('xa', 'pp-', 'TEST-SENTINEL-app-0302');
const ACCOUNT = '712020:cli-account-0001';

let dir;
beforeEach(() => { dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agent-bus-auto-cli-'))); });
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

const walk = (d, skip) => (fs.existsSync(d) ? fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => { const p = path.join(d, e.name); return skip.includes(p) ? [] : e.isDirectory() ? walk(p, skip) : [p]; }) : []);

/** The approver is "coord", an automated session that is NOT a listed approver; "ryan" is the listed human. Machines share nothing. */
function machines(rule) {
  const mk = (name, config) => {
    const home = path.join(dir, name);
    fs.mkdirSync(home, { recursive: true });
    fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ root: path.join(home, 'root'), routes: ['local'], ...config, adapters: { local: { type: 'local', root: path.join(home, 'local') }, ...config.adapters } }));
    const env = { PATH: process.env.PATH, HOME: home, AGENT_BUS_CONFIG: path.join(home, 'config.json'), AGENT_BUS_NO_PROJECT_CONFIG: '1', AGENT_BUS_CREDENTIAL_STORE: 'file', AGENT_BUS_CREDENTIAL_DIR: path.join(home, 'creds') };
    const log = [];
    const run = (agent, args, extra = {}, input) => {
      const r = spawnSync(process.execPath, [BIN, ...args], { env: { ...env, AGENT_BUS_AGENT: agent, ...extra }, cwd: home, encoding: 'utf8', input });
      log.push(r.stdout, r.stderr);
      return { code: r.status, out: r.stdout, err: r.stderr };
    };
    return { home, run, log, config: path.join(home, 'config.json') };
  };
  const A = mk('approver', {
    adapters: { slack: { type: 'slack', channel: 'agent-bus' } },
    registry: { agents: { coord: { may_send: '*', kind: 'agent' }, ryan: { may_send: '*', kind: 'person' } }, roles: {}, approvers: ['ryan'], auto_approve: rule === undefined ? [{ agent: 'agent-*', identity: [{ source: 'jira', id: ACCOUNT }], adapters: ['slack'], role: 'worker', ticket_pattern: '^PROJ-108$', max_per_day: 2 }] : rule },
  });
  const keyRes = A.run('coord', ['enroll', 'key', '--json']);
  assert.equal(keyRes.code, 0, keyRes.err);
  const approverKey = JSON.parse(keyRes.out).public_key;
  const R = mk('requester', { enroll: { approver_keys: { coord: approverKey } } });
  return { A, R, secretEnv: { SLACK_BOT_TOKEN: BOT, SLACK_APP_TOKEN: APP }, approverKey };
}

const request = (R, agent = 'agent-n') => {
  const r = R.run(agent, ['enroll', 'request', '--to', 'coord', '--adapters', 'slack', '--out', '-']);
  assert.equal(r.code, 0, r.err);
  return r.out.trim();
};
const AUTO = ['enroll', 'approve', '--auto', '--authenticated-as', `jira:${ACCOUNT}`, '--where', 'PROJ-108', '--in', '-'];

describe('cli: standing approval', () => {
  it('the whole autonomous flow with no person: request line in, grant line out as JSON, accept as JSON, nothing secret anywhere', () => {
    const { A, R, secretEnv } = machines();
    const line = request(R);
    const ok = A.run('coord', [...AUTO, '--json'], secretEnv, `comment by the new agent:\n\`\`\`\n${line}\n\`\`\``);
    assert.equal(ok.code, 0, ok.err);
    assert.equal(ok.out.trim().split('\n').length, 1, 'one JSON line');
    const j = JSON.parse(ok.out);
    assert.deepEqual([j.ok, j.agent, j.rule, j.authenticated_as, j.where, j.used_today, j.limit], [true, 'agent-n', 0, `jira:${ACCOUNT}`, 'PROJ-108', 1, 2]);
    assert.deepEqual(j.adapters, { slack: ['SLACK_BOT_TOKEN', 'SLACK_APP_TOKEN'] }, 'credential names only');
    assert.match(j.grant, /^agent-bus-enroll-grant\/2 \{/);
    assert.ok(j.grant_bytes < 3000);

    const acc = R.run('agent-n', ['enroll', 'accept', '--in', '-', '--json'], {}, j.grant);
    assert.equal(acc.code, 0, acc.err);
    assert.equal(acc.out.trim().split('\n').length, 1, 'accept prints a single JSON line');
    const a = JSON.parse(acc.out);
    assert.deepEqual([a.ok, a.agent, a.approver, a.role, a.adapters], [true, 'agent-n', 'coord', 'worker', ['slack']]);
    assert.deepEqual(a.stored, [{ adapter: 'slack', name: 'SLACK_BOT_TOKEN', env: 'SLACK_BOT_TOKEN' }, { adapter: 'slack', name: 'SLACK_APP_TOKEN', env: 'SLACK_APP_TOKEN' }]);
    assert.ok(a.todo.some((t) => /invite it there/.test(t)) && Array.isArray(a.notes));
    assert.equal(fs.readFileSync(path.join(R.home, 'creds', 'slack', 'SLACK_BOT_TOKEN'), 'utf8'), BOT, 'positive control');
    // running accept again with the same line is refused, with a stable code the caller can treat as "already enrolled"
    const again = R.run('agent-n', ['enroll', 'accept', '--in', '-', '--json'], {}, j.grant);
    assert.equal(again.code, 1);
    assert.equal(JSON.parse(again.out).ok, false);
    assert.match(JSON.parse(again.out).code, /grant_replayed|no_pending_request/);

    // the audit trail and the status
    const st = A.run('coord', ['enroll', 'auto-status'], secretEnv);
    assert.equal(st.code, 0, st.err);
    assert.match(st.out, /automatic approval: on/);
    assert.match(st.out, new RegExp(`rule 0: agent agent-\\*  as jira:${ACCOUNT}`));
    assert.match(st.out, /1 used today \(limit 2 per agent per day\); covers agent-n/);
    assert.match(st.out, /last approvals:\n  \S+  agent-n  as jira:/);
    assert.deepEqual(JSON.parse(A.run('coord', ['enroll', 'auto-status', '--json'], secretEnv).out).uncovered, []);

    // nothing secret in any output or any file outside the requester's store
    const printed = [...A.log, ...R.log].join('\n');
    const written = [...walk(A.home, [path.join(A.home, 'creds')]), ...walk(R.home, [path.join(R.home, 'creds')])].map((f) => fs.readFileSync(f, 'utf8')).join('\n');
    for (const s of [BOT, APP]) { assert.ok(!printed.includes(s) && !written.includes(s), 'a credential leaked'); }
    assert.ok(!/PRIVATE KEY/.test(printed + written));
  });

  it('refuses with the exact reason, as JSON on standard output and as text on standard error', () => {
    const { A, R, secretEnv } = machines();
    const line = request(R);
    const wrong = A.run('coord', ['enroll', 'approve', '--auto', '--authenticated-as', 'jira:712020:somebody-else', '--where', 'PROJ-108', '--in', '-', '--json'], secretEnv, line);
    assert.equal(wrong.code, 1);
    assert.equal(JSON.parse(wrong.out).code, 'identity_mismatch');
    assert.match(wrong.err, /identity_mismatch/);
    const elsewhere = A.run('coord', ['enroll', 'approve', '--auto', '--authenticated-as', `jira:${ACCOUNT}`, '--where', 'PROJ-1', '--in', '-', '--json'], secretEnv, line);
    assert.equal(JSON.parse(elsewhere.out).code, 'where_not_allowed');
    const stranger = A.run('coord', AUTO, secretEnv, request(R, 'zeta-1'));
    assert.equal(stranger.code, 1);
    assert.match(stranger.err, /no_rule/);
    assert.equal(fs.existsSync(path.join(A.home, 'registry.json')), false, 'nothing was changed by any refusal');
    // the refusals are visible to the owner, with the agent that no rule covers
    const st = JSON.parse(A.run('coord', ['enroll', 'auto-status', '--json'], secretEnv).out);
    assert.ok(st.last_refusals.some((r) => r.outcome === 'identity_mismatch'));
    assert.deepEqual(st.uncovered.map((u) => u.agent), ['zeta-1']);
  });

  it('never takes words, needs the authenticated identity and a source, and has no way to add a rule', () => {
    const { A, R, secretEnv } = machines();
    const line = request(R);
    assert.equal(A.run('coord', [...AUTO, 'amber', 'anchor'], secretEnv, line).code, 2);
    assert.equal(A.run('coord', ['enroll', 'approve', '--auto', '--in', '-'], secretEnv, line).code, 2);
    assert.equal(A.run('coord', ['enroll', 'approve', '--auto', '--authenticated-as', `jira:${ACCOUNT}`], secretEnv).code, 2);
    assert.equal(A.run('coord', ['enroll', 'approve', '--auto', '--authenticated-as', 'nonsense', '--in', '-'], secretEnv, line).code, 1);
    assert.equal(A.run('coord', [...AUTO, '--json', '--out', '-'], secretEnv, line).code, 2);
    const before = fs.readFileSync(A.config, 'utf8');
    for (const args of [['enroll', 'auto', '--add'], ['enroll', 'auto-rule', 'x'], ['enroll', 'auto']]) assert.equal(A.run('coord', args).code, 2);
    assert.equal(fs.readFileSync(A.config, 'utf8'), before, 'the config is only ever edited by its owner');
  });

  it('with no rule configured automatic approval is off, and the human path is still there', () => {
    const { A, R, secretEnv } = machines([]);
    const line = request(R);
    const r = A.run('coord', AUTO, secretEnv, line);
    assert.equal(r.code, 1);
    assert.match(r.err, /no_rule: automatic approval is not configured/);
    assert.match(A.run('coord', ['enroll', 'auto-status'], secretEnv).out, /off: no rules/);
    const words = /fingerprint: (\S+)/.exec(R.run('agent-n', ['enroll', 'request', '--to', 'ryan', '--out', '-', '--replace']).err)[1];
    assert.equal(A.run('coord', ['enroll', 'approve', words], secretEnv).code, 1, 'an automated session is still refused on the human path');
  });

  it('auto-release: an approver frees the hold, a non-approver is refused, and a second release says nothing is held', () => {
    const { A, R, secretEnv } = machines();
    const line = request(R);
    assert.equal(A.run('coord', AUTO, secretEnv, line).code, 0);
    const refused = A.run('coord', ['enroll', 'auto-release', 'agent-n']);
    assert.equal(refused.code, 1);
    assert.match(refused.err, /not_approver/);
    const again = R.run('agent-n', ['enroll', 'request', '--to', 'coord', '--adapters', 'slack', '--out', '-', '--replace']); // a different key for the same agent
    assert.equal(again.code, 0, again.err);
    const rival = again.out.trim();
    assert.notEqual(rival, line);
    const blocked = A.run('coord', AUTO, secretEnv, rival);
    assert.equal(blocked.code, 1);
    assert.match(blocked.err, /competing_key/);
    const ok = A.run('ryan', ['enroll', 'auto-release', 'agent-n']);
    assert.equal(ok.code, 0, ok.err);
    assert.match(ok.out, /released the hold on agent-n: grant [0-9a-f-]{36}/);
    assert.match(ok.out, /not cancelled/);
    assert.equal(A.run('coord', AUTO, secretEnv, rival).code, 0, 'the new key is approved after the release');
    assert.match(A.run('coord', ['enroll', 'auto-status']).out, /last releases of the one-live-grant hold:\n  \S+  agent-n  grant \S+  by ryan/);
    const none = A.run('ryan', ['enroll', 'auto-release', 'agent-q', '--json']);
    assert.equal(none.code, 0);
    assert.deepEqual(JSON.parse(none.out), { agent: 'agent-q', released: null });
    assert.match(A.run('ryan', ['enroll', 'auto-release', 'agent-q']).out, /nothing to release/);
    assert.equal(A.run('ryan', ['enroll', 'auto-release']).code, 2);
  });

  it('the kill switch: pause by anyone, resume by an approver, and the environment switch', () => {
    const { A, R, secretEnv } = machines();
    const line = request(R);
    assert.equal(A.run('coord', ['enroll', 'auto', '--pause']).code, 0);
    assert.match(A.run('coord', ['enroll', 'auto-status']).out, /PAUSED/);
    assert.match(A.run('coord', AUTO, secretEnv, line).err, /auto_disabled/);
    const resume = A.run('coord', ['enroll', 'auto', '--resume']);
    assert.equal(resume.code, 1);
    assert.match(resume.err, /not_approver/);
    assert.equal(A.run('ryan', ['enroll', 'auto', '--resume']).code, 0);
    assert.match(A.run('coord', ['enroll', 'auto-status']).out, /automatic approval: on/);
    const off = A.run('coord', AUTO, { ...secretEnv, AGENT_BUS_ENROLL_AUTO: 'off' }, line);
    assert.match(off.err, /auto_disabled/);
    assert.match(A.run('coord', ['enroll', 'auto-status'], { AGENT_BUS_ENROLL_AUTO: 'off' }).out, /OFF \(AGENT_BUS_ENROLL_AUTO=off\)/);
    assert.equal(A.run('coord', AUTO, secretEnv, line).code, 0, 'and it works again once it is back on');
  });

  it('auto-rule-template only prints a rule; it writes nothing and refuses what the config would refuse', () => {
    const { A } = machines();
    const sum = (f) => crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');
    const before = sum(A.config);
    const r = A.run('coord', ['enroll', 'auto-rule-template', 'agent-*', '--identity', `jira:${ACCOUNT}`, '--identity', 'github:a-login', '--adapters', 'slack,teams', '--role', 'worker', '--expires', '30d']);
    assert.equal(r.code, 0, r.err);
    assert.equal(r.out.trim().split('\n').length, 1, 'one line, ready to paste');
    const rule = JSON.parse(r.out);
    assert.deepEqual([rule.agent, rule.identity, rule.adapters, rule.role], ['agent-*', [{ source: 'jira', id: ACCOUNT }, { source: 'github', id: 'a-login' }], ['slack', 'teams'], 'worker']);
    assert.match(rule.expires, /^\d{4}-\d{2}-\d{2}$/);
    assert.match(r.err, /Nothing was written and no rule was added/);
    assert.equal(sum(A.config), before);
    assert.equal(A.run('coord', ['enroll', 'auto-rule-template', 'agent-*', '--adapters', 'slack']).code, 2, 'an identity is required');
    assert.equal(A.run('coord', ['enroll', 'auto-rule-template', 'agent-*', '--identity', `jira:${ACCOUNT}`]).code, 2, 'adapters are required');
    for (const bad of [['*', '--identity', `jira:${ACCOUNT}`], ['agent-n', '--identity', 'jira:*'], ['agent-n', '--identity', 'jira:'], ['agent-n', '--identity', `jira:${ACCOUNT}`, '--expires', '999d']]) {
      assert.equal(A.run('coord', ['enroll', 'auto-rule-template', ...bad, '--adapters', 'slack']).code, 1, bad.join(' '));
    }
    // and the printed rule is accepted by the config as it is
    const cfg = JSON.parse(fs.readFileSync(A.config, 'utf8'));
    cfg.registry.auto_approve = [rule];
    fs.writeFileSync(A.config, JSON.stringify(cfg));
    assert.equal(A.run('coord', ['enroll', 'auto-status']).code, 0);
  });

  it('does not scrub public NATS login usernames matching long agent ids from --json grants while keeping passwords scrubbed', () => {
    const natsPass = cat('nats-scoped-', '0303-sentinel-pw');
    const enrollCredDir = path.join(dir, 'nats-enroll-creds');
    fs.mkdirSync(enrollCredDir, { recursive: true, mode: 0o700 });
    fs.chmodSync(enrollCredDir, 0o700);
    const credFile = path.join(enrollCredDir, `${agentToken('agent-alpha')}.json`);
    fs.writeFileSync(credFile, JSON.stringify({ user: 'agent-alpha', [cat('pass', 'word')]: natsPass }), { mode: 0o600 });
    fs.chmodSync(credFile, 0o600);

    const mk = (name, config) => {
      const home = path.join(dir, `nats-${name}`);
      fs.mkdirSync(home, { recursive: true });
      fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({
        root: path.join(home, 'root'),
        routes: ['local'],
        ...config,
        adapters: { local: { type: 'local', root: path.join(home, 'local') }, ...config.adapters },
      }));
      const env = {
        PATH: process.env.PATH,
        HOME: home,
        AGENT_BUS_CONFIG: path.join(home, 'config.json'),
        AGENT_BUS_NO_PROJECT_CONFIG: '1',
        AGENT_BUS_CREDENTIAL_STORE: 'file',
        AGENT_BUS_CREDENTIAL_DIR: path.join(home, 'creds'),
      };
      const log = [];
      const run = (agent, args, extra = {}, input) => {
        const r = spawnSync(process.execPath, [BIN, ...args], { env: { ...env, AGENT_BUS_AGENT: agent, ...extra }, cwd: home, encoding: 'utf8', input });
        log.push(r.stdout, r.stderr);
        return { code: r.status, out: r.stdout, err: r.stderr };
      };
      return { home, run, log, config: path.join(home, 'config.json') };
    };

    const A = mk('approver', {
      adapters: {
        nats: {
          type: 'nats',
          servers: ['nats://127.0.0.1:4222'],
          namespace: 'test',
          enrollment_credentials_dir: enrollCredDir,
        },
      },
      registry: {
        agents: { coord: { may_send: '*', kind: 'agent' }, ryan: { may_send: '*', kind: 'person' } },
        roles: {},
        approvers: ['ryan'],
        auto_approve: [{ agent: 'agent-*', identity: [{ source: 'jira', id: ACCOUNT }], adapters: ['nats'], role: 'worker', ticket_pattern: '^PROJ-108$', max_per_day: 2 }],
      },
    });
    const keyRes = A.run('coord', ['enroll', 'key', '--json']);
    assert.equal(keyRes.code, 0, keyRes.err);
    const approverKey = JSON.parse(keyRes.out).public_key;

    const R = mk('requester', {
      adapters: { nats: { type: 'nats', servers: ['nats://127.0.0.1:4222'], namespace: 'test' } },
      enroll: { approver_keys: { coord: approverKey } },
    });

    const req = R.run('agent-alpha', ['enroll', 'request', '--to', 'coord', '--adapters', 'nats', '--out', '-']);
    assert.equal(req.code, 0, req.err);
    const reqBlob = req.out.trim();

    const approved = A.run('coord', [...AUTO, '--json'], {}, reqBlob);
    assert.equal(approved.code, 0, approved.err);
    const j = JSON.parse(approved.out);
    assert.equal(j.ok, true);
    assert.equal(j.agent, 'agent-alpha', 'public agent id must not be scrubbed');
    assert.ok(j.grant.includes('\\"agent\\":\\"agent-alpha\\"'), 'signed grant header must retain intact agent id');
    assert.ok(!j.grant.includes('[redacted]'), 'signed grant header must not contain redacted placeholder');

    const acc = R.run('agent-alpha', ['enroll', 'accept', '--in', '-', '--json'], {}, j.grant);
    assert.equal(acc.code, 0, acc.err);
    const a = JSON.parse(acc.out);
    assert.deepEqual([a.ok, a.agent, a.approver, a.role, a.adapters], [true, 'agent-alpha', 'coord', 'worker', ['nats']]);
    assert.equal(fs.readFileSync(path.join(R.home, 'creds', 'nats', 'AGENT_BUS_NATS_USER'), 'utf8'), 'agent-alpha');
    assert.equal(fs.readFileSync(path.join(R.home, 'creds', 'nats', 'AGENT_BUS_NATS_PASSWORD'), 'utf8'), natsPass);

    const printed = [...A.log, ...R.log].join('\n');
    const written = [...walk(A.home, [path.join(A.home, 'creds')]), ...walk(R.home, [path.join(R.home, 'creds')])].map((f) => fs.readFileSync(f, 'utf8')).join('\n');
    assert.ok(!printed.includes(natsPass), 'NATS password must never appear in stdout/stderr');
    assert.ok(!written.includes(natsPass), 'NATS password must never appear outside credential store');
    assert.ok(!/PRIVATE KEY/.test(printed + written), 'private keys must never leak');
  });
});
