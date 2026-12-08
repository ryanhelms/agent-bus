import { BusError } from './errors.mjs';
import { ID_RE } from './envelope.mjs';
import { NEVER_RECORD_MARKERS } from './markers.mjs';
import { pendingRecord, claimedRecord, finishedRecord, nextRecord, recordTarget, STATES } from './records.mjs';
import { digest } from './mailbox-kv.mjs';

// The record and its lease are one CAS item throughout every state transition.
export class KVRecordSink {
  constructor(rows, {ticketPattern, now, owner}) {
    this.rows = rows; this.ticket = new RegExp(ticketPattern); this.now = now; this.owner = owner;
    this.leases = new Map();
  }
  key(id) {
    if (typeof id !== 'string' || !ID_RE.test(id)) throw new BusError('bad_id', 'invalid record ID');
    return 'records.' + digest(id);
  }
  target(env) { return recordTarget(env, this.ticket); }
  write(env) {
    if (NEVER_RECORD_MARKERS.includes(env.marker)) throw new BusError('not_recordable', env.marker + ' is never written to the record queue');
    const record = pendingRecord(env, this.ticket, this.now);
    return this.rows.change(this.key(env.id), prev => prev
      ? {result: {queued: false, duplicate: true, state: prev.status, id: env.id}}
      : {value: record, result: {queued: true, duplicate: false, state: 'pending', id: env.id, target: record.target}});
  }
  async list(state = 'pending') {
    if (!STATES.includes(state)) throw new BusError('bad_status', 'unknown record state');
    return (await this.rows.list('records')).filter(r => r.status === state)
      .sort((a,b) => a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id));
  }
  async get(id) {
    const record = await this.rows.value(this.key(id));
    return record ? {state: record.status, record} : null;
  }
  async claim({limit = 20} = {}) {
    if (!Number.isSafeInteger(limit) || limit < 1) throw new BusError('bad_limit', 'claim limit must be a positive integer');
    const taken = [];
    const candidates = (await this.rows.list('records')).filter(r => ['pending','claimed'].includes(r.status))
      .sort((a,b) => a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id));
    for (const item of candidates) {
      const next = await this.rows.change(this.key(item.id), cur => {
        if (!cur || (cur.status !== 'pending' && !(cur.status === 'claimed' && Date.parse(cur.lease_until) <= this.now().getTime()))) return {};
        const value = claimedRecord(cur, this.owner, this.now);
        return {value, result: value};
      });
      if (next) { taken.push(next); this.leases.set(next.id, next.lease); }
      if (taken.length >= limit) break;
    }
    return taken;
  }
  async next() { return nextRecord((await this.claim({limit: 1}))[0]); }
  async finish(id, target, patch, lease) {
    const record = await this.rows.change(this.key(id), cur => {
      const next = finishedRecord(cur, target, patch, this.owner, lease ?? this.leases.get(id), this.now);
      return next === cur ? {result: cur} : {value: next, result: next};
    });
    this.leases.delete(id);
    return record;
  }
  done(id, {ref = null, lease} = {}) { return this.finish(id, 'done', {posted_at: this.now().toISOString(), ref}, lease); }
  skip(id, reason, lease) { return this.finish(id, 'done', {skipped: true, reason: reason ?? 'skipped'}, lease); }
  fail(id, reason, lease) { return this.finish(id, 'retry', {reason: reason ?? 'failed'}, lease); }
}
