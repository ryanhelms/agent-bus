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
 *
 *   floors/<agent>/<adapter>   cursor below which every message is handled, then epoch=<n> (see FLOOR_EPOCH)
 *   handled/<agent>/<id>       a message the agent has acked (or the router rejected)
 *   announced/<agent>/<id>     a message a watcher has already announced (no second wake)
 *   timed-out/<agent>/<id>     a needs=answer message whose TIMEOUT line was sent (one per id)
 *   receipted/<agent>/<id>     a message the watcher has already sent an automatic ACK for
 *   notices/<key>              "tell the sender once" markers
 *   paused/<adapter|ALL>       kill switch: the file's existence pauses the adapter
 *   rooms/<name>.json          the rooms file: one record per room, so the coordinator can list and clean up
 *   rooms/<name>.activity      last activity time of a room
 *   enroll/                    enrollment state (pending request, used grant ids, grants issued); no secret
 */
export class FileState {
  /** `readOnly: true` creates nothing (for `doctor`): reads work, and a write would fail loudly. */
  constructor(dir, { readOnly = false } = {}) {
    this.dir = readOnly ? dir : ensureDir(dir);
  }

  _p(...parts) {
    return path.join(this.dir, ...parts);
  }

  outbox(agent) { return new Outbox(this.dir, agent); }

  queueAck(agent, id, input) {
    const file = this._p('acks', need(AGENT_RE, agent, 'agent'), crypto.createHash('sha256').update(id).digest('hex') + '.json');
    writeJsonAtomic(file, input);
  }
  pendingAcks(agent) {
    const dir = this._p('acks', need(AGENT_RE, agent, 'agent'));
    return (fs.existsSync(dir) ? fs.readdirSync(dir) : []).filter(n => n.endsWith('.json')).map(n => readJson(path.join(dir, n)));
  }
  removeAck(agent, id) {
    fs.rmSync(this._p('acks', need(AGENT_RE, agent, 'agent'), crypto.createHash('sha256').update(id).digest('hex') + '.json'), {force: true});
  }

  claimAnnouncements(agent, candidates, limit) {
    return withFileLock(this._p('announcement-locks', need(AGENT_RE, agent, 'agent')), () => {
      const out = [];
      for (const item of candidates) {
        if (out.length >= limit) break;
        const fresh = item.group.filter(m => this.markAnnounced(agent, m.envelope.id));
        if (fresh.length) out.push({digest: item.digest, fresh});
      }
      return out;
    });
  }

  notificationLock(agent, kind, digest, fn) {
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
    writeFileAtomic(this._p('floors', need(AGENT_RE, agent, 'agent'), need(AGENT_RE, adapter, 'adapter')), `${String(cursor)}\nepoch=${FLOOR_EPOCH}\n`);
  }

  advanceFloor(agent, adapter, expected, cursor) {
    if (cursor === undefined || expected === cursor) return;
    const lock = this._p('floor-locks',need(AGENT_RE,agent,'agent'),need(AGENT_RE,adapter,'adapter'));
    withFileLock(lock, () => { if (this.floor(agent,adapter) === expected) this.setFloor(agent,adapter,cursor); });
  }

  rejection(agent, adapter, cursor, reason) {
    const key = crypto.createHash('sha256').update(String(cursor)).digest('hex');
    const f = this._p('rejections',need(AGENT_RE,agent,'agent'),need(AGENT_RE,adapter,'adapter'),key);
    if (reason) createExclusive(f,JSON.stringify({reason,at:new Date().toISOString()}));
    return readJson(f,null)?.reason;
  }

  isHandled(agent, id) {
    return fs.existsSync(this._p('handled', need(AGENT_RE, agent, 'agent'), need(ID_RE, id, 'id')));
  }

  /** True when this call marked it (false: already handled). */
  markHandled(agent, id, how = 'ack') {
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
    return createExclusive(this._p('announced', need(AGENT_RE, agent, 'agent'), need(ID_RE, id, 'id')), '');
  }

  isTimedOut(agent, id) {
    return fs.existsSync(this._p('timed-out', need(AGENT_RE, agent, 'agent'), need(ID_RE, id, 'id')));
  }

  /** True when this call claimed the id (false: a TIMEOUT line for it was already sent). */
  markTimedOut(agent, id) {
    return createExclusive(this._p('timed-out', need(AGENT_RE, agent, 'agent'), need(ID_RE, id, 'id')), '');
  }

  unmarkTimedOut(agent, id) {
    try { fs.unlinkSync(this._p('timed-out', need(AGENT_RE, agent, 'agent'), need(ID_RE, id, 'id'))); } catch (err) { if (err.code !== 'ENOENT') throw err; }
  }

  /** A message the watcher has already receipted (an automatic ACK sent). Kept apart from `handled`: a receipt is not handling. */
  isReceipted(agent, id) {
    return fs.existsSync(this._p('receipted', need(AGENT_RE, agent, 'agent'), need(ID_RE, id, 'id')));
  }

  unmarkReceipted(agent, id) {
    fs.rmSync(this._p('receipted', need(AGENT_RE, agent, 'agent'), need(ID_RE, id, 'id')), { force: true });
  }

  markReceipted(agent, id) {
    return createExclusive(this._p('receipted', need(AGENT_RE, agent, 'agent'), need(ID_RE, id, 'id')), '');
  }

  /** True the first time `key` is seen. */
  once(key) {
    const safe = key.replace(/[^A-Za-z0-9_.-]/g, '_').slice(0, 150);
    return createExclusive(this._p('notices', safe), '');
  }

  // kill switch
  isPaused(adapter) {
    return fs.existsSync(this._p('paused', 'ALL')) || fs.existsSync(this._p('paused', need(AGENT_RE, adapter, 'adapter')));
  }

  setPaused(adapter, on) {
    const file = this._p('paused', adapter === 'ALL' ? 'ALL' : need(AGENT_RE, adapter, 'adapter'));
    if (on) createExclusive(file, new Date().toISOString() + '\n');
    else fs.rmSync(file, { force: true });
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
      return readJson(this._p('rooms', `${need(ROOM_RE, name, 'room name')}.json`));
    } catch (err) {
      if (err.code === 'ENOENT') return null;
      throw err;
    }
  }

  /** Store a new room record unless one exists. Returns { room, created }. */
  createRoomIfAbsent(room) {
    const created = createExclusive(this._p('rooms', `${need(ROOM_RE, room.name, 'room name')}.json`), JSON.stringify(room, null, 2) + '\n');
    return { room: created ? room : this.getRoom(room.name), created };
  }

  putRoom(room) {
    writeJsonAtomic(this._p('rooms', `${need(ROOM_RE, room.name, 'room name')}.json`), room);
  }

  mergeRoom(room) {
    return withFileLock(this._p('room-locks',need(ROOM_RE,room.name,'room name')), () => {
      const current=this.getRoom(room.name);
      const next={...room,...current,adapters:{...current?.adapters,...room.adapters}};
      this.putRoom(next);
      return {room:next,created:!current};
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
        if (!state || r.state === state) rooms.push(r);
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
    writeFileAtomic(this._p('rooms', `${need(ROOM_RE, name, 'room name')}.activity`), iso + '\n');
  }

  lastActivity(name) {
    try {
      return fs.readFileSync(this._p('rooms', `${need(ROOM_RE, name, 'room name')}.activity`), 'utf8').trim() || null;
    } catch {
      return null;
    }
  }
}
