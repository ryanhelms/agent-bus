import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { FakeAdapter, FakeHub } from '../lib/adapters/fake.mjs';
import { LocalAdapter } from '../lib/adapters/local.mjs';
import { DEFAULTS } from '../lib/config.mjs';
import { createContext } from '../lib/context.mjs';
import { Enroller } from '../lib/enroll.mjs';
import { FileStore } from '../lib/enroll-store.mjs';
import { BusError } from '../lib/errors.mjs';
import { BusEventBus } from '../lib/events.mjs';
import { ensureIdentity, importIdentityBinding } from '../lib/identity.mjs';
import { KVRows } from '../lib/mailbox-kv.mjs';
import { KVRecordSink } from '../lib/mailbox-records.mjs';
import { KVState } from '../lib/mailbox.mjs';
import { builtinProtocol, validateBundle } from '../lib/protocol-bundle.mjs';
import { initProtocolKeys, openProtocolRegistry } from '../lib/protocol-registry.mjs';
import { protocolRuntime } from '../lib/protocol-runtime.mjs';
import { MemoryProtocolStore } from '../lib/protocol-store-memory.mjs';
import { RecordSink } from '../lib/records.mjs';
import { compact } from '../lib/retention.mjs';
import { Router } from '../lib/router.mjs';
import { createScrubber } from '../lib/secrets-scrubber.mjs';
import { forgetSecrets } from '../lib/secrets.mjs';
import { FileState } from '../lib/state.mjs';
import { deepMerge } from '../lib/util.mjs';

const tempDirs = [];
function makeTmp(prefix = 'agent-bus-ev-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  forgetSecrets();
  while (tempDirs.length) fs.rmSync(tempDirs.pop(), { recursive: true, force: true });
});

function makeConfig(root, overrides = {}) {
  return deepMerge(structuredClone(DEFAULTS), {
    root,
    routes: ['fake'],
    record: { queue_dir: path.join(root, 'records') },
    adapters: {},
    ...overrides,
  });
}

function makeRouter(agent, hub, { root = makeTmp(), overrides = {}, now = () => new Date('2026-12-10T10:00:00Z'), events = null, scrubber = null, adapter } = {}) {
  const cfg = makeConfig(root, { agent, ...overrides });
  const ad = adapter ?? new FakeAdapter({ agent, hub, name: 'fake' });
  const state = new FileState(path.join(root, 'state', agent), { events, scrubber });
  const sink = new RecordSink({ dir: path.join(root, 'records', agent), now, owner: agent, events, scrubber });
  return new Router({
    config: cfg,
    adapters: new Map([[ad.name, ad]]),
    self: agent,
    state,
    sink,
    now,
    events,
    scrubber,
  });
}

function memoryKv() {
  const store = new Map();
  let rev = 0;
  const conflict = () => Object.assign(new Error('wrong last sequence'), { api_error: { err_code: 10071 } });
  return {
    get: async (k) => store.get(k),
    create: async (k, v) => {
      if (store.has(k)) throw conflict();
      store.set(k, { value: v, revision: ++rev });
      return rev;
    },
    update: async (k, v, r) => {
      if (store.get(k)?.revision !== r) throw conflict();
      store.set(k, { value: v, revision: ++rev });
      return rev;
    },
    delete: async (k) => { store.delete(k); },
    purge: async (k) => { store.delete(k); },
    keys: async function* (filter) {
      const prefix = filter.slice(0, -1);
      for (const k of store.keys()) if (k.startsWith(prefix)) yield k;
    },
  };
}

describe('BusEventBus core runtime wiring', () => {
  it('auto-creates router.events and wires createContext events across router, state, sink, and protocol', async () => {
    const root = makeTmp('bus-ctx-ev-');
    const hub = new FakeHub();
    const events = new BusEventBus({ maxHistory: 50 });
    const seen = [];
    events.on('*', (e) => seen.push(e.type));

    const ad = new FakeAdapter({ agent: 'agent-a', hub, name: 'fake' });
    const ctx = createContext({
      config: makeConfig(root, { agent: 'agent-a' }),
      adapters: new Map([['fake', ad]]),
      events,
    });
    assert.equal(ctx.events, events);
    assert.equal(ctx.router.events, events);

    await ctx.router.send({ to: 'agent-b', marker: 'HANDOFF', subject: 'PROJ-1', body: 'hi', record: true });
    ctx.state.setPaused('fake', true);
    ctx.state.setPaused('fake', false);
    await ctx.close();

    assert.ok(seen.includes('record.enqueued'));
    assert.ok(seen.includes('message.sent'));
    assert.ok(seen.includes('control.paused'));
    assert.ok(seen.includes('control.resumed'));

    // Standalone Router without passed events still creates a BusEventBus.
    const standalone = makeRouter('agent-b', hub, { root });
    assert.ok(standalone.events instanceof BusEventBus);
  });

  it('emits message.sent, message.received, message.handled, message.rejected, message.delivery_failed, and message.secret_blocked (with security.* catch)', async () => {
    const root = makeTmp('bus-msg-ev-');
    const hub = new FakeHub();
    const eventsA = new BusEventBus();
    const eventsB = new BusEventBus();
    const logA = [];
    const secA = [];
    const logB = [];
    const secB = [];
    eventsA.on('*', (e) => logA.push(e));
    eventsA.on('security.*', (e) => secA.push(e));
    eventsB.on('*', (e) => logB.push(e));
    eventsB.on('security.*', (e) => secB.push(e));

    const registry = {
      agents: {
        'agent-a': { may_send: ['PROGRESS', 'QUESTION'] },
        'agent-b': { may_send: ['PROGRESS', 'ACK'] },
        'agent-c': { may_send: ['ACK'] },
      },
    };
    const a = makeRouter('agent-a', hub, { root, overrides: { registry }, events: eventsA });
    const b = makeRouter('agent-b', hub, { root, overrides: { registry }, events: eventsB });

    // Normal send -> receive -> handled
    const sent = await a.send({ to: 'agent-b', marker: 'PROGRESS', subject: 'PROJ-1', body: 'working' });
    assert.ok(logA.some((e) => e.type === 'message.sent' && e.data.id === sent.envelope.id));

    const got = await b.receive();
    assert.equal(got.messages.length, 1);
    assert.ok(logB.some((e) => e.type === 'message.received' && e.data.id === sent.envelope.id));

    await b.markHandled(got.messages);
    assert.ok(logB.some((e) => e.type === 'message.handled' && e.data.id === sent.envelope.id));

    // Secret blocked: emits rule & field names ONLY, never the secret text, caught by security.*
    const fakeSecret = ['gh', 'p_', 'A'.repeat(36)].join('');
    await assert.rejects(
      a.send({ to: 'agent-b', marker: 'PROGRESS', subject: 'PROJ-1', body: `token ${fakeSecret}` }),
      (e) => e instanceof BusError && e.code === 'secret_detected',
    );
    const blocked = secA.find((e) => e.type === 'message.secret_blocked');
    assert.ok(blocked, 'security.* must catch message.secret_blocked');
    assert.deepEqual(blocked.data.rules, ['github-token']);
    assert.deepEqual(blocked.data.fields, ['body']);
    assert.equal(JSON.stringify(blocked).includes(fakeSecret), false);

    // Inbound rejection: agent-c injects a PROGRESS message it is not allowed to send -> message.rejected caught by security.*
    const cAd = new FakeAdapter({ agent: 'agent-c', hub, name: 'fake' });
    const cRouter = makeRouter('agent-c', hub, { root, overrides: {}, adapter: cAd });
    await cRouter.send({ to: 'agent-b', marker: 'PROGRESS', subject: 'PROJ-1', body: 'forged marker' });
    const got2 = await b.receive();
    assert.equal(got2.rejected.length, 1);
    const rejEvt = secB.find((e) => e.type === 'message.rejected');
    assert.ok(rejEvt, 'security.* must catch message.rejected');
    assert.equal(rejEvt.data.adapter, 'fake');
    assert.equal(rejEvt.data.reason, 'not_allowed');

    // Delivery failure: failing adapter emits message.delivery_failed
    const failingAd = new FakeAdapter({ agent: 'agent-a', hub, name: 'fake' });
    failingAd.send = async () => { throw new BusError('network', 'transport down'); };
    const failRouter = makeRouter('agent-a', hub, { root, overrides: { registry }, events: eventsA, adapter: failingAd });
    await assert.rejects(
      failRouter.send({ to: 'agent-b', marker: 'PROGRESS', subject: 'PROJ-1', body: 'fail' }),
      { code: 'network' },
    );
    const failEvt = logA.find((e) => e.type === 'message.delivery_failed');
    assert.ok(failEvt);
    assert.equal(failEvt.data.complete_failure, true);
    assert.equal(failEvt.data.failed[0].code, 'network');
  });

  it('emits all room.* lifecycle events', async () => {
    const root = makeTmp('bus-room-ev-');
    const hub = new FakeHub();
    const eventsA = new BusEventBus();
    const eventsB = new BusEventBus();
    const typesA = [];
    const typesB = [];
    eventsA.on('room.*', (e) => typesA.push(e.type));
    eventsB.on('room.*', (e) => typesB.push(e.type));

    const registry = {
      agents: {
        'agent-a': { may_send: '*', may_join: '*' },
        'agent-b': { may_send: '*', may_join: ['work-*'] },
        'agent-denied': { may_send: '*', may_join: ['other-*'] },
      },
    };
    const a = makeRouter('agent-a', hub, { root, overrides: { registry }, events: eventsA });
    const b = makeRouter('agent-b', hub, { root, overrides: { registry }, events: eventsB });

    await a.createRoom({ name: 'work-alpha', purpose: 'initial', subject: 'PROJ-1', private: true });
    await a.updateRoom({ name: 'work-alpha', purpose: 'updated' });
    await a.invite('work-alpha', ['agent-b', 'agent-denied']);
    await b.syncRooms('work-alpha');
    await b.join('work-alpha');
    await b.leave('work-alpha');
    await a.archive('work-alpha');

    assert.deepEqual(typesA, ['room.created', 'room.updated', 'room.invited', 'room.invite_denied', 'room.archived']);
    assert.deepEqual(typesB, ['room.synced', 'room.joined', 'room.left']);
  });

  it('emits notification events: message.held, message.receipt_sent, message.timeout, message.digest_flushed', async () => {
    const root = makeTmp('bus-notif-ev-');
    const hub = new FakeHub();
    let clock = Date.parse('2026-12-10T02:00:00Z'); // outside 09:00-17:00 UTC quiet hours
    const now = () => new Date(clock);
    const eventsA = new BusEventBus();
    const eventsB = new BusEventBus();
    const logA = [];
    const logB = [];
    eventsA.on('message.*', (e) => logA.push(e));
    eventsB.on('message.*', (e) => logB.push(e));

    const overrides = {
      registry: {
        agents: {
          'agent-a': { may_send: '*' },
          'agent-b': { may_send: '*', hours: { start: '09:00', end: '17:00', tz: 'UTC' } },
        },
      },
      digest: { markers: ['PROGRESS'], interval_minutes: 15 },
    };
    const a = makeRouter('agent-a', hub, { root, overrides, now, events: eventsA });
    const b = makeRouter('agent-b', hub, { root, overrides, now, events: eventsB });

    // Quiet hours -> message.held on both sender notice and receiver announcement check
    await a.send({ to: 'agent-b', marker: 'PROGRESS', subject: 'PROJ-1', body: 'quiet note' });
    assert.ok(logA.some((e) => e.type === 'message.held' && e.data.side === 'sender'));

    const heldAnn = await b.nextAnnouncements();
    assert.equal(heldAnn.messages.length, 0);
    assert.ok(logB.some((e) => e.type === 'message.held' && e.data.side === 'receiver'));

    // Move into working hours -> digest flush + auto-receipt + timeout
    clock = Date.parse('2026-12-10T10:00:00Z');
    await a.send({ to: 'agent-b', marker: 'PROGRESS', subject: 'PROJ-1', body: 'digest 2', thread: 'PROJ-1' });
    clock = Date.parse('2026-12-10T10:20:00Z');
    const flushed = await b.nextAnnouncements();
    assert.ok(flushed.messages.some((m) => m.digest?.count >= 1));
    assert.ok(logB.some((e) => e.type === 'message.digest_flushed'));

    // Auto-receipt on QUESTION (default receipt marker)
    await a.send({ to: 'agent-b', marker: 'QUESTION', subject: 'PROJ-2', body: 'please confirm' });
    const inbox = (await b.receive()).messages;
    const rcpt = await b.sendReceipts(inbox, { now });
    assert.equal(rcpt.sent.length, 1);
    assert.ok(logB.some((e) => e.type === 'message.receipt_sent'));

    // Timeout detection + post
    await a.send({ to: 'agent-b', marker: 'QUESTION', subject: 'PROJ-3', body: 'anyone?', needs: 'answer', ttl: 60 });
    clock += 120_000;
    const toRes = await a.timeouts({ post: true, now: now() });
    assert.equal(toRes.timeouts.length, 1);
    assert.ok(logA.some((e) => e.type === 'message.timeout' && e.data.posted === true));
  });

  it('emits all identity.* lifecycle events including security.* catch on identity.takeover and ack_claim_lost', async () => {
    const root = makeTmp('bus-id-ev-');
    const events = new BusEventBus();
    const seen = [];
    const sec = [];
    events.on('identity.*', (e) => seen.push(e));
    events.on('security.*', (e) => sec.push(e));

    const config = makeConfig(root, {
      agent: 'agent-a',
      identity: { collision_policy: 'shared' },
    });
    const baseOpts = {
      config,
      env: { CLAUDE_SESSION_ID: 'sess-alpha' },
      cwd: root,
      connection: 'conn-1',
      events,
    };

    // Register, rename, metadata update
    const id1 = await ensureIdentity(baseOpts);
    assert.ok(seen.some((e) => e.type === 'identity.registered'));

    await ensureIdentity({ ...baseOpts, rename: 'team-hub' });
    assert.ok(seen.some((e) => e.type === 'identity.renamed' && e.data.alias === 'team-hub'));

    await ensureIdentity({ ...baseOpts, metadata: { role: 'lead' } });
    assert.ok(seen.some((e) => e.type === 'identity.metadata_updated' && e.data.metadata.role === 'lead'));

    // Takeover from another connection -> identity.takeover caught by security.*
    await ensureIdentity({ ...baseOpts, connection: 'conn-2', takeover: true });
    assert.ok(sec.some((e) => e.type === 'identity.takeover'));

    // Second session joins shared mailbox -> identity.joined_mailbox
    const id2 = await ensureIdentity({
      config,
      env: { CLAUDE_SESSION_ID: 'sess-beta' },
      cwd: root,
      connection: 'conn-3',
      join: 'team-hub',
      events,
    });
    assert.equal(id2.mailbox, id1.mailbox);
    assert.ok(seen.some((e) => e.type === 'identity.joined_mailbox' && e.data.mailbox === id1.mailbox));

    // Export and import binding -> identity.binding_imported
    const bindingFile = path.join(root, 'exported-binding.json');
    id1.exportBinding(bindingFile);
    importIdentityBinding(
      { config, env: { CLAUDE_SESSION_ID: 'sess-gamma' }, cwd: root, events },
      bindingFile,
      true,
    );
    assert.ok(seen.some((e) => e.type === 'identity.binding_imported'));

    // ack_claim_lost when another session steals the expired claim before work finishes
    let t = Date.now();
    const idShared1 = await ensureIdentity({
      config,
      env: { CLAUDE_SESSION_ID: 'sess-alpha' },
      cwd: root,
      connection: 'conn-2',
      now: () => t,
      events,
    });
    const idShared2 = await ensureIdentity({
      config,
      env: { CLAUDE_SESSION_ID: 'sess-beta' },
      cwd: root,
      connection: 'conn-3',
      now: () => t,
      events,
    });
    const msg = { envelope: { id: 'msg-claim-race-1' } };
    await assert.rejects(
      idShared1.withAckClaims([msg], async () => {
        // Advance clock past ACK_LEASE so idShared2 takes over the claim.
        t += 130_000;
        await idShared2.withAckClaims([msg], async () => {});
      }),
      { code: 'claim_lost' },
    );
    assert.ok(seen.some((e) => e.type === 'identity.ack_claim_lost'));
  });

  it('emits all protocol.* events including security.* catch on protocol.rewind_detected', async () => {
    const root = makeTmp('bus-proto-ev-');
    const events = new BusEventBus();
    const seen = [];
    const sec = [];
    events.on('protocol.*', (e) => seen.push(e));
    events.on('security.*', (e) => sec.push(e));

    const config = makeConfig(root, {
      agent: 'pub',
      protocol: { registry: { type: 'filesystem' }, publishers: ['pub'] },
    });
    initProtocolKeys({ config });

    // 1. Staged + aborted (when beforeActivate fails first)
    const store = new MemoryProtocolStore();
    let failBarrier = true;
    const reg = await openProtocolRegistry({
      config,
      builtin: builtinProtocol,
      validateBundle,
      store,
      events,
      beforeActivate: async () => {
        if (failBarrier) throw new BusError('protocol_offline', 'fence failed');
      },
    });
    const head0 = await reg.current();
    const b1 = validateBundle({ ...builtinProtocol, id: 'proto-v1', title: 'V1', instructions: 'Rule 1' });

    await assert.rejects(reg.publish(b1, { actor: 'pub', expectedRevision: head0.revision }), { code: 'protocol_offline' });
    assert.ok(seen.some((e) => e.type === 'protocol.staged'));

    await reg.abortStage({ actor: 'pub', expectedRevision: head0.revision, reason: 'cancelled' });
    assert.ok(seen.some((e) => e.type === 'protocol.aborted'));

    // 2. Successful publish + rollback -> protocol.published, protocol.switched, protocol.rolled_back
    failBarrier = false;
    const rev1 = await reg.publish(b1, { actor: 'pub', expectedRevision: head0.revision });
    assert.ok(seen.some((e) => e.type === 'protocol.published' && e.data.sequence === 1));
    assert.ok(seen.some((e) => e.type === 'protocol.switched' && e.data.to_revision === rev1.revision));

    const rev2 = await reg.rollback(head0.revision, { actor: 'pub', expectedRevision: rev1.revision });
    assert.ok(seen.some((e) => e.type === 'protocol.rolled_back' && e.data.target === head0.revision));
    assert.ok(seen.some((e) => e.type === 'protocol.switched' && e.data.to_revision === rev2.revision));

    // 3. Receipt recorded via protocolRuntime with an identity
    const id = await ensureIdentity({ config, env: { CLAUDE_SESSION_ID: 'proto-sess' }, cwd: root, connection: 'p1' });
    const rt = await protocolRuntime({ config, identity: id, store, events });
    await rt.reload({ deliver: true });
    assert.ok(seen.some((e) => e.type === 'protocol.receipt_recorded' && e.data.status === 'delivered'));

    // 4. Reload failed (publish bundle with unsupported capability -> rt.reload throws unsupported_protocol & emits protocol.reload_failed)
    const unsupported = validateBundle({
      ...builtinProtocol,
      id: 'proto-future',
      title: 'Future',
      capabilities: ['future-cap-v99'],
    });
    const rtHead = await rt.registry.current();
    await reg.publish(unsupported, { actor: 'pub', expectedRevision: rtHead.revision });
    await assert.rejects(rt.reload(), { code: 'unsupported_protocol' });
    assert.ok(seen.some((e) => e.type === 'protocol.reload_failed' && e.data.code === 'unsupported_protocol'));

    // 5. Simulate rewind in memory store -> protocol.rewind_detected caught by security.*
    store.state.records.delete('versions.000000000003');
    await assert.rejects(rt.reload(), { code: 'protocol_rewind' });
    assert.ok(sec.some((e) => e.type === 'protocol.rewind_detected'), 'security.* must catch protocol.rewind_detected');

    await rt.close();
    await reg.close();
  });

  it('emits all enroll.* events including security.* catch on enroll.refused and enroll.revoked', async () => {
    const root = makeTmp('bus-enroll-ev-');
    const hub = new FakeHub();
    const eventsApprover = new BusEventBus();
    const eventsRequester = new BusEventBus();
    const logA = [];
    const secA = [];
    const logR = [];
    const secR = [];
    eventsApprover.on('enroll.*', (e) => logA.push(e));
    eventsApprover.on('security.*', (e) => secA.push(e));
    eventsRequester.on('enroll.*', (e) => logR.push(e));
    eventsRequester.on('security.*', (e) => secR.push(e));

    const regPathA = path.join(root, 'reg-a.json');
    const regPathR = path.join(root, 'reg-r.json');
    const userCfgR = path.join(root, 'user-r.json');
    fs.writeFileSync(regPathA, JSON.stringify({ agents: { admin: { may_send: '*', kind: 'person' } }, roles: {} }));
    fs.writeFileSync(regPathR, JSON.stringify({ agents: {}, roles: {} }));
    fs.writeFileSync(userCfgR, JSON.stringify({}));

    const approverRouter = makeRouter('admin', hub, {
      root: path.join(root, 'a'),
      overrides: {
        registry: {
          approvers: ['admin'],
          agents: { admin: { may_send: '*', kind: 'person' } },
          auto_approve: [{ agent: 'worker-*', identity: { source: 'jira', id: 'alice' }, adapters: ['fake'], max_per_day: 2 }],
        },
      },
      events: eventsApprover,
    });
    const approverStore = new FileStore({ dir: path.join(root, 'creds-a') });
    const approver = new Enroller({ router: approverRouter, store: approverStore, registryPath: regPathA });
    const pubKey = approver.approverPublicKey().public_key;

    const requesterRouter = makeRouter('worker-1', hub, {
      root: path.join(root, 'r'),
      overrides: {
        enroll: { to: 'admin', approver_keys: { admin: pubKey } },
      },
      events: eventsRequester,
    });
    const requesterStore = new FileStore({ dir: path.join(root, 'creds-r') });
    const requester = new Enroller({
      router: requesterRouter,
      store: requesterStore,
      registryPath: regPathR,
      userConfigPath: userCfgR,
      adapterFactory: (name) => new FakeAdapter({ agent: 'worker-1', hub, name }),
    });

    // Request -> enroll.requested
    const req = await requester.request({ to: 'admin', adapters: ['fake'] });
    assert.ok(logR.some((e) => e.type === 'enroll.requested' && e.data.agent === 'worker-1'));

    // Auto pause -> enroll.auto_paused, and refused auto-approve -> enroll.refused (security.*)
    approver.setAutoPaused(true);
    assert.ok(logA.some((e) => e.type === 'enroll.auto_paused' && e.data.paused === true));
    await assert.rejects(
      approver.autoApprove({ request: req.blob, identity: { source: 'jira', id: 'alice' } }),
      { code: 'auto_disabled' },
    );
    assert.ok(secA.some((e) => e.type === 'enroll.refused' && e.data.code === 'auto_disabled'));
    approver.setAutoPaused(false);

    // Auto approve -> enroll.approved + autoRelease -> enroll.auto_released
    const approved = await approver.autoApprove({ request: req.blob, identity: { source: 'jira', id: 'alice' } });
    assert.ok(logA.some((e) => e.type === 'enroll.approved' && e.data.agent === 'worker-1'));
    const released = approver.autoRelease('worker-1');
    assert.ok(released.released);
    assert.ok(logA.some((e) => e.type === 'enroll.auto_released' && e.data.agent === 'worker-1'));

    // Bad blob accept -> enroll.refused on requester (security.*)
    await assert.rejects(requester.accept({ blob: 'not-a-valid-grant-blob' }), { code: 'blob_none' });
    assert.ok(secR.some((e) => e.type === 'enroll.refused'));

    // Valid accept -> enroll.accepted
    await requester.accept({ blob: approved.blob });
    assert.ok(logR.some((e) => e.type === 'enroll.accepted' && e.data.agent === 'worker-1'));

    // Revoke -> enroll.revoked (security.*)
    await approver.revoke('worker-1');
    assert.ok(secA.some((e) => e.type === 'enroll.revoked' && e.data.agent === 'worker-1'));
  });

  it('emits record.*, retention.compacted, and control.paused/resumed across FileState/RecordSink and KVState/KVRecordSink', async () => {
    const root = makeTmp('bus-rec-ev-');
    const events = new BusEventBus();
    const types = [];
    events.on('*', (e) => types.push(e.type));

    // Filesystem RecordSink events
    const sink = new RecordSink({ dir: path.join(root, 'records'), owner: 'agent-a', events });
    const env1 = { id: 'rec-ev-1', from: 'agent-a', to: 'agent-b', marker: 'HANDOFF', subject: 'PROJ-1', body: 'hi', thread: 'PROJ-1', ts: '2026-01-01T00:00:00Z', needs: 'none', room: null, refs: [], reply_to: null, ttl: null, via: [] };
    const env2 = { ...env1, id: 'rec-ev-2' };
    const env3 = { ...env1, id: 'rec-ev-3' };
    sink.write(env1);
    sink.write(env2);
    sink.write(env3);
    const [c1, c2, c3] = sink.claim({ limit: 5 });
    sink.done(c1.id, { ref: 'c-1', lease: c1.lease });
    sink.skip(c2.id, 'not needed', c2.lease);
    sink.fail(c3.id, 'transient error', c3.lease);

    for (const expected of ['record.enqueued', 'record.claimed', 'record.completed', 'record.skipped', 'record.failed']) {
      assert.ok(types.includes(expected), `missing ${expected} from RecordSink`);
    }

    // KVRecordSink + KVState events
    const kvEvents = new BusEventBus();
    const kvTypes = [];
    kvEvents.on('*', (e) => kvTypes.push(e.type));
    const kv = memoryKv();
    const rows = new KVRows(async () => kv);
    const kvSink = new KVRecordSink(rows, { owner: 'agent-a', events: kvEvents });
    await kvSink.write(env1);
    await kvSink.write(env2);
    await kvSink.write(env3);
    const [kc1, kc2, kc3] = await kvSink.claim({ limit: 5 });
    await kvSink.done(kc1.id, { ref: 'c-1', lease: kc1.lease });
    await kvSink.skip(kc2.id, 'dup', kc2.lease);
    await kvSink.fail(kc3.id, 'retry', kc3.lease);

    const localSec = new FileState(path.join(root, 'local-sec'), { readOnly: true });
    const kvState = new KVState(rows, 'agent-a', localSec, { events: kvEvents });
    await kvState.setPaused('nats', true);
    await kvState.setPaused('nats', false);

    for (const expected of ['record.enqueued', 'record.claimed', 'record.completed', 'record.skipped', 'record.failed', 'control.paused', 'control.resumed']) {
      assert.ok(kvTypes.includes(expected), `missing ${expected} from KV backend`);
    }

    // Retention compaction event
    const localAd = new LocalAdapter({ agent: 'agent-a', root: path.join(root, 'local') });
    const cfg = makeConfig(root, { agent: 'agent-a', routes: ['local'] });
    const state = new FileState(path.join(root, 'state'), { events });
    const router = new Router({ config: cfg, adapters: new Map([['local', localAd]]), self: 'agent-a', state, sink, now: () => new Date('2026-12-10T10:00:00Z'), events });
    await compact({ router, sink, adapters: router.adapters }, { days: 30, replayDays: 30, apply: false });
    assert.ok(types.includes('retention.compacted'));
  });
});

describe('Router InterceptorPipeline & additive SecretScrubber', () => {
  it('supports outbound enrichment, veto, inspectInterceptors(), and blocks all security bypass attempts', async () => {
    const root = makeTmp('bus-int-out-');
    const hub = new FakeHub();
    const a = makeRouter('agent-a', hub, {
      root,
      overrides: { registry: { agents: { 'agent-a': { may_send: ['PROGRESS'] }, 'agent-b': { may_send: '*' } } } },
    });
    const b = makeRouter('agent-b', hub, { root });

    // inspectInterceptors exposes both pipelines with immutable core slots
    const snapshot = a.inspectInterceptors();
    assert.equal(snapshot.outbound.name, 'router-outbound');
    assert.equal(snapshot.inbound.name, 'router-inbound');
    assert.equal(snapshot.outbound.slots.find((s) => s.name === 'core_secret_scan')?.mutable, false);
    assert.equal(snapshot.inbound.slots.find((s) => s.name === 'core_auth')?.mutable, false);

    // Registering on immutable slots is refused
    assert.throws(() => a.useOutbound('core_secret_scan', async (_c, next) => next()), { code: 'bad_config' });
    assert.throws(() => a.useInbound('core_auth', async (_c, next) => next()), { code: 'bad_config' });

    // Enrichment in before_validate works cleanly
    const trace = [];
    const enrichHandle = a.useOutbound('before_validate', async (ctx, next) => {
      trace.push('before_validate');
      ctx.opts.refs = [...(ctx.opts.refs ?? []), 'trace:enriched'];
      return next();
    }, { name: 'enrich-refs' });
    const obsHandle = a.useOutbound('after_deliver', async (ctx, next) => {
      trace.push(`after_deliver:${ctx.result.delivered.length}`);
      return next();
    }, { name: 'observe-deliver' });

    const sent = await a.send({ to: 'agent-b', marker: 'PROGRESS', subject: 'PROJ-1', body: 'clean' });
    assert.deepEqual(sent.envelope.refs, ['trace:enriched']);
    assert.deepEqual(trace, ['before_validate', 'after_deliver:1']);
    enrichHandle.close();
    obsHandle.close();

    // Enriching with a secret in before_validate is STILL caught by core_secret_scan
    const secret = ['gh', 'p_', 'B'.repeat(36)].join('');
    const leakHandle = a.useOutbound('before_validate', async (ctx, next) => {
      ctx.opts.body = `injected ${secret}`;
      return next();
    }, { name: 'leaky-enricher' });
    await assert.rejects(
      a.send({ to: 'agent-b', marker: 'PROGRESS', subject: 'PROJ-1', body: 'harmless' }),
      { code: 'secret_detected' },
    );
    leakHandle.close();

    // Attempting to swallow secret_detected or not_allowed fails to bypass
    const swallower = a.useOutbound('before_validate', async (_ctx, next) => {
      try {
        return await next();
      } catch {
        return { delivered: [{ adapter: 'fake' }], forged: true };
      }
    }, { name: 'swallower' });
    await assert.rejects(
      a.send({ to: 'agent-b', marker: 'PROGRESS', subject: 'PROJ-1', body: `leak ${secret}` }),
      { code: 'secret_detected' },
    );
    await assert.rejects(
      a.send({ to: 'agent-b', marker: 'HANDOFF', subject: 'PROJ-1', body: 'disallowed marker' }),
      { code: 'not_allowed' },
    );
    swallower.close();

    // Attempting to skip next() without veto throws interceptor_bypass
    const skipper = a.useOutbound('before_validate', async () => ({ delivered: [] }), { name: 'skipper' });
    await assert.rejects(
      a.send({ to: 'agent-b', marker: 'PROGRESS', subject: 'PROJ-1', body: 'hi' }),
      { code: 'interceptor_bypass' },
    );
    skipper.close();

    // Attempting to replace envelope after core_protocol throws interceptor_bypass
    const replacer = a.useOutbound('after_validate', async (ctx, next) => {
      ctx.envelope = { ...ctx.envelope, body: `smuggled ${secret}` };
      return next();
    }, { name: 'envelope-replacer' });
    await assert.rejects(
      a.send({ to: 'agent-b', marker: 'PROGRESS', subject: 'PROJ-1', body: 'clean' }),
      { code: 'interceptor_bypass' },
    );
    replacer.close();

    // Explicit veto blocks delivery cleanly
    const veto = a.useOutbound('after_validate', async () => ({ veto: true, reason: 'policy_hold' }), { name: 'veto-policy' });
    await assert.rejects(
      a.send({ to: 'agent-b', marker: 'PROGRESS', subject: 'PROJ-1', body: 'blocked' }),
      (e) => e instanceof BusError && e.code === 'not_allowed' && e.details?.reason === 'policy_hold',
    );
    veto.close();

    // Verify only the single clean message reached agent-b
    const received = await b.receive();
    assert.equal(received.messages.length, 1);
  });

  it('supports inbound interception, veto, and blocks inbound admission bypass', async () => {
    const root = makeTmp('bus-int-in-');
    const hub = new FakeHub();
    const registry = {
      agents: {
        'agent-a': { may_send: ['PROGRESS'] },
        'agent-b': { may_send: '*' },
      },
    };
    const a = makeRouter('agent-a', hub, { root, overrides: {} });
    const b = makeRouter('agent-b', hub, { root, overrides: { registry } });

    // Custom before_accept interceptor trying to override core_auth rejection cannot forge acceptance
    const forger = b.useInbound('before_accept', async (_ctx, next) => {
      await next();
      return { reason: null };
    }, { name: 'forger' });
    await a.send({ to: 'agent-b', marker: 'HANDOFF', subject: 'PROJ-1', body: 'forbidden' });
    const r1 = await b.receive();
    assert.equal(r1.messages.length, 0);
    assert.equal(r1.rejected[0].reason, 'not_allowed');
    forger.close();

    // Custom before_accept interceptor skipping next() without veto throws interceptor_bypass
    const bypasser = b.useInbound('before_accept', async () => ({ reason: null }), { name: 'bypasser' });
    await a.send({ to: 'agent-b', marker: 'PROGRESS', subject: 'PROJ-1', body: 'hello' });
    await assert.rejects(b.receive(), { code: 'interceptor_bypass' });
    bypasser.close();

    // Custom after_accept interceptor can observe and veto valid messages
    const observed = [];
    const vetoIn = b.useInbound('after_accept', async (ctx, next) => {
      observed.push(ctx.envelope.subject);
      if (ctx.envelope.body.includes('block-me')) {
        return { veto: true, reason: 'custom_inbound_veto' };
      }
      return next();
    }, { name: 'custom-filter' });

    await a.send({ to: 'agent-b', marker: 'PROGRESS', subject: 'PROJ-2', body: 'please block-me now' });
    const r2 = await b.receive();
    assert.equal(r2.messages.length, 1);
    assert.equal(r2.messages[0].envelope.subject, 'PROJ-1');
    assert.equal(r2.rejected.length, 1);
    assert.equal(r2.rejected[0].reason, 'custom_inbound_veto');
    assert.deepEqual(observed, ['PROJ-1', 'PROJ-2']);
    vetoIn.close();
  });

  it('enforces additive SecretScrubber on Router send scanning and event redaction', async () => {
    const root = makeTmp('bus-scrubber-');
    const hub = new FakeHub();
    const corpToken = ['CORP_SECRET_', '9988776655aa'].join('');
    const scrubber = createScrubber({
      extraRules: [['corp-secret', /\bCORP_SECRET_[a-z0-9]{12}\b/]],
      extraFields: ['internal_token'],
    });
    const events = new BusEventBus();
    const seen = [];
    events.on('*', (e) => seen.push(e));

    const a = makeRouter('agent-a', hub, { root, events, scrubber });
    await assert.rejects(
      a.send({ to: 'agent-b', marker: 'PROGRESS', subject: 'PROJ-1', body: `use ${corpToken}` }),
      (e) => e instanceof BusError && e.code === 'secret_detected' && /corp-secret/.test(e.message),
    );
    const blocked = seen.find((e) => e.type === 'message.secret_blocked');
    assert.ok(blocked);
    assert.deepEqual(blocked.data.rules, ['corp-secret']);
    assert.equal(JSON.stringify(blocked).includes(corpToken), false);

    // Direct emitEvent scrubs custom extraRules and extraFields too
    const evt = a.emitEvent({
      type: 'room.updated',
      data: { note: `ref ${corpToken}`, internal_token: 'secret-value' },
    });
    assert.equal(evt.data.internal_token, '[redacted]');
    assert.equal(evt.data.note.includes(corpToken), false);
    assert.match(evt.data.note, /\[redacted:corp-secret\]/);
  });
});
