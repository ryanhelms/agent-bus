import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as nodeTest from 'node:test';
import { checkCapabilities, checkCredentialSpec, checkEnrollContract } from '../../lib/adapters/base.mjs';
import { DEFAULTS } from '../../lib/config.mjs';
import { createEnvelope } from '../../lib/envelope.mjs';
import { RecordSink } from '../../lib/records.mjs';
import { Router } from '../../lib/router.mjs';
import { FileState } from '../../lib/state.mjs';
import { deepMerge, sleep } from '../../lib/util.mjs';

/**
 * REUSABLE CONFORMANCE SUITE. An adapter is done when it passes this.
 *
 *   import { conformanceSuite } from './helpers/conformance.mjs';
 *   conformanceSuite('slack', async () => ({
 *     adapters: { a, b, c },            // three adapters on ONE shared store, bound to agent-a, agent-b, agent-c
 *     reopen: (adapter) => newInstance, // a fresh instance bound to the same agent and store (a restart)
 *     drop: async (adapter) => {},      // only with { reconnect: true }: cut that adapter's live connection
 *     cleanup: async () => {},
 *   }), { reconnect: true });
 *
 * `conformanceSuite` tests the adapter alone. `routerConformance` runs the room flows through
 * the Router, where INVITE delivery and member-only fan-out live. Both are run against the fake
 * and `local` adapters by test/conformance.test.mjs.
 */
export const AGENTS = { a: 'agent-a', b: 'agent-b', c: 'agent-c' };

let counter = 0;
export const mk = (over = {}) => createEnvelope({
  from: AGENTS.a,
  to: AGENTS.b,
  marker: 'PROGRESS',
  subject: 'PROJ-1',
  body: `message ${++counter}`,
  ...over,
});

async function eventually(fn, ms = 4000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) assert.fail('timed out waiting');
    await sleep(25);
  }
}

const inbox = (adapter, filter = {}) => adapter.history({ address: adapter.agent, ...filter });
const rejects = (promise, code) => assert.rejects(
  promise,
  (e) => e.code === code || assert.fail(`expected error code ${code}, got ${e.code}: ${e.message}`),
);
const membersOf = async (adapter, room) => (await adapter.members(room))
  .filter((m) => m.status === 'member')
  .map((m) => m.address)
  .sort();
const peers = async (adapter, room) => (await membersOf(adapter, room)).filter((m) => m !== adapter.agent);

export function conformanceSuite(label, factory, { describe = nodeTest.describe, it = nodeTest.it, reconnect = false } = {}) {
  const t = (name, fn) => it(name, async () => {
    const f = await factory();
    try { await fn(f.adapters, f); } finally { await f.cleanup?.(); }
  });

  describe(`conformance: ${label}`, () => {
    t('reports its capabilities', async ({ a }) => {
      const caps = checkCapabilities(a.capabilities());
      assert.ok(caps.max_size > 0);
    });

    // ---- enrollment contract: what the adapter needs to connect, and how an agent is given it ----
    t('declares what it needs to connect (credentialSpec) and implements the enrollment contract', async ({ a }) => {
      checkEnrollContract(a);
      const spec = checkCredentialSpec(await a.credentialSpec());
      if (spec.some((c) => c.scope === 'per-agent')) {
        assert.equal(typeof a.mint, 'function', 'a per-agent credential needs a mint() hook');
      }
    });

    t('issue() returns only declared credentials, and refuses when a required one is missing', async ({ a }) => {
      const spec = await a.credentialSpec();
      const names = new Set(spec.map((c) => c.name));
      const full = { get: (n) => (names.has(n) ? `conformance-value-${n}` : undefined) };
      const issued = await a.issue({ agent: AGENTS.b, role: null }, full);
      assert.ok(issued && typeof issued.credentials === 'object' && typeof issued.config === 'object', 'issue() returns { credentials, config }');
      for (const [n, v] of Object.entries(issued.credentials)) {
        assert.ok(names.has(n), `issued an undeclared credential ${n}`);
        assert.equal(typeof v, 'string');
      }
      for (const c of spec.filter((x) => x.scope === 'shared' && x.required)) {
        assert.ok(c.name in issued.credentials, `a shared required credential (${c.name}) is issued when the approver has it`);
      }
      if (spec.some((c) => c.scope === 'shared' && c.required)) {
        await assert.rejects(
          a.issue({ agent: AGENTS.b, role: null }, { get: () => undefined }),
          (e) => e.code === 'credential_missing' && !/conformance-value/.test(e.message),
        );
      }
      assert.ok(!JSON.stringify(issued.config).includes('conformance-value'), 'config carries no secret');
    });

    t('onEnroll() and onRevoke() return what a person must still do', async ({ a }) => {
      const spec = await a.credentialSpec();
      const { config } = await a.issue({ agent: AGENTS.b, role: null }, { get: (n) => `conformance-value-${n}` });
      const enrolled = await a.onEnroll({ agent: AGENTS.b, role: null, config, credentials: spec.map((c) => c.name) });
      assert.ok(enrolled && typeof enrolled.config === 'object' && Array.isArray(enrolled.steps), 'onEnroll() returns { config, steps }');
      const revoked = await a.onRevoke({ agent: AGENTS.b, credentials: spec.map((c) => c.name) });
      assert.ok(revoked && Array.isArray(revoked.rotate) && Array.isArray(revoked.notes), 'onRevoke() returns { rotate, notes }');
      const names = new Set(spec.map((c) => c.name));
      for (const n of revoked.rotate) assert.ok(names.has(n), `onRevoke() names an undeclared credential ${n}`);
    });

    t('round trip: what one agent sends, another reads unchanged', async ({ a, b }) => {
      const env = mk({ body: 'line one\nline two', refs: ['https://example.test/x'], needs: 'ack', ttl: 600 });
      const receipt = await a.send(env);
      assert.equal(receipt.id, env.id);
      const got = await inbox(b);
      assert.equal(got.length, 1);
      assert.deepEqual({ ...got[0].envelope }, { ...env });
      const sent = await a.history({ address: AGENTS.a, box: 'outbox' });
      assert.equal(sent.length, 1);
      assert.equal(sent[0].envelope.id, env.id);
    });

    t('a message to one agent is not in another agent inbox', async ({ a, c }) => {
      await a.send(mk());
      assert.equal((await inbox(c)).length, 0);
    });

    t('subscribe delivers a new message (push, or polling that looks like push)', async ({ a, b }) => {
      const seen = [];
      const sub = await b.subscribe({ address: AGENTS.b }, (item) => { seen.push(item.envelope.id); });
      try {
        await sleep(100);
        const env = mk();
        await a.send(env);
        await eventually(() => seen.length >= 1);
        await sleep(150);
        assert.deepEqual(seen, [env.id], 'exactly one delivery');
      } finally { sub.close(); }
    });

    t('subscribe retries a message when onInbound throws without advancing the cursor', async ({ a, b }) => {
      const seen = [];
      let failedOnce = false;
      const sub = await b.subscribe({ address: AGENTS.b }, async (item) => {
        if (!failedOnce) {
          failedOnce = true;
          throw new Error('transient callback failure');
        }
        seen.push(item.envelope.id);
      });
      try {
        await sleep(100);
        const first = mk({ body: 'retry-first' });
        const second = mk({ body: 'retry-second' });
        await a.send(first);
        await eventually(() => failedOnce);
        await a.send(second);
        await eventually(() => seen.includes(first.id) && seen.includes(second.id));
        assert.deepEqual(seen, [first.id, second.id]);
      } finally { sub.close(); }
    });

    t('order within a thread is send order', async ({ a, b }) => {
      const sent = [];
      for (let i = 0; i < 8; i++) {
        const e = mk({ thread: i % 2 ? 'PROJ-2' : 'PROJ-1', body: `n${i}` });
        sent.push(e);
        await a.send(e);
      }
      const t1 = await inbox(b, { thread: 'PROJ-1' });
      assert.deepEqual(t1.map((x) => x.envelope.id), sent.filter((e) => e.thread === 'PROJ-1').map((e) => e.id));
    });

    t('a repeated id is delivered once', async ({ a, b }) => {
      const env = mk();
      const first = await a.send(env);
      const second = await a.send(env);
      assert.equal((await inbox(b)).length, 1);
      assert.equal(first.duplicate, false);
      assert.equal(second.duplicate, true);
    });

    t('a repeated id after reopening the sender is still delivered once', async ({ a, b }, f) => {
      const env = mk({ body: 'restart-dedupe' });
      const first = await a.send(env);
      assert.equal(first.duplicate, false);
      const reopened = f.reopen(a);
      await reopened.send(env);
      assert.equal((await inbox(b)).filter((x) => x.envelope.id === env.id).length, 1);
    });

    t('a body over max_size is refused, one at max_size is accepted', async ({ a, b }) => {
      const max = a.capabilities().max_size;
      await rejects(a.send(mk({ body: 'x'.repeat(max + 1) })), 'too_large');
      await a.send(mk({ body: 'x'.repeat(max) }));
      assert.equal((await inbox(b)).length, 1);
    });

    t('sender identity: the receiver learns who sent it, and no one can send as another agent', async ({ a, b }) => {
      await a.send(mk());
      const [got] = await inbox(b);
      assert.equal(b.identity(got.raw), AGENTS.a);
      const forged = mk({ from: AGENTS.b, to: AGENTS.b });
      let landed = null;
      try {
        await a.send(forged);
        landed = (await inbox(b)).find((x) => x.envelope.id === forged.id);
      } catch (e) {
        assert.equal(e.code, 'identity');
      }
      if (landed) assert.notEqual(b.identity(landed.raw), AGENTS.b, 'a forged sender must not authenticate');
    });

    t('resume: reading after a cursor gives what is new, with no repeats', async ({ a, b }, f) => {
      const first = [mk(), mk(), mk()];
      for (const e of first) await a.send(e);
      const seen = await inbox(b);
      assert.equal(seen.length, 3);
      const cursor = seen.at(-1).cursor;
      const b2 = f.reopen(b);
      const more = [mk(), mk()];
      for (const e of more) await a.send(e);
      const after = await b2.history({ address: AGENTS.b }, cursor);
      assert.deepEqual(after.map((x) => x.envelope.id), more.map((e) => e.id));
      assert.deepEqual(await b2.history({ address: AGENTS.b }, after.at(-1).cursor), []);
    });

    if (reconnect) {
      t('reconnect: after a dropped connection nothing is lost and nothing repeats', async ({ a, b }, f) => {
        const seen = [];
        const sub = await b.subscribe({ address: AGENTS.b }, (item) => { seen.push(item.envelope.id); });
        try {
          const sent = [];
          const send = async (n) => { for (let i = 0; i < n; i++) { const e = mk(); sent.push(e.id); await a.send(e); } };
          await sleep(100);
          await send(3);
          await eventually(() => seen.length >= 3);
          await f.drop(b);
          await send(4);
          await eventually(() => seen.length >= 7);
          await send(2);
          await eventually(() => seen.length >= 9);
          await sleep(200);
          assert.deepEqual(seen, sent, 'every message once, in order');
        } finally { sub.close(); }
      });
    }

    // ----- rooms -----
    t('rooms: create is idempotent and the room is listed', async ({ a, b }) => {
      const first = await a.createRoom({ name: 'work-proj-1', purpose: 'p', subject: 'PROJ-1', private: true });
      assert.equal(first.created, true);
      assert.equal(first.room.state, 'open');
      assert.equal(first.room.owner, AGENTS.a);
      const privateListing = a.capabilities().private_room_visibility === 'members';
      if (privateListing) {
        await rejects(b.createRoom({ name: 'work-proj-1', purpose: 'other' }), 'name_unavailable');
        assert.deepEqual(await b.listRooms(), []);
      }
      const again = await (privateListing ? a : b).createRoom({ name: 'work-proj-1', purpose: 'other' });
      assert.equal(again.created, false);
      assert.equal(again.room.owner, AGENTS.a);
      assert.equal(again.room.purpose, 'p');
      assert.deepEqual((await a.listRooms()).map((r) => r.name), ['work-proj-1']);
      assert.deepEqual(await membersOf(a, 'work-proj-1'), [AGENTS.a]);
    });

    t('rooms: a private room needs an invitation; invite then join makes a member', async ({ a, b, c }) => {
      await a.createRoom({ name: 'war-room', private: true });
      await rejects(b.join('war-room'), 'not_invited');
      await rejects(b.invite('war-room', [AGENTS.c]), 'not_member');
      const inv = await a.invite('war-room', [AGENTS.b, 'bad address!']);
      assert.deepEqual(inv.map((r) => r.status), ['invited', 'invalid_address']);
      assert.equal((await a.invite('war-room', [AGENTS.b]))[0].status, 'already_invited');
      assert.deepEqual(await membersOf(a, 'war-room'), [AGENTS.a], 'an invitee is not a member until it joins');
      await b.join('war-room');
      await b.join('war-room');
      assert.deepEqual(await membersOf(a, 'war-room'), [AGENTS.a, AGENTS.b]);
      assert.equal((await a.invite('war-room', [AGENTS.b]))[0].status, 'already_member');
      await rejects(c.join('war-room'), 'not_invited');
    });

    t('rooms: a public room can be joined without an invitation', async ({ a, c }) => {
      await a.createRoom({ name: 'lounge', private: false });
      await c.join('lounge');
      assert.deepEqual(await membersOf(a, 'lounge'), [AGENTS.a, AGENTS.c]);
    });

    t('rooms: a room message reaches members only', async ({ a, b, c }) => {
      await a.createRoom({ name: 'work-proj-1', private: true });
      await a.invite('work-proj-1', [AGENTS.b]);
      await b.join('work-proj-1');
      const env = mk({ room: 'work-proj-1', to: 'work-proj-1', body: 'for members' });
      await a.send(env, { recipients: await peers(a, 'work-proj-1') });
      assert.deepEqual((await inbox(b, { room: 'work-proj-1' })).map((x) => x.envelope.id), [env.id]);
      assert.equal((await inbox(c)).length, 0);
      await rejects(c.send(mk({ from: AGENTS.c, room: 'work-proj-1', to: 'work-proj-1' })), 'not_member');
      await rejects(a.send(mk({ room: 'no-such-room', to: 'no-such-room' })), 'no_room');
    });

    t('rooms: after leaving, a member gets nothing and cannot post', async ({ a, b }) => {
      await a.createRoom({ name: 'work-proj-1', private: true });
      await a.invite('work-proj-1', [AGENTS.b]);
      await b.join('work-proj-1');
      await a.send(mk({ room: 'work-proj-1', to: 'work-proj-1' }), { recipients: await peers(a, 'work-proj-1') });
      assert.equal((await inbox(b)).length, 1);
      await b.leave('work-proj-1');
      assert.deepEqual(await peers(a, 'work-proj-1'), []);
      await a.send(mk({ room: 'work-proj-1', to: 'work-proj-1' }), { recipients: await peers(a, 'work-proj-1') });
      assert.equal((await inbox(b)).length, 1, 'nothing new after leaving');
      await rejects(b.send(mk({ from: AGENTS.b, to: AGENTS.a, room: 'work-proj-1' })), 'not_member');
      await rejects(b.join('work-proj-1'), 'not_invited');
    });

    t('rooms: archive makes the room read-only, and only the owner may archive', async ({ a, b }) => {
      await a.createRoom({ name: 'work-proj-1', private: false });
      await b.join('work-proj-1');
      await rejects(b.archive('work-proj-1'), 'forbidden');
      const env = mk({ room: 'work-proj-1', to: 'work-proj-1' });
      await a.send(env, { recipients: [AGENTS.b] });
      const archived = await a.archive('work-proj-1');
      assert.equal(archived.state, 'archived');
      await a.archive('work-proj-1');
      await rejects(a.send(mk({ room: 'work-proj-1', to: 'work-proj-1' })), 'room_archived');
      await rejects(a.invite('work-proj-1', [AGENTS.c]), 'room_archived');
      await rejects(b.join('work-proj-1'), 'room_archived');
      assert.deepEqual((await inbox(b, { room: 'work-proj-1' })).map((x) => x.envelope.id), [env.id], 'history stays readable');
      assert.deepEqual((await a.listRooms({ state: 'archived' })).map((r) => r.name), ['work-proj-1']);
      assert.deepEqual(await a.listRooms({ state: 'open' }), []);
    });
  });
}

/** Build a Router over one agent's adapter, sharing the state and record directories. */
export function routerFor(adapter, { dir, overrides = {}, now } = {}) {
  const config = deepMerge(structuredClone(DEFAULTS), {
    routes: [adapter.name],
    root: dir,
    record: { queue_dir: path.join(dir, 'records') },
    ...overrides,
  });
  const state = new FileState(path.join(dir, 'state'));
  const sink = new RecordSink({ dir: config.record.queue_dir, ticketPattern: config.record.ticket_pattern });
  return new Router({ config, adapters: new Map([[adapter.name, adapter]]), self: adapter.agent, state, sink, now });
}

export function routerConformance(label, factory, { describe = nodeTest.describe, it = nodeTest.it } = {}) {
  const t = (name, fn) => it(name, async () => {
    const f = await factory();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-bus-rc-'));
    try {
      const r = {
        a: routerFor(f.adapters.a, { dir }),
        b: routerFor(f.adapters.b, { dir }),
        c: routerFor(f.adapters.c, { dir }),
      };
      await fn(r, f.adapters, dir);
    } finally {
      await f.cleanup?.();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  describe(`conformance (rooms through the router): ${label}`, () => {
    t('invite delivers an INVITE to the invitee and wakes its subscription', async (r, ad) => {
      await r.a.createRoom({ name: 'work-proj-1', purpose: 'discuss PROJ-1', subject: 'PROJ-1' });
      const woke = [];
      const sub = await ad.b.subscribe({ address: AGENTS.b }, (item) => { woke.push(item.envelope); });
      try {
        await sleep(100);
        const res = await r.a.invite('work-proj-1', [AGENTS.b]);
        assert.equal(res[0].status, 'invited');
        assert.equal(res[0].invite_sent, true);
        await eventually(() => woke.length >= 1);
        assert.equal(woke[0].marker, 'INVITE');
        assert.equal(woke[0].room, 'work-proj-1');
        assert.ok(woke[0].refs.includes('room:work-proj-1'));
        assert.equal(woke[0].from, AGENTS.a);
      } finally { sub.close(); }
      const { messages } = await r.b.receive();
      assert.deepEqual(messages.map((m) => m.envelope.marker), ['INVITE']);
    });

    t('join, then a room message reaches members only; leave stops delivery', async (r) => {
      await r.a.createRoom({ name: 'work-proj-1' });
      await r.a.invite('work-proj-1', [AGENTS.b]);
      await r.b.join('work-proj-1');
      await r.a.send({ to: 'work-proj-1', room: 'work-proj-1', marker: 'PROGRESS', subject: 'PROJ-1', body: 'one' });
      const b1 = (await r.b.receive()).messages.filter((m) => m.envelope.marker === 'PROGRESS');
      assert.equal(b1.length, 1);
      assert.equal((await r.c.receive()).messages.length, 0);
      await r.b.leave('work-proj-1');
      await r.a.send({ to: 'work-proj-1', room: 'work-proj-1', marker: 'PROGRESS', subject: 'PROJ-1', body: 'two' });
      await r.b.markHandled((await r.b.receive()).messages);
      assert.deepEqual((await r.b.receive()).messages, []);
    });

    t('archive makes the room read-only and tells the members', async (r) => {
      await r.a.createRoom({ name: 'work-proj-1', private: false });
      await r.b.join('work-proj-1');
      await r.a.archive('work-proj-1');
      await assert.rejects(
        r.a.send({ to: 'work-proj-1', room: 'work-proj-1', marker: 'PROGRESS', subject: 'PROJ-1', body: 'x' }),
        (e) => e.code === 'room_archived',
      );
      const markers = (await r.b.receive()).messages.map((m) => m.envelope.marker);
      assert.ok(markers.includes('ROOM-ARCHIVED'));
    });

    t('a repeated create with the same name is idempotent', async (r) => {
      const one = await r.a.createRoom({ name: 'work-proj-1', purpose: 'first' });
      const scoped = [...r.a.adapters.values()].some((a) => a.capabilities().private_room_visibility === 'members');
      if (scoped) {
        await assert.rejects(r.b.createRoom({ name: 'work-proj-1', purpose: 'second' }), (err) => err.code === 'name_unavailable');
      }
      const two = await (scoped ? r.a : r.b).createRoom({ name: 'work-proj-1', purpose: 'second' });
      assert.equal(one.created, true);
      assert.equal(two.created, false);
      assert.equal(two.room.owner, AGENTS.a);
      assert.equal((await r.a.listRooms()).length, 1);
    });
  });
}
