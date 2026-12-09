import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { FakeAdapter, FakeHub } from '../../lib/adapters/fake.mjs';
import { SlackAdapter } from '../../lib/adapters/slack.mjs';
import { DEFAULTS } from '../../lib/config.mjs';
import { Enroller } from '../../lib/enroll.mjs';
import { generateKeyPair, publicFromPrivate, sealKey } from '../../lib/enroll-crypto.mjs';
import { FileStore } from '../../lib/enroll-store.mjs';
import { BusError } from '../../lib/errors.mjs';
import { RecordSink } from '../../lib/records.mjs';
import { Router } from '../../lib/router.mjs';
import { FileState } from '../../lib/state.mjs';
import { deepMerge } from '../../lib/util.mjs';
import { ENV_CA, VaultAdapter } from './enroll-adapters.mjs';

// Obviously fake credentials, assembled at run time so no file in the repository holds a token-shaped string.
const cat = (...p) => p.join('');
export const BOT = cat('xo', 'xb-', 'TEST-SENTINEL-bot-0201');
export const APP = cat('xa', 'pp-', 'TEST-SENTINEL-app-0202');
export const CA = cat('ca-cert-', 'sentinel-0203');
export const WHO = { source: 'jira', id: '712020:test-account-0001' };

/** A requester that cannot reach any product: every call to its adapter fails. */
export class DeadAdapter extends FakeAdapter {
  async send() { throw new BusError('offline', 'no connectivity'); }
  async history() { throw new BusError('offline', 'no connectivity'); }
  async members() { throw new BusError('offline', 'no connectivity'); }
}

export const dirs = [];
export const tmp = (label) => { const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `agent-bus-${label}-`))); dirs.push(d); return d; };
export const cleanup = () => { while (dirs.length) fs.rmSync(dirs.pop(), { recursive: true, force: true }); };

export const files = (dir, skip = []) => {
  const out = [];
  const walk = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (skip.includes(p)) continue; if (e.isDirectory()) walk(p); else out.push(p); } };
  if (fs.existsSync(dir)) walk(dir);
  return out;
};

export const hubText = (hub) => JSON.stringify([...hub.boxes].map(([agent, b]) => [agent, b.inbox, b.outbox])) + JSON.stringify([...hub.rooms].map(([name, r]) => [name, r.room, [...r.members]]));

/**
 * The approver ("coord") is an automated session, not a listed human approver: only a standing rule lets it
 * grant. `rules` is registry.auto_approve. A person ("ryan") is the listed approver for the human path.
 */
export function world({ rules, env = {}, approverId = 'coord', extraAgents = {} } = {}) {
  const dirA = tmp('auto-a');
  const dirR = tmp('auto-r');
  const clock = { t: Date.parse('2026-12-07T10:00:00Z') };
  const now = () => new Date(clock.t);
  const hub = new FakeHub();
  const ephemeral = generateKeyPair();
  const approverEnv = { SLACK_BOT_TOKEN: BOT, SLACK_APP_TOKEN: APP, [ENV_CA]: CA, ...env };
  const mkRouter = (adapters, agent, dir, over) => {
    const config = deepMerge(structuredClone(DEFAULTS), { root: dir, record: { queue_dir: path.join(dir, 'records') }, ...over });
    return new Router({ config, adapters, self: agent, state: new FileState(path.join(dir, 'state')), sink: new RecordSink({ dir: config.record.queue_dir }), now });
  };
  const adapters = new Map([
    ['fake', new FakeAdapter({ agent: approverId, hub })],
    ['slack', new SlackAdapter({ agent: approverId, name: 'slack', env: approverEnv, channel: 'agent-bus', users: { 'person-x': 'U01ABCDEF23' } })],
    ['vault', new VaultAdapter({ agent: approverId, hub })],
  ]);
  const registry = { agents: { [approverId]: { may_send: '*', kind: 'agent' }, ...extraAgents }, roles: {}, approvers: ['ryan'] };
  if (rules !== undefined) registry.auto_approve = rules;
  const router = mkRouter(adapters, approverId, dirA, { routes: ['fake'], adapters: { fake: { type: 'fake' }, slack: { type: 'slack' }, vault: { type: 'vault' } }, registry });
  const A = { router, dir: dirA, store: new FileStore({ dir: path.join(dirA, 'creds') }), registryPath: path.join(dirA, 'registry.json') };
  const enroller = (e = {}) => new Enroller({ router, store: A.store, registryPath: A.registryPath, userConfigPath: path.join(dirA, 'config.json'), env: { ...approverEnv, ...e }, now, ephemeral: () => ephemeral });
  A.enr = enroller();
  A.withEnv = enroller;
  A.signingKey = A.enr.approverPublicKey().public_key;
  const factory = (agent) => (name, type) => {
    if (type === 'slack') return new SlackAdapter({ agent, name, env: {} });
    if (type === 'vault') return new VaultAdapter({ agent, hub });
    if (type === 'fake') return new FakeAdapter({ agent, hub });
    throw new Error(`no test adapter of type ${type}`);
  };
  const R = (agent = 'agent-n', dir = dirR) => {
    const r = { router: mkRouter(new Map([['fake', new DeadAdapter({ agent, hub })]]), agent, dir, { routes: ['fake'], adapters: { fake: { type: 'fake' } }, enroll: { approver_keys: { [approverId]: A.signingKey } } }), dir, store: new FileStore({ dir: path.join(dir, 'creds') }), registryPath: path.join(dir, 'registry.json'), configPath: path.join(dir, 'config.json') };
    r.enr = new Enroller({ router: r.router, store: r.store, registryPath: r.registryPath, userConfigPath: r.configPath, env: {}, now, adapterFactory: factory(agent) });
    return r;
  };
  return { A, R, hub, clock, now, ephemeral, approverEnv, dirA, dirR };
}

/** Every secret the flow touches, in the forms they are printed in. */
export function secretsOf(w, { header, agent = 'agent-n', dirR = w.dirR } = {}) {
  const out = [BOT, APP, CA];
  const forms = (buf) => [buf.toString('hex'), buf.toString('base64'), buf.toString('base64url')];
  const pem = fs.readFileSync(path.join(dirR, 'creds', 'enroll-key', agent), 'utf8');
  out.push(pem, pem.replace(/-----[^-]+-----/g, '').replace(/\s+/g, ''));
  out.push(...forms(crypto.createPrivateKey(pem).export({ type: 'pkcs8', format: 'der' }).subarray(-32)));
  const pub = publicFromPrivate(pem);
  if (header) out.push(...forms(sealKey({ recipientPublic: pub, header, ephemeral: w.ephemeral })));
  const shared = crypto.diffieHellman({ privateKey: crypto.createPrivateKey(w.ephemeral.privatePem), publicKey: crypto.createPublicKey({ key: { kty: 'OKP', crv: 'X25519', x: pub.toString('base64url') }, format: 'jwk' }) });
  out.push(...forms(shared), w.ephemeral.privatePem, ...forms(crypto.createPrivateKey(w.ephemeral.privatePem).export({ type: 'pkcs8', format: 'der' }).subarray(-32)));
  return out;
}
