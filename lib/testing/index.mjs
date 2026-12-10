/**
 * Unified Testing, Fakes, and Reusable Conformance Suites (`agent-bus/testing`).
 *
 * Intentionally avoids any top-level `node:test` import so external runners and
 * scripts can import fakes or pass custom `{ describe, it }` hooks cleanly.
 */

import assert from 'node:assert/strict';
import { FakeAdapter, FakeHub } from '../adapters/fake.mjs';
import { createEnvelope } from '../envelope.mjs';
import { BackboneExtension, checkExtension, checkExtensionCapabilities } from '../extensions/base.mjs';
import { FakeExtension } from '../extensions/fake.mjs';
import { ExtensionHost, MemoryExtensionStore, createAdapterEventSource } from '../extensions/host.mjs';
import {
  checkHarnessAdapter,
  collectHarnessEnvVars,
  createHarnessRegistry,
  identityEnvironment,
  mcpHostEnvironment,
  normalizedHost,
} from '../identity-host.mjs';
import { ProtocolStore, checkProtocolKey, protocolRecordBytes } from '../protocol-store.mjs';
import { checkRecordSink } from '../record-sink-base.mjs';
import { registerSecret, unregisterSecret } from '../secrets.mjs';
import { checkStateStore } from '../state-base.mjs';

export {
  FakeAdapter,
  FakeHub,
  FakeExtension,
  MemoryExtensionStore,
  createAdapterEventSource,
};

/**
 * In-memory ProtocolStore implementing the full ProtocolStore SPI for unit tests
 * and protocol conformance verification.
 */
export class MemoryProtocolStore extends ProtocolStore {
  #backing;
  #subscribers = new Set();

  constructor({ backing } = {}) {
    super();
    this.#backing = backing ?? {
      records: new Map(),
      subscribers: new Set(),
    };
  }

  get type() {
    return 'memory';
  }

  async read(key) {
    checkProtocolKey(key);
    if (!this.#backing.records.has(key)) return null;
    return structuredClone(this.#backing.records.get(key));
  }

  async create(key, value) {
    checkProtocolKey(key);
    protocolRecordBytes(value);
    if (this.#backing.records.has(key)) return false;
    this.#backing.records.set(key, structuredClone(value));
    if (key.startsWith('versions.')) {
      for (const wake of [...this.#backing.subscribers]) {
        try {
          wake();
        } catch {}
      }
    }
    return true;
  }

  async receipt(key, value, keep) {
    checkProtocolKey(key);
    protocolRecordBytes(value);
    const existing = this.#backing.records.has(key)
      ? structuredClone(this.#backing.records.get(key))
      : null;
    if (existing && keep(existing, value)) return existing;
    const stored = structuredClone(value);
    this.#backing.records.set(key, stored);
    return structuredClone(stored);
  }

  async receiptKeys() {
    return [...this.#backing.records.keys()].filter((k) => k.startsWith('receipts.'));
  }

  async subscribe(wake) {
    this.#backing.subscribers.add(wake);
    this.#subscribers.add(wake);
    return () => {
      this.#backing.subscribers.delete(wake);
      this.#subscribers.delete(wake);
    };
  }

  async close() {
    for (const wake of this.#subscribers) {
      this.#backing.subscribers.delete(wake);
    }
    this.#subscribers.clear();
  }
}

function withRunner(opts, register) {
  if (opts?.describe && opts?.it) {
    register({ describe: opts.describe, it: opts.it });
    return;
  }
  if (typeof opts?.test === 'function') {
    register({ describe: (_name, fn) => fn(), it: opts.test });
    return;
  }
  return import('node:test').then((mod) => {
    register({ describe: mod.describe, it: mod.it });
  });
}

let seqCounter = 0;
function mkEnvelope(over = {}) {
  seqCounter += 1;
  return createEnvelope({
    from: 'agent-a',
    to: 'agent-b',
    marker: 'PROGRESS',
    subject: `PROJ-1 item ${seqCounter}`,
    body: `conformance payload ${seqCounter}`,
    ...over,
  });
}

function makeMemorySource(name = 'nats') {
  const events = [];
  const published = [];
  return {
    name,
    events,
    published,
    push(event) {
      const seq = event.seq ?? events.length + 1;
      const item = { seq, cursor: String(seq).padStart(16, '0'), ts: new Date().toISOString(), source: name, ...event };
      events.push(item);
      return item;
    },
    async readAfter(seq = 0, limit = 64) {
      return events.filter((e) => e.seq > seq).slice(0, limit);
    },
    async publish(envelope, meta) {
      published.push({ envelope, meta });
      const seq = events.length + 1;
      events.push({
        seq,
        cursor: String(seq).padStart(16, '0'),
        kind: 'post',
        ts: envelope.ts,
        envelope,
        targets: [envelope.to],
        source: name,
      });
      return { adapter: name, id: envelope.id, duplicate: false, delivered: [envelope.to] };
    },
    async health() {
      return { ok: true };
    },
    async close() {},
  };
}

async function openExtensionHarness(createExtension) {
  const raw = await createExtension();
  if (raw instanceof BackboneExtension) {
    return { extension: raw, readDelivered: null, injectInbound: null, cleanup: async () => {} };
  }
  return {
    extension: raw.extension,
    readDelivered: raw.readDelivered ?? null,
    injectInbound: raw.injectInbound ?? null,
    cleanup: raw.cleanup ?? (async () => {}),
  };
}

/**
 * Reusable BackboneExtension conformance suite (free of top-level `node:test`).
 */
export function extensionConformance(createExtension, opts = {}) {
  const label = opts.label ?? 'extension';
  return withRunner(opts, ({ describe, it }) => {
    const run = (name, fn) => it(name, async () => {
      const h = await openExtensionHarness(createExtension);
      try {
        await fn(h);
      } finally {
        await h.extension.stop().catch(() => {});
        await h.cleanup?.();
      }
    });

    describe(`extension conformance: ${label}`, () => {
      run('implements BackboneExtension contract and valid capabilities()', async ({ extension }) => {
        checkExtension(extension);
        const caps = checkExtensionCapabilities(extension.capabilities(), extension.name);
        assert.equal(typeof extension.name, 'string');
        assert.equal(typeof caps.replicate, 'boolean');
      });

      run('supports start(), health(), and idempotent stop() lifecycle', async ({ extension }) => {
        await extension.start({});
        assert.equal(extension.started, true);
        const h = await extension.health();
        assert.equal(h.ok, true);
        await extension.stop();
        assert.equal(extension.started, false);
        await extension.stop();
      });

      run('delivers canonical events idempotently without duplicating repeated sequences or ids', async ({ extension, readDelivered }) => {
        const source = makeMemorySource();
        const host = new ExtensionHost({ extensions: [extension], eventSource: source, store: new MemoryExtensionStore(), pollMs: 0 });
        await host.start();
        try {
          const env = mkEnvelope({ body: 'idempotent delivery' });
          const evt = source.push({ kind: 'post', envelope: env, targets: ['agent-b'] });
          await host.syncOnce();
          await extension.onEvent({ ...evt, envelope: extension.mode === 'tap' ? env : extension.stampEnvelope(env) }, {});
          await host.syncOnce();
          const st = await host.status();
          assert.equal(st.extensions[extension.name].checkpoint.seq, 1);
          assert.equal(st.extensions[extension.name].stats.delivered, 1);
          if (readDelivered) {
            const delivered = await readDelivered();
            assert.equal(delivered.filter((d) => (d.envelope?.id ?? d.id) === env.id).length, 1);
          }
        } finally {
          await host.close();
        }
      });

      run('enforces via loop prevention on outbound and bridged inbound paths', async ({ extension, readDelivered, injectInbound }) => {
        const env = mkEnvelope({ body: 'loop guard' });
        assert.equal(extension.shouldSkipLoop(env), false);
        const stamped = extension.stampEnvelope(env);
        assert.equal(extension.shouldSkipLoop(stamped), true);

        const source = makeMemorySource();
        const host = new ExtensionHost({ extensions: [extension], eventSource: source, store: new MemoryExtensionStore(), pollMs: 0 });
        await host.start();
        try {
          source.push({ kind: 'post', envelope: stamped, targets: ['agent-b'] });
          await host.syncOnce();
          const st = await host.status();
          assert.equal(st.extensions[extension.name].stats.skipped_loop, 1);
          assert.equal(st.extensions[extension.name].stats.delivered, 0);
          assert.equal(st.extensions[extension.name].checkpoint.seq, 1);
          if (readDelivered) {
            assert.equal((await readDelivered()).filter((d) => (d.envelope?.id ?? d.id) === stamped.id).length, 0);
          }

          if (extension.mode === 'bridge' && extension.capabilities().ingest && injectInbound) {
            const loopedInbound = mkEnvelope({ via: [source.name], body: 'already from backbone' });
            await injectInbound(loopedInbound);
            const freshInbound = mkEnvelope({ via: [], body: 'fresh inbound from external product' });
            await injectInbound(freshInbound);
            await host.syncOnce();

            assert.equal(source.published.some((p) => p.envelope.id === loopedInbound.id), false);
            const bridged = source.published.find((p) => p.envelope.id === freshInbound.id);
            assert.ok(bridged, 'fresh inbound envelope must be bridged onto backbone');
            assert.ok(bridged.envelope.via.includes(extension.name), 'bridged envelope must stamp via');

            await host.syncOnce();
            const after = await host.status();
            assert.equal(after.extensions[extension.name].stats.skipped_loop, 2);
          }
        } finally {
          await host.close();
        }
      });

      run('isolates sibling extension faults and respects pause/resume kill-switch', async ({ extension, readDelivered }) => {
        const source = makeMemorySource();
        const failing = new FakeExtension({
          name: 'failing-sibling',
          mode: 'replicate',
          failOn: () => true,
        });
        const host = new ExtensionHost({
          extensions: [failing, extension],
          eventSource: source,
          store: new MemoryExtensionStore(),
          pollMs: 0,
        });
        await host.start();
        try {
          const first = mkEnvelope({ body: 'survives sibling fault' });
          source.push({ kind: 'post', envelope: first, targets: ['agent-b'] });
          await host.syncOnce();

          let st = await host.status();
          assert.equal(st.extensions['failing-sibling'].healthy, false);
          assert.equal(st.extensions[extension.name].healthy, true);
          assert.equal(st.extensions[extension.name].stats.delivered, 1);

          await host.pause(extension.name);
          const whilePaused = mkEnvelope({ body: 'sent while paused' });
          source.push({ kind: 'post', envelope: whilePaused, targets: ['agent-b'] });
          await host.syncOnce();
          st = await host.status();
          assert.equal(st.extensions[extension.name].stats.delivered, 1);

          await host.resume(extension.name);
          await host.syncOnce();
          st = await host.status();
          assert.equal(st.extensions[extension.name].stats.delivered, 2);
          if (readDelivered) {
            const ids = (await readDelivered()).map((d) => d.envelope?.id ?? d.id);
            assert.ok(ids.includes(first.id) && ids.includes(whilePaused.id));
          }
        } finally {
          await host.close();
        }
      });

      run('scrubs registered runtime secrets and token-shaped values before extension sink and status', async ({ extension, readDelivered }) => {
        const runtimeSecret = 'conformance-registered-secret-998877';
        const tokenLike = ['gh', 'p_', 'ConformanceTestToken0123456789012345'].join('');
        registerSecret(runtimeSecret);
        const source = makeMemorySource();
        const host = new ExtensionHost({ extensions: [extension], eventSource: source, store: new MemoryExtensionStore(), pollMs: 0 });
        await host.start();
        try {
          const env = mkEnvelope({ body: `secret=${runtimeSecret} token=${tokenLike}` });
          source.push({ kind: 'post', envelope: env, targets: ['agent-b'] });
          await host.syncOnce();

          const st = JSON.stringify(await host.status());
          const hl = JSON.stringify(await host.health());
          assert.equal(st.includes(runtimeSecret), false);
          assert.equal(st.includes(tokenLike), false);
          assert.equal(hl.includes(runtimeSecret), false);
          assert.equal(hl.includes(tokenLike), false);

          if (readDelivered) {
            const serialized = JSON.stringify(await readDelivered());
            assert.equal(serialized.includes(runtimeSecret), false);
            assert.equal(serialized.includes(tokenLike), false);
            assert.match(serialized, /\[redacted/);
          }
        } finally {
          unregisterSecret(runtimeSecret);
          await host.close();
        }
      });
    });
  });
}

/**
 * Reusable StateStore SPI conformance suite.
 * `factory()` returns a `StateStore` or `{ store, cleanup? }`.
 */
export function stateStoreConformance(label, factory, opts = {}) {
  return withRunner(opts, ({ describe, it }) => {
    const run = (name, fn) => it(name, async () => {
      const raw = await factory();
      const store = raw?.store ?? raw;
      const cleanup = raw?.cleanup ?? (async () => {});
      try {
        await fn(store);
      } finally {
        await store?.close?.();
        await cleanup();
      }
    });

    describe(`state store conformance: ${label}`, () => {
      run('satisfies checkStateStore contract', async (store) => {
        checkStateStore(store);
      });

      run('tracks floors and performs CAS advanceFloor without regression', async (store) => {
        assert.equal(await store.floor('agent-a', 'local'), undefined);
        await store.setFloor('agent-a', 'local', '000010');
        assert.equal(await store.floor('agent-a', 'local'), '000010');
        await store.advanceFloor('agent-a', 'local', 'wrong', '000020');
        assert.equal(await store.floor('agent-a', 'local'), '000010');
        await store.advanceFloor('agent-a', 'local', '000010', '000020');
        assert.equal(await store.floor('agent-a', 'local'), '000020');
      });

      run('tracks handled, announced, receipted, timed-out, rejection, and once markers idempotently', async (store) => {
        assert.equal(await store.isHandled('agent-a', 'msg-1'), false);
        assert.equal(await store.markHandled('agent-a', 'msg-1', 'reply'), true);
        assert.equal(await store.markHandled('agent-a', 'msg-1', 'ack'), false);
        assert.equal(await store.isHandled('agent-a', 'msg-1'), true);
        assert.equal(await store.handledHow('agent-a', 'msg-1'), 'reply');

        assert.equal(await store.isAnnounced('agent-a', 'msg-2'), false);
        assert.equal(await store.markAnnounced('agent-a', 'msg-2'), true);
        assert.equal(await store.markAnnounced('agent-a', 'msg-2'), false);
        assert.equal(await store.isAnnounced('agent-a', 'msg-2'), true);

        const claimed = await store.claimAnnouncements('agent-a', [
          { digest: 'd1', group: [{ envelope: { id: 'msg-3' } }] },
          { digest: 'd2', group: [{ envelope: { id: 'msg-4' } }] },
        ], 1);
        assert.equal(claimed.length, 1);
        assert.equal(claimed[0].digest, 'd1');
        assert.equal(await store.isAnnounced('agent-a', 'msg-3'), true);
        assert.equal(await store.isAnnounced('agent-a', 'msg-4'), false);

        assert.equal(await store.isReceipted('agent-a', 'msg-5'), false);
        assert.equal(await store.markReceipted('agent-a', 'msg-5'), true);
        assert.equal(await store.isReceipted('agent-a', 'msg-5'), true);

        assert.equal(await store.isTimedOut('agent-a', 'msg-6'), false);
        assert.equal(await store.markTimedOut('agent-a', 'msg-6'), true);
        assert.equal(await store.isTimedOut('agent-a', 'msg-6'), true);

        assert.equal(await store.rejection('agent-a', 'local', 'cur-1'), undefined);
        await store.rejection('agent-a', 'local', 'cur-1', 'not_allowed');
        assert.equal(await store.rejection('agent-a', 'local', 'cur-1'), 'not_allowed');

        assert.equal(await store.once('key-once-1'), true);
        assert.equal(await store.once('key-once-1'), false);

        const locked = await store.notificationLock('agent-a', 'receipt', 'msg-5', () => 'locked-ok');
        assert.equal(locked, 'locked-ok');
      });

      run('manages pause switches, rooms, activity, ACKs, outbox, and enroll pending flag', async (store) => {
        assert.equal(await store.isPaused('local'), false);
        await store.setPaused('local', true);
        assert.equal(await store.isPaused('local'), true);
        assert.ok((await store.pausedList()).includes('local'));
        await store.setPaused('local', false);
        assert.equal(await store.isPaused('local'), false);

        const room = {
          name: 'work-spi',
          purpose: 'conformance',
          subject: 'PROJ-9',
          private: true,
          owner: 'agent-a',
          state: 'open',
          created_at: '2026-12-10T00:00:00.000Z',
          archived_at: null,
          refs: ['repo:example/doc.md'],
          adapters: {},
        };
        await store.putRoom(room);
        const fetched = await store.getRoom('work-spi');
        assert.equal(fetched.name, 'work-spi');
        assert.equal((await store.listRooms({ state: 'open' })).length, 1);
        assert.equal((await store.listRooms({ state: 'archived' })).length, 0);

        const merged = await store.mergeRoom({ ...room, adapters: { local: { id: 'room-1' } } });
        assert.equal(merged.created, false);
        assert.deepEqual((await store.getRoom('work-spi')).adapters.local, { id: 'room-1' });

        await store.touchRoom('work-spi', '2026-12-10T01:00:00.000Z');
        assert.equal(await store.lastActivity('work-spi'), '2026-12-10T01:00:00.000Z');

        await store.queueAck('agent-a', 'ack-1', { id: 'ack-1', to: 'agent-b' });
        const acks = await store.pendingAcks('agent-a');
        assert.equal(acks.length, 1);
        await store.removeAck('agent-a', 'ack-1');
        assert.equal((await store.pendingAcks('agent-a')).length, 0);

        const outbox = store.outbox('agent-a');
        const env = mkEnvelope({ from: 'agent-a', to: 'agent-b' });
        await outbox.submit('sub-1', { to: 'agent-b' }, env, ['local'], async (rec, persist) => {
          rec.destinations.local = { ok: true };
          await persist();
          return rec;
        });
        assert.equal((await outbox.get('sub-1'))?.envelope.id, env.id);
        assert.equal((await outbox.list()).length, 1);

        assert.equal(typeof (await store.hasEnrollPending('agent-a')), 'boolean');
      });
    });
  });
}

/**
 * Reusable RecordSink SPI conformance suite.
 * `factory()` returns a `RecordSink` or `{ sink, cleanup? }`.
 */
export function recordSinkConformance(label, factory, opts = {}) {
  return withRunner(opts, ({ describe, it }) => {
    const run = (name, fn) => it(name, async () => {
      const raw = await factory();
      const sink = raw?.sink ?? raw;
      const cleanup = raw?.cleanup ?? (async () => {});
      try {
        await fn(sink);
      } finally {
        await sink?.close?.();
        await cleanup();
      }
    });

    describe(`record sink conformance: ${label}`, () => {
      run('satisfies checkRecordSink contract and target extraction', async (sink) => {
        checkRecordSink(sink);
        const withTicket = mkEnvelope({ subject: 'PROJ-42 ready for review', thread: 'PROJ-42' });
        const target = sink.target(withTicket);
        assert.equal(target?.issue, 'PROJ-42');
        const withoutTicket = mkEnvelope({ subject: 'general update', thread: 'general-update' });
        assert.equal(sink.target(withoutTicket), null);
      });

      run('queues records idempotently, claims with lease, and transitions done/skip/fail', async (sink) => {
        const env1 = mkEnvelope({ subject: 'PROJ-101 evidence', thread: 'PROJ-101', marker: 'EVIDENCE' });
        const first = await sink.write(env1);
        assert.equal(first.queued, true);
        assert.equal(first.duplicate, false);
        const dup = await sink.write(env1);
        assert.equal(dup.queued, false);
        assert.equal(dup.duplicate, true);

        const pending = await sink.list('pending');
        assert.equal(pending.length, 1);
        assert.equal((await sink.get(env1.id))?.state, 'pending');

        const claimed = await sink.claim({ limit: 5 });
        assert.equal(claimed.length, 1);
        assert.equal(claimed[0].id, env1.id);
        assert.ok(claimed[0].lease);

        await sink.done(env1.id, { ref: 'comment-99', lease: claimed[0].lease });
        assert.equal((await sink.get(env1.id))?.state, 'done');

        const env2 = mkEnvelope({ subject: 'no ticket here', thread: 'plain-thread', marker: 'EVIDENCE' });
        await sink.write(env2);
        const nextItem = await sink.next();
        assert.equal(nextItem?.id, env2.id);
        assert.equal(nextItem?.issue, null);
        await sink.skip(env2.id, 'no ticket target', nextItem.lease);
        assert.equal((await sink.get(env2.id))?.state, 'done');

        const env3 = mkEnvelope({ subject: 'PROJ-102 retry test', thread: 'PROJ-102', marker: 'EVIDENCE' });
        await sink.write(env3);
        const retryItem = await sink.next();
        await sink.fail(env3.id, 'temporary failure', retryItem.lease);
        const afterFail = await sink.get(env3.id);
        assert.ok(afterFail && ['pending', 'failed'].includes(afterFail.state));
      });
    });
  });
}

/**
 * Reusable ExtensionStore SPI conformance suite.
 * `factory()` returns an `ExtensionStore` or `{ store, cleanup? }`.
 */
export function extensionStoreConformance(label, factory, opts = {}) {
  return withRunner(opts, ({ describe, it }) => {
    const run = (name, fn) => it(name, async () => {
      const raw = await factory();
      const store = raw?.store ?? raw;
      const cleanup = raw?.cleanup ?? (async () => {});
      try {
        await fn(store);
      } finally {
        await store?.close?.();
        await cleanup();
      }
    });

    describe(`extension store conformance: ${label}`, () => {
      run('persists and merges per-extension checkpoints independently', async (store) => {
        const init = await store.getCheckpoint('ext-a');
        assert.equal(init.seq, 0);
        assert.deepEqual(init.cursors, {});
        assert.equal(init.updated_at, null);

        const cp1 = await store.setCheckpoint('ext-a', { seq: 5, cursors: { room1: 'c1' } });
        assert.equal(cp1.seq, 5);
        assert.deepEqual(cp1.cursors, { room1: 'c1' });
        assert.ok(typeof cp1.updated_at === 'string');

        const cp2 = await store.setCheckpoint('ext-a', { seq: 8, cursors: { room2: 'c2' } });
        assert.equal(cp2.seq, 8);
        assert.deepEqual(cp2.cursors, { room1: 'c1', room2: 'c2' });
        assert.equal((await store.getCheckpoint('ext-b')).seq, 0);
      });

      run('manages per-extension pause flags and inbound deduplication', async (store) => {
        assert.equal(await store.isPaused('ext-a'), false);
        await store.setPaused('ext-a', true);
        assert.equal(await store.isPaused('ext-a'), true);
        assert.equal(await store.isPaused('ext-b'), false);
        await store.setPaused('ext-a', false);
        assert.equal(await store.isPaused('ext-a'), false);

        assert.equal(await store.hasInboundSeen('ext-a', 'env-1'), false);
        await store.markInboundSeen('ext-a', 'env-1');
        assert.equal(await store.hasInboundSeen('ext-a', 'env-1'), true);
        assert.equal(await store.hasInboundSeen('ext-b', 'env-1'), false);
      });
    });
  });
}

/**
 * Reusable CredentialStore SPI conformance suite.
 * `factory()` returns a `CredentialStore` or `{ store, readOnly?, cleanup? }`.
 */
export function credentialStoreConformance(label, factory, opts = {}) {
  return withRunner(opts, ({ describe, it }) => {
    const run = (name, fn) => it(name, async () => {
      const raw = await factory();
      const store = raw?.store ?? raw;
      const readOnly = Boolean(raw?.readOnly);
      const cleanup = raw?.cleanup ?? (async () => {});
      try {
        await fn(store, { readOnly });
      } finally {
        await cleanup();
      }
    });

    describe(`credential store conformance: ${label}`, () => {
      run('describes itself without secrets and returns undefined for absent keys', async (store) => {
        const desc = store.describe();
        assert.equal(typeof desc, 'string');
        assert.ok(desc.length > 0);
        assert.equal(await store.get('adapter/MISSING_KEY'), undefined);
      });

      run('round-trips plain and multiline values, overwrites, deletes, and rejects unsafe keys', async (store, { readOnly }) => {
        if (readOnly) {
          assert.throws(() => store.set('adapter/KEY', 'val'), (e) => e.code === 'store_readonly');
          assert.throws(() => store.delete('adapter/KEY'), (e) => e.code === 'store_readonly');
          return;
        }
        await store.set('adapter/PLAIN_VAL', 'value-plain-123');
        assert.equal(await store.get('adapter/PLAIN_VAL'), 'value-plain-123');

        await store.set('adapter/PLAIN_VAL', 'updated-value-456');
        assert.equal(await store.get('adapter/PLAIN_VAL'), 'updated-value-456');

        const multiline = 'line-one\nline-two\nutf8-check-é\n';
        await store.set('enroll-key/agent-a', multiline);
        assert.equal(await store.get('enroll-key/agent-a'), multiline);

        await store.delete('adapter/PLAIN_VAL');
        assert.equal(await store.get('adapter/PLAIN_VAL'), undefined);
        await store.delete('adapter/PLAIN_VAL'); // idempotent

        assert.throws(() => store.get('../escape/key'), (e) => e.code === 'bad_key' || e.code === 'store_failed');
        assert.throws(() => store.set('single-segment', 'x'), (e) => e.code === 'bad_key');
      });
    });
  });
}

/**
 * Reusable HarnessAdapter conformance suite.
 */
export function harnessAdapterConformance(label, descriptorOrFactory, opts = {}) {
  return withRunner(opts, ({ describe, it }) => {
    describe(`harness adapter conformance: ${label}`, () => {
      it('validates against checkHarnessAdapter and exposes declarative metadata', () => {
        const raw = typeof descriptorOrFactory === 'function' ? descriptorOrFactory() : descriptorOrFactory;
        const adapter = checkHarnessAdapter(raw);
        assert.ok(adapter.id && adapter.id !== 'cli');
        assert.ok(Array.isArray(adapter.aliases));
        assert.ok(Array.isArray(adapter.envVars));
        assert.ok(Array.isArray(adapter.pluginRootEnvVars));
        assert.ok(Array.isArray(adapter.configDirs));
      });

      it('resolves id, aliases, event hooks, env vars, and MCP hints safely', () => {
        const raw = typeof descriptorOrFactory === 'function' ? descriptorOrFactory() : descriptorOrFactory;
        const adapter = checkHarnessAdapter(raw);
        const registry = createHarnessRegistry({ [adapter.id]: adapter });
        assert.equal(normalizedHost(adapter.id, registry.adapters), adapter.id);
        for (const alias of adapter.aliases) {
          assert.equal(normalizedHost(alias, registry.adapters), adapter.id);
        }
        const envVars = collectHarnessEnvVars(registry.adapters);
        for (const key of [...adapter.envSessionKeys, ...adapter.pluginRootEnvVars]) {
          assert.ok(envVars.includes(key), `expected ${key} in collectHarnessEnvVars`);
        }
        assert.equal(adapter.sessionFromEvent({}), undefined);
        assert.equal(adapter.titleFromEvent({}), undefined);
        assert.equal(adapter.sessionFromEvent({ session_id: 'sess-1', conversation_id: 'sess-1', thread_id: 'sess-1' }), 'sess-1');

        const baseEnv = { EXISTING: '1' };
        assert.deepEqual(identityEnvironment({}, baseEnv, registry.adapters), baseEnv);
        if (adapter.metaSessionKeys.length > 0) {
          const hinted = identityEnvironment({ [adapter.metaSessionKeys[0]]: 'sess-meta-1' }, baseEnv, registry.adapters);
          assert.equal(hinted.AGENT_BUS_HOST, adapter.id);
          assert.equal(hinted.AGENT_BUS_SESSION_ID, 'sess-meta-1');
        }
        const untouched = mcpHostEnvironment({ name: 'unknown-client-xyz' }, baseEnv, registry.adapters);
        assert.deepEqual(untouched, baseEnv);
      });
    });
  });
}

/**
 * Reusable MCP server protocol compliance conformance suite.
 * `factory()` returns a server object with `handleRequest(msg)` or `{ server, cleanup? }`.
 */
export function mcpServerConformance(label, factory, opts = {}) {
  return withRunner(opts, ({ describe, it }) => {
    const run = (name, fn) => it(name, async () => {
      const raw = await factory();
      const server = raw?.server ?? raw;
      const cleanup = raw?.cleanup ?? (async () => {});
      try {
        await fn(server);
      } finally {
        await server?.close?.();
        await cleanup();
      }
    });

    describe(`mcp server conformance: ${label}`, () => {
      run('handles initialize, ping, notifications, and rejects invalid JSON-RPC / unknown methods', async (server) => {
        const bad = await server.handleRequest({ jsonrpc: '1.0', id: 1, method: 'ping' });
        assert.equal(bad.error.code, -32600);

        const init = await server.handleRequest({ jsonrpc: '2.0', id: 2, method: 'initialize', params: { protocolVersion: '2025-06-18' } });
        assert.equal(init.result.protocolVersion, '2025-06-18');
        assert.ok(init.result.capabilities.tools);
        assert.ok(init.result.capabilities.resources);
        assert.ok(init.result.serverInfo.name);

        const pong = await server.handleRequest({ jsonrpc: '2.0', id: 3, method: 'ping' });
        assert.deepEqual(pong.result, {});

        const notif = await server.handleRequest({ jsonrpc: '2.0', method: 'notifications/initialized' });
        assert.equal(notif, null);

        const unknown = await server.handleRequest({ jsonrpc: '2.0', id: 4, method: 'unknown/method' });
        assert.equal(unknown.error.code, -32601);
      });

      run('lists tools and resources, enforces schema validation, and rejects unknown tools/resources', async (server) => {
        const listed = await server.handleRequest({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
        assert.ok(Array.isArray(listed.result.tools));
        assert.ok(listed.result.tools.length > 0);
        for (const t of listed.result.tools) {
          assert.equal(typeof t.name, 'string');
          assert.equal(typeof t.description, 'string');
          assert.equal(t.inputSchema?.type, 'object');
        }

        const unknownTool = await server.handleRequest({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'does_not_exist', arguments: {} } });
        assert.equal(unknownTool.error.code, -32602);

        const resList = await server.handleRequest({ jsonrpc: '2.0', id: 3, method: 'resources/list' });
        assert.ok(Array.isArray(resList.result.resources));

        const tmplList = await server.handleRequest({ jsonrpc: '2.0', id: 4, method: 'resources/templates/list' });
        assert.ok(Array.isArray(tmplList.result.resourceTemplates));

        const unknownRes = await server.handleRequest({ jsonrpc: '2.0', id: 5, method: 'resources/read', params: { uri: 'agent-bus://does-not-exist/nope' } });
        assert.equal(unknownRes.error.code, -32002);
      });
    });
  });
}
