import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { Outbox } from './outbox.mjs';
import { withFileLock, withAsyncFileLock } from './file-lock.mjs';
import { createExclusive, ensureDir, readJson, writeFileAtomic, writeJsonAtomic } from './util.mjs';
import { AGENT_RE, ID_RE, ROOM_RE } from './envelope.mjs';
import { BusError } from './errors.mjs';

/**
 * The floor records which decoding of the channel it was written under. Raise this number whenever an
 * adapter starts to deliver a kind of message it used to drop (it was never listed, so never handled, and
 * the floor moved past it): a floor from another epoch is ignored once, so the next read starts from the
 * beginning and finds those messages. Handled messages are skipped by their own files, so nothing repeats.
 * Epoch 1 is the old format, a bare cursor. 2: a person's plain text is delivered.
 */
export const FLOOR_EPOCH = 2;

const need = (re, v, what) => {
  if (typeof v !== 'string' || !re.test(v)) throw new BusError('bad_key', `bad ${what}: ${String(v).slice(0, 40)}`);
  return v;
};

/**
 * The router's own memory, as files under one directory (never inside a git repository).
 * Every write is atomic or exclusive, so two sessions on one machine do not corrupt it.
 */
export class FileState {
  /** `readOnly: true` creates nothing (for `doctor`): reads work, and any write fails loudly. */
  constructor(dir, { readOnly = false, events = null, scrubber = null } = {}) {
    this.readOnly = Boolean(readOnly);
    this.dir = this.readOnly ? dir : ensureDir(dir);
    this.events = events ?? null;
    this.scrubber = scrubber ?? null;
  }

  _writable() {
    if (this.readOnly) throw new BusError('read_only', 'state storage is open for reading only');
  }

  _p(...parts) {
    return path.join(this.dir, ...parts);
  }

  outbox(agent) {
    this._writable();
    return new Outbox(this.dir, agent);
  }

  queueAck(agent, id, input) {
    this._writable();
    const file = this._p('acks', need(AGENT_RE, agent, 'agent'), crypto.createHash('sha256').update(id).digest('hex') + '.json');
    writeJsonAtomic(file, input);
  }

  pendingAcks(agent) {
    const dir = this._p('acks', need(AGENT_RE, agent, 'agent'));
    return (fs.existsSync(dir) ? fs.readdirSync(dir) : []).filter((n) => n.endsWith('.json')).map((n) => readJson(path.join(dir, n)));
  }

  removeAck(agent, id) {
    this._writable();
    fs.rmSync(this._p('acks', need(AGENT_RE, agent, 'agent'), crypto.createHash('sha256').update(id).digest('hex') + '.json'), { force: true });
  }

  claimAnnouncements(agent, candidates, limit) {
    this._writable();
    return withFileLock(this._p('announcement-locks', need(AGENT_RE, agent, 'agent')), () => {
      const out = [];
      for (const item of candidates) {
        if (out.length >= limit) break;
        const fresh = item.group.filter((m) => this.markAnnounced(agent, m.envelope.id));
        if (fresh.length) out.push({ digest: item.digest, fresh });
      }
      return out;
    });
  }

  notificationLock(agent, kind, digest, fn) {
    this._writable();
    return withAsyncFileLock(this._p('notification-locks', need(AGENT_RE, agent, 'agent'), kind + '-' + digest.slice(0, 2)), fn);
  }

  // cursors and markers
  floor(agent, adapter) {
    try {
      const [cursor, epoch] = fs.readFileSync(this._p('floors', need(AGENT_RE, agent, 'agent'), need(AGENT_RE, adapter, 'adapter')), 'utf8').split('\n');
      if (epoch !== `epoch=${FLOOR_EPOCH}`) return undefined; // written under another decoding: not trusted
      return cursor.trim() || undefined;
    } catch (err) {
      if (err.code === 'ENOENT') return undefined;
      throw err;
    }
  }

  setFloor(agent, adapter, cursor) {
    this._writable();
    writeFileAtomic(this._p('floors', need(AGENT_RE, agent, 'agent'), need(AGENT_RE, adapter, 'adapter')), `${String(cursor)}\nepoch=${FLOOR_EPOCH}\n`);
  }

  advanceFloor(agent, adapter, expected, cursor) {
    if (cursor === undefined || expected === cursor) return;
    this._writable();
    const lock = this._p('floor-locks', need(AGENT_RE, agent, 'agent'), need(AGENT_RE, adapter, 'adapter'));
    withFileLock(lock, () => {
      if (this.floor(agent, adapter) === expected) this.setFloor(agent, adapter, cursor);
    });
  }

  rejection(agent, adapter, cursor, reason) {
    const key = crypto.createHash('sha256').update(String(cursor)).digest('hex');
    const f = this._p('rejections', need(AGENT_RE, agent, 'agent'), need(AGENT_RE, adapter, 'adapter'), key);
    if (reason) {
      this._writable();
      createExclusive(f, JSON.stringify({ reason, at: new Date().toISOString() }));
    }
    return readJson(f, null)?.reason;
  }

  isHandled(agent, id) {
    return fs.existsSync(this._p('handled', need(AGENT_RE, agent, 'agent'), need(ID_RE, id, 'id')));
  }

  /** True when this call marked it (false: already handled). */
  markHandled(agent, id, how = 'ack') {
    this._writable();
    return createExclusive(this._p('handled', need(AGENT_RE, agent, 'agent'), need(ID_RE, id, 'id')), JSON.stringify({ at: new Date().toISOString(), how }) + '\n');
  }

  /** How a message was handled ('ack', or 'rejected:<reason>'), or null when it is not handled. */
  handledHow(agent, id) {
    try {
      return JSON.parse(fs.readFileSync(this._p('handled', need(AGENT_RE, agent, 'agent'), need(ID_RE, id, 'id')), 'utf8')).how ?? null;
    } catch {
      return null;
    }
  }

  isAnnounced(agent, id) {
    return fs.existsSync(this._p('announced', need(AGENT_RE, agent, 'agent'), need(ID_RE, id, 'id')));
  }

  markAnnounced(agent, id) {
    this._writable();
    return createExclusive(this._p('announced', need(AGENT_RE, agent, 'agent'), need(ID_RE, id, 'id')), '');
  }

  isTimedOut(agent, id) {
    return fs.existsSync(this._p('timed-out', need(AGENT_RE, agent, 'agent'), need(ID_RE, id, 'id')));
  }

  /** True when this call claimed the id (false: a TIMEOUT line for it was already sent). */
  markTimedOut(agent, id) {
    this._writable();
    return createExclusive(this._p('timed-out', need(AGENT_RE, agent, 'agent'), need(ID_RE, id, 'id')), '');
  }

  /** A message the watcher has already receipted (an automatic ACK sent). Kept apart from `handled`: a receipt is not handling. */
  isReceipted(agent, id) {
    return fs.existsSync(this._p('receipted', need(AGENT_RE, agent, 'agent'), need(ID_RE, id, 'id')));
  }

  markReceipted(agent, id) {
    this._writable();
    return createExclusive(this._p('receipted', need(AGENT_RE, agent, 'agent'), need(ID_RE, id, 'id')), '');
  }

  /** True the first time `key` is seen. */
  once(key) {
    this._writable();
    const safe = key.replace(/[^A-Za-z0-9_.-]/g, '_').slice(0, 150);
    return createExclusive(this._p('notices', safe), '');
  }

  // kill switch
  isPaused(adapter) {
    return fs.existsSync(this._p('paused', 'ALL')) || fs.existsSync(this._p('paused', need(AGENT_RE, adapter, 'adapter')));
  }

  setPaused(adapter, on) {
    this._writable();
    const file = this._p('paused', adapter === 'ALL' ? 'ALL' : need(AGENT_RE, adapter, 'adapter'));
    if (on) createExclusive(file, new Date().toISOString() + '\n');
    else fs.rmSync(file, { force: true });
    if (this.events) {
      const data = { target: adapter, paused: Boolean(on) };
      this.events.emit({
        type: on ? 'control.paused' : 'control.resumed',
        source: 'state',
        actor: null,
        data: this.scrubber ? this.scrubber.redactDeep(data) : data,
      });
    }
  }

  pausedList() {
    try {
      return fs.readdirSync(this._p('paused'));
    } catch {
      return [];
    }
  }

  // rooms file
  getRoom(name) {
    try {
      const room = readJson(this._p('rooms', `${need(ROOM_RE, name, 'room name')}.json`));
      return room ? { ...room, refs: Array.isArray(room.refs) ? [...room.refs] : [] } : null;
    } catch (err) {
      if (err.code === 'ENOENT') return null;
      throw err;
    }
  }

  putRoom(room) {
    this._writable();
    const name = need(ROOM_RE, room.name, 'room name');
    return withFileLock(this._p('room-locks', name), () => {
      const current = this.getRoom(name);
      const next = {
        ...current,
        ...room,
        refs: Array.isArray(room.refs) ? [...room.refs] : (Array.isArray(current?.refs) ? [...current.refs] : []),
        adapters: { ...current?.adapters, ...room.adapters },
      };
      writeJsonAtomic(this._p('rooms', `${name}.json`), next);
    });
  }

  mergeRoom(room) {
    this._writable();
    const name = need(ROOM_RE, room.name, 'room name');
    return withFileLock(this._p('room-locks', name), () => {
      const current = this.getRoom(name);
      const archived = current?.state === 'archived' || room.state === 'archived';
      const next = {
        ...room,
        ...current,
        state: archived ? 'archived' : (current?.state ?? room.state),
        archived_at: current?.archived_at ?? room.archived_at ?? null,
        refs: Array.isArray(room.refs) ? [...room.refs] : (Array.isArray(current?.refs) ? [...current.refs] : []),
        adapters: { ...current?.adapters, ...room.adapters },
      };
      writeJsonAtomic(this._p('rooms', `${name}.json`), next);
      return { room: next, created: !current };
    });
  }

  listRooms({ state } = {}) {
    let names = [];
    try {
      names = fs.readdirSync(this._p('rooms'));
    } catch {
      /* none yet */
    }
    const rooms = [];
    for (const n of names) {
      if (!n.endsWith('.json')) continue;
      try {
        const r = readJson(this._p('rooms', n));
        if (!state || r.state === state) rooms.push({ ...r, refs: Array.isArray(r.refs) ? [...r.refs] : [] });
      } catch {
        /* skip */
      }
    }
    return rooms.sort((a, b) => a.name.localeCompare(b.name));
  }

  /** Is an enrollment request of this agent waiting for its grant? (The router lets that grant in.) */
  hasEnrollPending(agent) {
    return fs.existsSync(this._p('enroll', 'pending', `${need(AGENT_RE, agent, 'agent')}.json`));
  }

  touchRoom(name, iso = new Date().toISOString()) {
    this._writable();
    writeFileAtomic(this._p('rooms', `${need(ROOM_RE, name, 'room name')}.activity`), iso + '\n');
  }

  lastActivity(name) {
    try {
      return fs.readFileSync(this._p('rooms', `${need(ROOM_RE, name, 'room name')}.activity`), 'utf8').trim() || null;
    } catch {
      return null;
    }
  }

  /**
   * Compact expired local replay/dedupe state markers, rejection caches, announcement locks,
   * and completed outbox records older than `replayCutoff` that are not in `retained`.
   */
  compactState({ self, replayCutoff, retained = new Set(), apply = false } = {}) {
    if (apply) this._writable();
    const agent = need(AGENT_RE, self, 'agent');
    const report = { files: 0, bytes: 0, by_kind: {} };
    const listNames = (dir) => {
      try { return fs.readdirSync(dir); } catch { return []; }
    };
    const statOrNull = (file) => {
      try { return fs.statSync(file); } catch { return null; }
    };
    const remove = (file, kind) => {
      const stat = statOrNull(file);
      if (!stat) return;
      report.bytes += stat.size;
      report.files++;
      report.by_kind[kind] = (report.by_kind[kind] ?? 0) + 1;
      if (apply) fs.rmSync(file, { force: true });
    };

    for (const kind of ['handled', 'announced', 'timed-out', 'receipted']) {
      const dir = this._p(kind, agent);
      for (const id of listNames(dir)) {
        const file = path.join(dir, id);
        const stat = statOrNull(file);
        if (stat && stat.isFile() && !retained.has(id) && stat.mtimeMs < replayCutoff) {
          remove(file, kind);
        }
      }
    }
    const rejRoot = this._p('rejections', agent);
    for (const adapterName of listNames(rejRoot)) {
      const dir = path.join(rejRoot, adapterName);
      for (const cursor of listNames(dir)) {
        const file = path.join(dir, cursor);
        const stat = statOrNull(file);
        if (stat && stat.isFile() && stat.mtimeMs < replayCutoff) {
          remove(file, 'rejections');
        }
      }
    }
    for (const lockKind of ['announcement-locks']) {
      const dir = this._p(lockKind, agent);
      for (const name of listNames(dir)) {
        const file = path.join(dir, name);
        const stat = statOrNull(file);
        if (stat && stat.isFile() && stat.mtimeMs < replayCutoff) {
          remove(file, lockKind);
        }
      }
    }
    const outDir = this._p('outbound', agent);
    for (const name of listNames(outDir)) {
      if (!name.endsWith('.json')) continue;
      const file = path.join(outDir, name);
      const stat = statOrNull(file);
      if (!stat || !stat.isFile() || stat.mtimeMs >= replayCutoff) continue;
      let saved;
      try { saved = readJson(file); } catch { continue; }
      const envId = saved?.envelope?.id;
      if (envId && retained.has(envId)) continue;
      if (saved?.envelope?.needs !== 'none') continue;
      remove(file, 'outbound');
    }
    return report;
  }

  compact(opts) {
    return this.compactState(opts);
  }

  health() {
    return { ok: true, type: 'filesystem', dir: this.dir, readOnly: this.readOnly };
  }
}
