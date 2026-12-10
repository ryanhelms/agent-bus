import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { withAsyncFileLock, withFileLock } from './file-lock.mjs';
import { toText } from './envelope.mjs';
import { BusError } from './errors.mjs';
import { ID_RE } from './envelope.mjs';
import { NEVER_RECORD_MARKERS } from './markers.mjs';
import { parseLine } from './machine-line.mjs';
import { readJson, writeJsonAtomic } from './util.mjs';

/**
 * The record sink. The plugin holds no Jira credential: a record marker is written here as a
 * JSON file, and the running Claude session posts it with whatever Jira tool it has
 * (`/bus flush-records`), then marks it done.
 *
 *   <dir>/pending/<id>.json   waiting
 *   <dir>/claimed/<id>.json   a session took it (rename is atomic: two sessions never both take one)
 *   <dir>/done/<id>.json      posted (or deliberately skipped)
 *   <dir>/failed/<id>.json    gave up after MAX_ATTEMPTS
 *
 * Dedupe is by envelope id: a record whose id is in any folder is not written again, and the
 * comment text ends in `bus-id: <id>` so a session can also find an earlier post in Jira.
 */
export const STATES = ['pending', 'claimed', 'done', 'failed'];
export const MAX_ATTEMPTS = 5;
export const STALE_MS = 15 * 60_000;

export function recordTarget(env, ticket) {
    const candidates = [
      ['line', parseLine(env.body)?.key],
      ['thread', env.thread],
      ['subject', env.subject],
      ['subject-word', typeof env.subject === 'string' ? env.subject.trim().split(/\s+/, 1)[0] : undefined],
    ];
    for (const [from, v] of candidates) if (typeof v === 'string' && ticket.test(v)) return { issue: v, from };
    return null;
}

export function pendingRecord(env, ticket, now) {
    return {
      v: 1, id: env.id, status: 'pending', created_at: now().toISOString(), attempts: 0,
      target: recordTarget(env, ticket), marker: env.marker, from: env.from, thread: env.thread, subject: env.subject,
      text: toText(env, { meta: 'id' }), envelope: env, history: [],
    };
}

export function claimedRecord(record, owner, now) {
  const at = now();
  return {...record, status: 'claimed', claimed_by: owner, claimed_at: at.toISOString(),
    lease_until: new Date(at.getTime() + STALE_MS).toISOString(), lease: crypto.randomUUID(), attempts: record.attempts + 1};
}

export function finishedRecord(cur, target, patch, owner, lease, now) {
  if (cur?.status === 'done' && target === 'done') return cur;
  if (cur?.status !== 'claimed') throw new BusError('not_claimed', 'record is not claimed (claim it first)');
  if ((cur.claimed_by && cur.claimed_by !== owner) || (cur.lease && lease !== cur.lease) ||
      (cur.lease_until && now().getTime() >= Date.parse(cur.lease_until))) {
    throw new BusError('stale_lease', 'this claim has expired or belongs to another worker');
  }
  const status = target === 'retry' ? (cur.attempts >= MAX_ATTEMPTS ? 'failed' : 'pending') : target;
  const rec = {...cur, ...patch, status, history: [...cur.history, {at: now().toISOString(), status, ...patch}]};
  delete rec.lease; delete rec.lease_until;
  return rec;
}

export function nextRecord(r) {
  return r ? {id: r.id, issue: r.target?.issue ?? null, marker: r.marker, body: r.text, attempts: r.attempts, lease: r.lease, lease_until: r.lease_until} : null;
}

export class RecordSink {
  constructor({ dir, ticketPattern = '^[A-Z][A-Z0-9]+-[0-9]+$', now = () => new Date(), owner = 'local', readOnly = false, events = null, scrubber = null }) {
    this.dir = dir;
    this.ticket = new RegExp(ticketPattern);
    this.now = now;
    this.owner = owner;
    this.readOnly = readOnly;
    this.events = events ?? null;
    this.scrubber = scrubber ?? null;
    this.leases = new Map();
    this.intent = path.join(dir,'.transition.json');
  }

  #emit(type, data) {
    if (!this.events) return;
    const actor = typeof this.owner === 'string' && this.owner.trim() ? this.owner : null;
    const cleanData = this.scrubber ? this.scrubber.redactDeep(data) : data;
    this.events.emit({ type, source: 'records', actor, data: cleanData });
  }

  _file(state, id) {
    if (!ID_RE.test(id)) throw new BusError('bad_id', `bad record id ${id}`);
    return path.join(this.dir, state, `${id}.json`);
  }

  locked(fn) {
    if (this.readOnly) throw new BusError('read_only', 'this record queue is open for reading only');
    return withFileLock(path.join(this.dir, '.queue-lock'), () => {
      const interrupted = readJson(this.intent, null);
      if (interrupted) this.apply(interrupted);
      return fn();
    });
  }

  async lockedAsync(fn) {
    if (this.readOnly) throw new BusError('read_only', 'this record queue is open for reading only');
    return withAsyncFileLock(path.join(this.dir, '.queue-lock'), async () => {
      const interrupted = readJson(this.intent, null);
      if (interrupted) this.apply(interrupted);
      return await fn();
    });
  }

  apply({from,to,record}) {
    writeJsonAtomic(this._file(to,record.id),record);
    if (from && from!==to) fs.rmSync(this._file(from,record.id),{force:true});
    fs.rmSync(this.intent,{force:true});
  }

  move(from,to,record) {
    const change={from,to,record};
    writeJsonAtomic(this.intent,change);
    this.apply(change);
  }

  where(id) {
    return STATES.find((s) => fs.existsSync(this._file(s, id))) ?? null;
  }

  /**
   * The ticket a record goes to, and where it was found: the machine line's key= first, then the
   * thread, then the whole subject, then the subject's first word. Each candidate must match ticket_pattern.
   */
  target(env) {
    return recordTarget(env, this.ticket);
  }

  /** Queue a record for an envelope. { queued: false, duplicate: true } when its id is already known. */
  write(env) { return this.locked(()=>this._write(env)); }

  _write(env) {
    if (NEVER_RECORD_MARKERS.includes(env.marker)) throw new BusError('not_recordable', `${env.marker} is never written to the record queue`);
    const existing = this.where(env.id);
    if (existing) return { queued: false, duplicate: true, state: existing, id: env.id };
    const record = pendingRecord(env, this.ticket, this.now);
    this.move(null,'pending',record);
    this.#emit('record.enqueued', {
      id: env.id,
      marker: env.marker,
      from: env.from,
      thread: env.thread,
      target: record.target,
    });
    return { queued: true, duplicate: false, state: 'pending', id: env.id, target: record.target };
  }

  list(state = 'pending') {
    if (this.readOnly) return this._list(state, readJson(this.intent, null));
    return this.locked(() => this._list(state));
  }

  unresolvedIds() {
    const ids = new Set();
    for (const state of ['pending', 'claimed', 'failed']) {
      for (const record of this._list(state)) ids.add(record.id);
    }
    const interrupted = readJson(this.intent, null);
    if (interrupted) ids.add(interrupted.record.id);
    return ids;
  }

  _list(state, interrupted = null) {
    if (!STATES.includes(state)) throw new BusError('bad_status', 'unknown record state');
    const dir = path.join(this.dir, state);
    const files = fs.existsSync(dir) ? fs.readdirSync(dir) : [];
    let records = files.filter((f) => f.endsWith('.json'))
      .map((f) => { try { return readJson(path.join(dir, f)); } catch { return null; } })
      .filter(Boolean);
    if (interrupted && (state === interrupted.from || state === interrupted.to)) {
      // Doctor presents an interrupted move as it would appear after recovery, without writing the queue.
      records = records.filter((record) => record.id !== interrupted.record.id);
      if (state === interrupted.to) records.push(interrupted.record);
    }
    return records.sort((a, b) => a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id));
  }

  get(id) {
    if (this.readOnly) {
      const interrupted = readJson(this.intent, null);
      if (interrupted?.record.id === id) return {state: interrupted.to, record: interrupted.record};
      return this._get(id);
    }
    return this.locked(() => this._get(id));
  }

  _get(id) {
    const state=this.where(id);
    return state ? {state,record:readJson(this._file(state,id))} : null;
  }

  /** Take up to `limit` pending records (and claims gone stale). Each is claimed by exactly one caller. */
  claim({ limit = 20 } = {}) {
    if (!Number.isSafeInteger(limit) || limit < 1) throw new BusError('bad_limit','claim limit must be a positive integer');
    return this.locked(() => {
      const taken=[];
      for (const from of ['claimed','pending']) {
        for (const record of this._list(from)) {
          if (taken.length>=limit) return taken;
          if (from==='claimed' && Date.parse(record.lease_until ?? new Date((Date.parse(record.claimed_at)||0)+STALE_MS).toISOString()) > this.now().getTime()) continue;
          const next=claimedRecord(record, this.owner, this.now);
          this.move(from,'claimed',next);
          this.leases.set(record.id,next.lease);
          taken.push(next);
          this.#emit('record.claimed', {
            id: next.id,
            claimed_by: this.owner,
            attempts: next.attempts,
            lease_until: next.lease_until,
          });
        }
      }
      return taken;
    });
  }

  /**
   * One read for a session that posts to Jira: claim the oldest record and return what it needs to post it,
   * { id, issue, marker, body, attempts, lease, lease_until }, or null when nothing is waiting. `body` is the exact comment text.
   * The claim is a lease: if the session does not finish it by `lease_until`, the next call hands it out again.
   * Pass the lease to a separate process when finishing this record.
   */
  next() {
    const [r] = this.claim({ limit: 1 });
    return nextRecord(r);
  }

  _finish(id, target, patch, supplied) {
    return this.locked(() => {
      const known=this._get(id);
      const rec=finishedRecord(known?.record,target,patch,this.owner,supplied ?? this.leases.get(id),this.now);
      if (known?.state === 'done') return rec;
      this.move('claimed',rec.status,rec);
      this.leases.delete(id);
      if (target === 'done') {
        if (patch?.skipped) {
          this.#emit('record.skipped', {
            id,
            owner: this.owner,
            reason: patch.reason ?? 'skipped',
            attempts: rec.attempts,
          });
        } else {
          this.#emit('record.completed', {
            id,
            owner: this.owner,
            ref: patch?.ref ?? null,
            attempts: rec.attempts,
          });
        }
      } else if (target === 'retry') {
        this.#emit('record.failed', {
          id,
          owner: this.owner,
          status: rec.status,
          reason: patch?.reason ?? 'failed',
          attempts: rec.attempts,
          permanent: rec.status === 'failed',
        });
      }
      return rec;
    });
  }

  health() {
    return { ok: true, type: 'filesystem', dir: this.dir, readOnly: this.readOnly };
  }

  done(id,{ref=null,lease}={}) { return this._finish(id,'done',{posted_at:this.now().toISOString(),ref},lease); }
  skip(id,reason,lease) { return this._finish(id,'done',{skipped:true,reason:reason??'skipped'},lease); }
  fail(id,reason,lease) { return this._finish(id,'retry',{reason},lease); }
}
