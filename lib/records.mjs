import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { toText } from './envelope.mjs';
import { BusError } from './errors.mjs';
import { ID_RE } from './envelope.mjs';
import { NEVER_RECORD_MARKERS } from './markers.mjs';
import { parseLine } from './machine-line.mjs';
import { ensureDir, readJson, writeJsonAtomic } from './util.mjs';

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
const STATES = ['pending', 'claimed', 'done', 'failed'];
export const MAX_ATTEMPTS = 5;
const STALE_MS = 15 * 60_000;

export class RecordSink {
  constructor({ dir, ticketPattern = '^[A-Z][A-Z0-9]+-[0-9]+$', now = () => new Date() }) {
    this.dir = dir;
    this.ticket = new RegExp(ticketPattern);
    this.now = now;
  }

  _file(state, id) {
    if (!ID_RE.test(id)) throw new BusError('bad_id', `bad record id ${id}`);
    return path.join(this.dir, state, `${id}.json`);
  }

  where(id) {
    return STATES.find((s) => fs.existsSync(this._file(s, id))) ?? null;
  }

  /**
   * The ticket a record goes to, and where it was found: the machine line's key= first, then the
   * thread, then the whole subject, then the subject's first word. Each candidate must match ticket_pattern.
   */
  target(env) {
    const candidates = [
      ['line', parseLine(env.body)?.key],
      ['thread', env.thread],
      ['subject', env.subject],
      ['subject-word', typeof env.subject === 'string' ? env.subject.trim().split(/\s+/, 1)[0] : undefined],
    ];
    for (const [from, v] of candidates) if (typeof v === 'string' && this.ticket.test(v)) return { issue: v, from };
    return null;
  }

  /** Queue a record for an envelope. { queued: false, duplicate: true } when its id is already known. */
  write(env) {
    if (NEVER_RECORD_MARKERS.includes(env.marker)) throw new BusError('not_recordable', `${env.marker} is never written to the record queue`);
    const existing = this.where(env.id);
    if (existing) return { queued: false, duplicate: true, state: existing, id: env.id };
    const record = {
      v: 1, id: env.id, status: 'pending', created_at: this.now().toISOString(), attempts: 0,
      target: this.target(env), marker: env.marker, from: env.from, thread: env.thread, subject: env.subject,
      text: toText(env, { meta: 'id' }), envelope: env, history: [],
    };
    ensureDir(path.join(this.dir, 'pending'));
    // exclusive create via link: a second writer of the same id loses cleanly
    const final = this._file('pending', env.id);
    const tmp = `${final}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(record, null, 2) + '\n', { mode: 0o600 });
    try {
      fs.linkSync(tmp, final);
    } catch (err) {
      if (err.code === 'EEXIST') return { queued: false, duplicate: true, state: 'pending', id: env.id };
      throw err;
    } finally {
      fs.rmSync(tmp, { force: true });
    }
    return { queued: true, duplicate: false, state: 'pending', id: env.id, target: record.target };
  }

  list(state = 'pending') {
    const dir = path.join(this.dir, state);
    if (!fs.existsSync(dir)) return [];
    return fs.readdirSync(dir).filter((f) => f.endsWith('.json') && !f.endsWith('.tmp'))
      .map((f) => { try { return readJson(path.join(dir, f)); } catch { return null; } })
      .filter(Boolean)
      .sort((a, b) => a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id));
  }

  get(id) {
    const state = this.where(id);
    return state ? { state, record: readJson(this._file(state, id)) } : null;
  }

  /** Take up to `limit` pending records (and claims gone stale). Each is claimed by exactly one caller. */
  claim({ limit = 20 } = {}) {
    const taken = [];
    ensureDir(path.join(this.dir, 'claimed'));
    const candidates = [...this.list('pending').map((r) => ({ r, from: 'pending' })), ...this.list('claimed').filter((r) => this.now() - Date.parse(r.claimed_at) > STALE_MS).map((r) => ({ r, from: 'claimed' }))];
    for (const { r, from } of candidates) {
      if (taken.length >= limit) break;
      try {
        if (from === 'pending') fs.renameSync(this._file('pending', r.id), this._file('claimed', r.id));
      } catch (err) {
        if (err.code === 'ENOENT') continue; // another session took it first
        throw err;
      }
      const rec = { ...r, status: 'claimed', claimed_at: this.now().toISOString(), attempts: r.attempts + 1 };
      writeJsonAtomic(this._file('claimed', r.id), rec);
      taken.push(rec);
    }
    return taken;
  }

  /**
   * One read for a session that posts to Jira: claim the oldest record and return what it needs to post it,
   * { id, issue, marker, body, attempts, lease_until }, or null when nothing is waiting. `body` is the exact comment text.
   * The claim is a lease: if the session does not finish it by `lease_until`, the next call hands it out again.
   * Finish with `done(id, { ref })`.
   */
  next() {
    const [r] = this.claim({ limit: 1 });
    if (!r) return null;
    return { id: r.id, issue: r.target?.issue ?? null, marker: r.marker, body: r.text, attempts: r.attempts, lease_until: new Date(Date.parse(r.claimed_at) + STALE_MS).toISOString() };
  }

  _finish(id, state, patch) {
    let cur;
    try {
      cur = readJson(this._file('claimed', id));
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
      const known = this.get(id);
      if (known?.state === 'done' && state === 'done') return known.record; // finishing twice is harmless
      throw new BusError('not_claimed', `record ${id} is not claimed (claim it first)`);
    }
    const rec = { ...cur, ...patch, status: state, history: [...cur.history, { at: this.now().toISOString(), status: state, ...patch }] };
    ensureDir(path.join(this.dir, state));
    writeJsonAtomic(this._file(state, id), rec);
    fs.rmSync(this._file('claimed', id), { force: true });
    return rec;
  }

  done(id, { ref = null } = {}) {
    return this._finish(id, 'done', { posted_at: this.now().toISOString(), ref });
  }

  skip(id, reason) {
    return this._finish(id, 'done', { skipped: true, reason: reason ?? 'skipped' });
  }

  /** Put it back for another try, or give up after MAX_ATTEMPTS. */
  fail(id, reason) {
    const cur = readJson(this._file('claimed', id));
    return this._finish(id, cur.attempts >= MAX_ATTEMPTS ? 'failed' : 'pending', { reason });
  }
}
