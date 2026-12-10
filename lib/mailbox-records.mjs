import { BusError } from './errors.mjs';
import { ID_RE } from './envelope.mjs';
import { NEVER_RECORD_MARKERS } from './markers.mjs';
import { pendingRecord, claimedRecord, finishedRecord, nextRecord, recordTarget, STATES, STALE_MS } from './records.mjs';
import { digest } from './mailbox-kv.mjs';

// Partition KV keys by lifecycle state so claim()/next() only scans active pending/claimed
// items instead of growing O(history) with every finished record:
//   records.pending.<digest>  — pending or claimed records
//   records.done.<digest>     — completed/skipped records
//   records.failed.<digest>   — permanently failed records
export class KVRecordSink {
  constructor(rows, { ticketPattern = '^[A-Z][A-Z0-9]+-[0-9]+$', now = () => new Date(), owner = 'local', events = null, scrubber = null } = {}) {
    this.rows = rows;
    this.ticket = new RegExp(ticketPattern);
    this.now = now;
    this.owner = owner;
    this.events = events ?? null;
    this.scrubber = scrubber ?? null;
    this.leases = new Map();
  }

  #emit(type, data) {
    if (!this.events) return;
    const actor = typeof this.owner === 'string' && this.owner.trim() ? this.owner : null;
    const cleanData = this.scrubber ? this.scrubber.redactDeep(data) : data;
    this.events.emit({ type, source: 'records', actor, data: cleanData });
  }

  #hash(id) {
    if (typeof id !== 'string' || !ID_RE.test(id)) throw new BusError('bad_id', 'invalid record ID');
    return digest(id);
  }

  key(id, bucket = 'pending') {
    return `records.${bucket}.${this.#hash(id)}`;
  }

  target(env) {
    return recordTarget(env, this.ticket);
  }

  async write(env) {
    if (NEVER_RECORD_MARKERS.includes(env.marker)) {
      throw new BusError('not_recordable', env.marker + ' is never written to the record queue');
    }
    const h = this.#hash(env.id);
    for (const bucket of ['done', 'failed']) {
      const existing = await this.rows.value(`records.${bucket}.${h}`);
      if (existing) return { queued: false, duplicate: true, state: existing.status, id: env.id };
    }
    const record = pendingRecord(env, this.ticket, this.now);
    const outcome = await this.rows.change(`records.pending.${h}`, (prev) =>
      prev
        ? { result: { queued: false, duplicate: true, state: prev.status, id: env.id } }
        : { value: record, result: { queued: true, duplicate: false, state: 'pending', id: env.id, target: record.target } },
    );
    if (outcome.queued) {
      this.#emit('record.enqueued', {
        id: env.id,
        marker: env.marker,
        from: env.from,
        thread: env.thread,
        target: record.target,
      });
    }
    return outcome;
  }

  async unresolvedIds() {
    const ids = new Set();
    for (const record of await this.rows.list('records.pending')) {
      if (record?.id && (record.status === 'pending' || record.status === 'claimed')) {
        ids.add(record.id);
      }
    }
    for (const record of await this.rows.list('records.failed')) {
      if (record?.id) ids.add(record.id);
    }
    return ids;
  }

  async list(state = 'pending') {
    if (!STATES.includes(state)) throw new BusError('bad_status', 'unknown record state');
    const prefix = state === 'pending' || state === 'claimed' ? 'records.pending' : `records.${state}`;
    return (await this.rows.list(prefix))
      .filter((r) => r.status === state)
      .sort((a, b) => a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id));
  }

  async get(id) {
    const h = this.#hash(id);
    for (const bucket of ['pending', 'done', 'failed']) {
      const record = await this.rows.value(`records.${bucket}.${h}`);
      if (record) return { state: record.status, record };
    }
    return null;
  }

  #leaseExpired(cur, nowMs) {
    const until = Date.parse(cur.lease_until);
    if (Number.isFinite(until)) return until <= nowMs;
    const claimedAt = Date.parse(cur.claimed_at);
    return Number.isFinite(claimedAt) && claimedAt + STALE_MS <= nowMs;
  }

  async claim({ limit = 20 } = {}) {
    if (!Number.isSafeInteger(limit) || limit < 1) throw new BusError('bad_limit', 'claim limit must be a positive integer');
    const taken = [];
    const candidates = (await this.rows.list('records.pending'))
      .filter((r) => r.status === 'pending' || r.status === 'claimed')
      .sort((a, b) => a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id));
    const nowMs = this.now().getTime();
    for (const item of candidates) {
      const next = await this.rows.change(this.key(item.id, 'pending'), (cur) => {
        if (!cur || (cur.status !== 'pending' && !(cur.status === 'claimed' && this.#leaseExpired(cur, nowMs)))) {
          return {};
        }
        const value = claimedRecord(cur, this.owner, this.now);
        return { value, result: value };
      });
      if (next) {
        taken.push(next);
        this.leases.set(next.id, next.lease);
        this.#emit('record.claimed', {
          id: next.id,
          claimed_by: this.owner,
          attempts: next.attempts,
          lease_until: next.lease_until,
        });
      }
      if (taken.length >= limit) break;
    }
    return taken;
  }

  async next() {
    return nextRecord((await this.claim({ limit: 1 }))[0]);
  }

  async finish(id, target, patch, lease) {
    const h = this.#hash(id);
    const pendingKey = `records.pending.${h}`;
    let movedTo = null;
    const record = await this.rows.change(pendingKey, (cur) => {
      if (!cur) {
        // Check if already moved to done or failed (idempotent done/skip).
        return { result: null };
      }
      const next = finishedRecord(cur, target, patch, this.owner, lease ?? this.leases.get(id), this.now);
      if (next === cur) return { result: cur };
      if (next.status === 'done' || next.status === 'failed') {
        movedTo = next.status;
        return { value: next, result: next };
      }
      return { value: next, result: next };
    });
    if (record === null) {
      const existing = await this.get(id);
      if (existing && (existing.state === 'done' || existing.state === 'failed')) {
        return finishedRecord(existing.record, target, patch, this.owner, lease ?? this.leases.get(id), this.now);
      }
      return finishedRecord(null, target, patch, this.owner, lease ?? this.leases.get(id), this.now);
    }
    if (movedTo) {
      await this.rows.set(`records.${movedTo}.${h}`, record);
      await this.rows.delete(pendingKey);
    }
    this.leases.delete(id);
    if (target === 'done') {
      if (patch?.skipped) {
        this.#emit('record.skipped', {
          id,
          owner: this.owner,
          reason: patch.reason ?? 'skipped',
          attempts: record.attempts,
        });
      } else {
        this.#emit('record.completed', {
          id,
          owner: this.owner,
          ref: patch?.ref ?? null,
          attempts: record.attempts,
        });
      }
    } else if (target === 'retry') {
      this.#emit('record.failed', {
        id,
        owner: this.owner,
        status: record.status,
        reason: patch?.reason ?? 'failed',
        attempts: record.attempts,
        permanent: record.status === 'failed',
      });
    }
    return record;
  }

  async health() {
    return { ok: true, type: 'nats' };
  }

  done(id, { ref = null, lease } = {}) {
    return this.finish(id, 'done', { posted_at: this.now().toISOString(), ref }, lease);
  }

  skip(id, reason, lease) {
    return this.finish(id, 'done', { skipped: true, reason: reason ?? 'skipped' }, lease);
  }

  fail(id, reason, lease) {
    return this.finish(id, 'retry', { reason: reason ?? 'failed' }, lease);
  }
}
