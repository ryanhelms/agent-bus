import { BusError } from '../errors.mjs';
import { BackboneExtension, scrubEnvelope, scrubEvent } from './base.mjs';

/**
 * FakeExtension (Deterministic In-Memory Test Extension).
 *
 * Used by extensionConformance, ExtensionHost tests, and integration tests to verify
 * replication, inbound bridging, loop prevention, idempotency, secret scrubbing, and fault isolation.
 */
export class FakeExtension extends BackboneExtension {
  #seen = new Set();
  #inbound = [];
  #seq = 0;

  constructor({
    name = 'fake',
    mode = 'replicate',
    rooms = null,
    markers = null,
    enabled = true,
    onReceive = null,
    failOn = null,
    failStart = false,
    failHealth = false,
    failInbound = false,
    maxEvents = 2000,
    max_events = null,
  } = {}) {
    super({ name, type: 'fake', mode, rooms, markers, enabled });
    this.onReceive = onReceive;
    this.failOn = failOn;
    this.failStart = failStart;
    this.failHealth = failHealth;
    this.failInbound = failInbound;
    this.maxEvents = maxEvents ?? max_events ?? 2000;
    this.events = [];
    this.roomState = new Map();
    this.inboundPollCount = 0;
  }

  capabilities() {
    return {
      replicate: this.mode !== 'tap',
      ingest: this.mode === 'bridge',
      rooms: true,
      tap: this.mode === 'tap',
      ui_enhance: false,
    };
  }

  #dedupeKey(event) {
    if (event?.seq !== undefined && event?.seq !== null) return `seq:${event.seq}`;
    if (event?.kind === 'post' && event?.envelope?.id) return `post:${event.envelope.id}`;
    return null;
  }

  async start(ctx = {}) {
    if (this.failStart) {
      const result = typeof this.failStart === 'function' ? this.failStart(ctx) : this.failStart;
      if (result) throw result instanceof Error ? result : new BusError('extension_failed', `${this.name} start failed`);
    }
    await super.start(ctx);
  }

  async onEvent(event, ctx = {}) {
    if (!event || typeof event !== 'object') {
      throw new BusError('bad_extension', 'fake extension event must be an object');
    }
    if (this.failOn && this.failOn(event)) {
      throw new BusError('extension_failed', `${this.name} simulated failure on ${event.kind}`);
    }
    if (event.kind === 'post' && event.envelope && this.shouldSkipLoop(event.envelope)) {
      return { skipped: true, reason: 'loop' };
    }
    const key = this.#dedupeKey(event);
    if (key && this.#seen.has(key)) {
      return { skipped: true, duplicate: true };
    }

    const clean = scrubEvent(event);
    const stored = clean.kind === 'post' && clean.envelope
      ? {
          ...clean,
          envelope: this.mode === 'tap' ? scrubEnvelope(clean.envelope) : this.stampEnvelope(scrubEnvelope(clean.envelope)),
        }
      : clean;

    if (stored.kind === 'create' && stored.room) {
      this.roomState.set(stored.room.name, { room: stored.room, members: new Map([[stored.room.owner, 'member']]) });
    } else if (stored.kind === 'update') {
      const entry = this.roomState.get(stored.name);
      if (entry) entry.room = { ...entry.room, ...(stored.changes ?? {}) };
    } else if (stored.kind === 'members') {
      const entry = this.roomState.get(stored.name) ?? { room: { name: stored.name, state: 'open' }, members: new Map() };
      for (const [addr, status] of stored.changes ?? []) entry.members.set(addr, status);
      this.roomState.set(stored.name, entry);
    } else if (stored.kind === 'archive') {
      const entry = this.roomState.get(stored.name);
      if (entry) entry.room = { ...entry.room, state: 'archived', archived_at: stored.at };
    }

    if (this.maxEvents > 0) {
      this.events.push(stored);
      if (this.events.length > this.maxEvents) {
        this.events.splice(0, this.events.length - this.maxEvents);
      }
    }
    if (key) this.#seen.add(key);
    if (this.onReceive) await this.onReceive(stored, ctx);
    return { delivered: true, kind: stored.kind, seq: stored.seq ?? null };
  }

  pushInbound(item) {
    const envelope = item?.envelope ?? item;
    this.#seq += 1;
    this.#inbound.push({
      envelope,
      raw: item?.raw ?? { extension: this.name, sender: envelope?.from ?? null },
      cursor: item?.cursor ?? String(this.#seq).padStart(12, '0'),
    });
  }

  async pollInbound(ctx = {}) {
    if (this.mode !== 'bridge') return [];
    this.inboundPollCount++;
    if (this.failInbound) {
      const result = typeof this.failInbound === 'function' ? this.failInbound(ctx) : this.failInbound;
      if (result) throw result instanceof Error ? result : new BusError('extension_failed', `${this.name} pollInbound failed`);
    }
    const batch = this.#inbound.splice(0, this.#inbound.length);
    const last = batch.at(-1)?.cursor;
    if (last && ctx?.setCursor) await ctx.setCursor(`fake:${this.name}`, last);
    return batch;
  }

  async health() {
    if (this.failHealth) {
      return { ok: false, code: 'extension_unhealthy', detail: 'simulated health failure', mode: this.mode, capabilities: this.capabilities() };
    }
    return { ...(await super.health()), events: this.events.length };
  }
}
