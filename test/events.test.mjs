import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import {
  BusEventBus,
  EVENT_SCHEMA,
  EVENT_TIERS,
  SECURITY_EVENT_TYPES,
  createBusEvent,
  matchesEventPattern,
} from '../lib/events.mjs';
import { BusError } from '../lib/errors.mjs';
import { forgetSecrets, registerSecret } from '../lib/secrets.mjs';
import { sleep } from '../lib/util.mjs';

// Assemble fake secret-shaped test inputs dynamically so hygiene checks never flag test source.
const fakeGhPat = () => ['ghp', '_'].join('') + 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8';
const fakeSecretFieldKey = () => ['private', 'Pem'].join('');

afterEach(() => {
  forgetSecrets();
});

describe('createBusEvent', () => {
  it('creates a deeply frozen canonical schema v1 event with sensible defaults', () => {
    const input = { room: 'ops', nested: { tags: ['a', 'b'] } };
    const evt = createBusEvent({ type: 'room.archived', source: 'router', actor: 'agent-a', data: input });
    assert.equal(evt.schema, EVENT_SCHEMA);
    assert.equal(evt.schema, 1);
    assert.equal(evt.type, 'room.archived');
    assert.equal(evt.tier, EVENT_TIERS.RUNTIME);
    assert.equal(evt.source, 'router');
    assert.equal(evt.actor, 'agent-a');
    assert.equal(evt.seq, null);
    assert.match(evt.id, /^evt-/);
    assert.ok(Number.isFinite(Date.parse(evt.ts)));
    assert.deepEqual(evt.data, { room: 'ops', nested: { tags: ['a', 'b'] } });

    assert.ok(Object.isFrozen(evt));
    assert.ok(Object.isFrozen(evt.data));
    assert.ok(Object.isFrozen(evt.data.nested));
    assert.ok(Object.isFrozen(evt.data.nested.tags));
    assert.throws(() => {
      evt.data.room = 'mutated';
    }, TypeError);

    // Mutating caller input afterwards does not affect the frozen event.
    input.nested.tags.push('c');
    assert.deepEqual(evt.data.nested.tags, ['a', 'b']);
  });

  it('supports backbone tier with monotonic seq and explicit id/ts', () => {
    const evt = createBusEvent({
      type: 'message.sent',
      tier: EVENT_TIERS.BACKBONE,
      source: 'nats',
      actor: 'agent-a',
      seq: 42,
      id: 'evt-backbone-42',
      ts: '2026-12-10T01:00:00.000Z',
      data: { room: 'general' },
    });
    assert.equal(evt.tier, 'backbone');
    assert.equal(evt.seq, 42);
    assert.equal(evt.id, 'evt-backbone-42');
    assert.equal(evt.ts, '2026-12-10T01:00:00.000Z');
  });

  it('validates type, tier, source, actor, seq, ts, and data shape', () => {
    assert.throws(
      () => createBusEvent({ type: 'nodot', source: 'router' }),
      (err) => err instanceof BusError && err.code === 'bad_event',
    );
    assert.throws(
      () => createBusEvent({ type: 'Room.Created', source: 'router' }),
      (err) => err instanceof BusError && err.code === 'bad_event',
    );
    assert.throws(
      () => createBusEvent({ type: 'room.created', tier: 'unknown', source: 'router' }),
      (err) => err instanceof BusError && err.code === 'bad_event',
    );
    assert.throws(
      () => createBusEvent({ type: 'room.created', source: '' }),
      (err) => err instanceof BusError && err.code === 'bad_event',
    );
    assert.throws(
      () => createBusEvent({ type: 'room.created', source: 'router', seq: -1 }),
      (err) => err instanceof BusError && err.code === 'bad_event',
    );
    assert.throws(
      () => createBusEvent({ type: 'room.created', source: 'router', data: ['not-an-object'] }),
      (err) => err instanceof BusError && err.code === 'bad_event',
    );
    assert.throws(
      () => createBusEvent({ type: 'room.created', source: 'router', ts: 'not-a-date' }),
      (err) => err instanceof BusError && err.code === 'bad_event',
    );
  });

  it('scrubs secret-shaped strings, secret fields, and registered secrets by default', () => {
    const dynamicVal = 'runtime-ephemeral-val-987654321';
    registerSecret(dynamicVal);
    const pat = fakeGhPat();
    const field = fakeSecretFieldKey();
    const evt = createBusEvent({
      type: 'message.rejected',
      source: 'router',
      data: {
        note: `leaked ${pat} and ${dynamicVal}`,
        [field]: 'sensitive-material',
        nested: { credentials: 'raw-creds-blob' },
      },
    });
    assert.ok(!evt.data.note.includes(pat));
    assert.ok(!evt.data.note.includes(dynamicVal));
    assert.match(evt.data.note, /\[redacted:github-token\]/);
    assert.match(evt.data.note, /\[redacted\]/);
    assert.equal(evt.data[field], '[redacted]');
    assert.equal(evt.data.nested.credentials, '[redacted]');
  });

  it('preserves data when scrub is false while still cloning and stripping unsafe keys', () => {
    const raw = JSON.parse('{"__proto__":{"polluted":true},"note":"plain"}');
    const evt = createBusEvent({
      type: 'room.updated',
      source: 'router',
      data: raw,
      scrub: false,
    });
    assert.equal(evt.data.note, 'plain');
    assert.equal(Object.hasOwn(evt.data, '__proto__'), false);
    assert.equal(Object.isFrozen(evt.data), true);
  });

  it('handles circular references safely without throwing', () => {
    const circular = { label: 'loop' };
    circular.self = circular;
    const evt = createBusEvent({ type: 'control.paused', source: 'router', data: circular });
    assert.equal(evt.data.label, 'loop');
    assert.equal(evt.data.self, '[circular]');
  });
});

describe('BusEventBus', () => {
  it('routes exact types, glob wildcards, and the virtual security.* alias', () => {
    const bus = new BusEventBus();
    const exact = [];
    const roomAll = [];
    const failedAll = [];
    const everything = [];
    const security = [];

    bus.on('room.archived', (e) => exact.push(e.type));
    bus.on('room.*', (e) => roomAll.push(e.type));
    bus.on('*.failed', (e) => failedAll.push(e.type));
    bus.on('*', (e) => everything.push(e.type));
    bus.on('security.*', (e) => security.push(e.type));

    bus.emit({ type: 'room.created', source: 'router' });
    bus.emit({ type: 'room.archived', source: 'router' });
    bus.emit({ type: 'record.failed', source: 'records' });
    for (const secType of SECURITY_EVENT_TYPES) {
      bus.emit({ type: secType, source: 'security-audit' });
    }
    bus.emit({ type: 'security.custom_alert', source: 'audit' });

    assert.deepEqual(exact, ['room.archived']);
    assert.deepEqual(roomAll, ['room.created', 'room.archived']);
    assert.deepEqual(failedAll, ['record.failed']);
    assert.equal(everything.length, 3 + SECURITY_EVENT_TYPES.size + 1);
    assert.deepEqual(security, [...SECURITY_EVENT_TYPES, 'security.custom_alert']);
    assert.equal(matchesEventPattern('security.*', 'room.created'), false);
  });

  it('unsubscribes via handle.close() and bus.off()', () => {
    const bus = new BusEventBus();
    const seenA = [];
    const seenB = [];
    const fnB = (e) => seenB.push(e.type);

    const subA = bus.on('room.*', (e) => seenA.push(e.type));
    bus.on('room.*', fnB);
    assert.equal(bus.listenerCount('room.*'), 2);
    assert.equal(bus.listenerCount(), 2);

    bus.emit({ type: 'room.created', source: 'router' });
    subA.close();
    subA.close(); // idempotent
    assert.equal(bus.listenerCount('room.*'), 1);

    bus.emit({ type: 'room.archived', source: 'router' });
    bus.off('room.*', fnB);
    assert.equal(bus.listenerCount(), 0);

    bus.emit({ type: 'room.updated', source: 'router' });
    assert.deepEqual(seenA, ['room.created']);
    assert.deepEqual(seenB, ['room.created', 'room.archived']);
  });

  it('supports once() including re-entrant emits and pre-fire cancellation', () => {
    const bus = new BusEventBus();
    const seen = [];
    bus.once('room.created', (e) => {
      seen.push(e.id);
      // Re-entrant emit should NOT trigger this once listener a second time.
      bus.emit({ type: 'room.created', source: 'router', id: 'evt-nested' });
    });
    const cancelled = [];
    const handle = bus.once('room.archived', (e) => cancelled.push(e.id));
    handle.close();

    bus.emit({ type: 'room.created', source: 'router', id: 'evt-first' });
    bus.emit({ type: 'room.archived', source: 'router', id: 'evt-arch' });

    assert.deepEqual(seen, ['evt-first']);
    assert.deepEqual(cancelled, []);
    assert.equal(bus.listenerCount(), 0);
  });

  it('preserves pre-built frozen BusEvent identity on emit', () => {
    const bus = new BusEventBus();
    const prebuilt = createBusEvent({ type: 'protocol.switched', source: 'protocol', seq: 3, tier: 'backbone' });
    let received = null;
    bus.on('protocol.*', (e) => {
      received = e;
    });
    const returned = bus.emit(prebuilt);
    assert.equal(returned, prebuilt);
    assert.equal(received, prebuilt);
  });

  it('isolates synchronous and async listener faults in emit() and routes them to onError', async () => {
    const errors = [];
    const seen = [];
    const bus = new BusEventBus({
      onError: (info) => errors.push(info),
    });

    bus.on('room.*', () => {
      throw new Error('sync boom');
    });
    bus.on('room.*', async () => {
      await sleep(5);
      throw new Error('async boom');
    });
    bus.on('room.*', (e) => {
      seen.push(e.type);
    });

    const evt = bus.emit({ type: 'room.created', source: 'router' });
    assert.equal(evt.type, 'room.created');
    assert.deepEqual(seen, ['room.created']);
    assert.equal(errors.length, 1);
    assert.equal(errors[0].error.message, 'sync boom');
    assert.equal(errors[0].pattern, 'room.*');
    assert.equal(errors[0].event, evt);

    await sleep(25);
    assert.equal(errors.length, 2);
    assert.equal(errors[1].error.message, 'async boom');
  });

  it('never breaks dispatch even when onError itself throws', () => {
    const seen = [];
    const bus = new BusEventBus({
      onError: () => {
        throw new Error('error-handler-fault');
      },
    });
    bus.on('*', () => {
      throw new Error('listener-fault');
    });
    bus.on('*', (e) => seen.push(e.type));
    const evt = bus.emit({ type: 'control.resumed', source: 'router' });
    assert.equal(evt.type, 'control.resumed');
    assert.deepEqual(seen, ['control.resumed']);
  });

  it('awaits all handlers via Promise.allSettled in emitAsync() with fault isolation', async () => {
    const errors = [];
    const completed = [];
    const bus = new BusEventBus({
      onError: (info) => errors.push(info),
    });

    bus.on('record.*', () => {
      throw new Error('sync failure');
    });
    bus.on('record.*', async () => {
      await sleep(10);
      throw new Error('async failure');
    });
    bus.on('record.*', async (e) => {
      await sleep(20);
      completed.push(e.type);
    });

    const evt = await bus.emitAsync({ type: 'record.completed', source: 'records' });
    assert.equal(evt.type, 'record.completed');
    assert.deepEqual(completed, ['record.completed']);
    assert.equal(errors.length, 2);
    assert.deepEqual(
      errors.map((e) => e.error.message).sort(),
      ['async failure', 'sync failure'],
    );
  });

  it('maintains an optional bounded ring buffer with pattern, since, and limit filters', () => {
    const disabled = new BusEventBus();
    disabled.emit({ type: 'room.created', source: 'router' });
    assert.deepEqual(disabled.history(), []);

    const bus = new BusEventBus({ maxHistory: 4 });
    const timestamps = [
      '2026-12-10T01:00:01.000Z',
      '2026-12-10T01:00:02.000Z',
      '2026-12-10T01:00:03.000Z',
      '2026-12-10T01:00:04.000Z',
      '2026-12-10T01:00:05.000Z',
    ];
    bus.emit({ type: 'room.created', source: 'router', id: 'evt-1', ts: timestamps[0] });
    bus.emit({ type: 'room.updated', source: 'router', id: 'evt-2', ts: timestamps[1] });
    bus.emit({ type: 'identity.takeover', source: 'identity', id: 'evt-3', ts: timestamps[2] });
    bus.emit({ type: 'room.archived', source: 'router', id: 'evt-4', ts: timestamps[3] });
    bus.emit({ type: 'enroll.revoked', source: 'enroll', id: 'evt-5', ts: timestamps[4] });

    // Ring buffer capped at 4 -> evt-1 evicted.
    assert.deepEqual(
      bus.history().map((e) => e.id),
      ['evt-2', 'evt-3', 'evt-4', 'evt-5'],
    );
    // Pattern filter including virtual security.*
    assert.deepEqual(
      bus.history({ pattern: 'security.*' }).map((e) => e.id),
      ['evt-3', 'evt-5'],
    );
    // Since ISO timestamp
    assert.deepEqual(
      bus.history({ since: timestamps[2] }).map((e) => e.id),
      ['evt-3', 'evt-4', 'evt-5'],
    );
    // Since Date
    assert.deepEqual(
      bus.history({ since: new Date(timestamps[3]) }).map((e) => e.id),
      ['evt-4', 'evt-5'],
    );
    // Since event ID cursor
    assert.deepEqual(
      bus.history({ since: 'evt-3' }).map((e) => e.id),
      ['evt-4', 'evt-5'],
    );
    // Limit returns most recent matching events
    assert.deepEqual(
      bus.history({ pattern: 'room.*', limit: 1 }).map((e) => e.id),
      ['evt-4'],
    );
    assert.deepEqual(bus.history({ limit: 0 }), []);

    bus.clear();
    assert.deepEqual(bus.history(), []);
    assert.equal(bus.listenerCount(), 0);
  });
});
