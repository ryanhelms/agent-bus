import path from 'node:path';
import { FileState, FLOOR_EPOCH } from './state.mjs';
import { KVRows, bucketKeys, digest } from './mailbox-kv.mjs';
import { AGENT_RE, ID_RE, ROOM_RE } from './envelope.mjs';
import { BusError } from './errors.mjs';
import { KVRecordSink } from './mailbox-records.mjs';
import { RecordSink } from './records.mjs';
import { canonical } from './protocol-keys.mjs';
import { createTypeRegistry } from './registry-table.mjs';
import { checkRecordSink, checkStateStore } from './state-base.mjs';
export {
  CONTROL_PRIORITY_MARKERS,
  ChronologicalInboxStrategy,
  INBOX_TIERS,
  PriorityInboxStrategy,
  defaultInboxStrategy,
  waitMetadata,
} from './inbox-policy.mjs';

function check(pattern, value, what) {
  if (typeof value !== 'string' || !pattern.test(value)) throw new BusError('bad_key', 'invalid ' + what);
  return value;
}

export function mailboxBuckets(cfg, agent) {
  const base = cfg.bucket ?? 'AGENT_BUS_MAILBOX';
  check(/^[A-Za-z0-9_-]+$/, base, 'bucket');
  return {
    mailbox: base + '_' + digest(check(AGENT_RE, agent, 'mailbox identity')).slice(0, 32),
    records: base + '_RECORDS',
  };
}

class KVOutbox {
  constructor(rows) {
    this.rows = rows;
  }
  key(id) {
    return 'outbound.' + digest(check(ID_RE, id, 'submission ID'));
  }
  async get(id) {
    return (await this.rows.value(this.key(id)))?.data ?? null;
  }
  async list() {
    return (await this.rows.list('outbound')).map((v) => v.data).filter(Boolean);
  }
  async submit(key, input, envelope, routes, send) {
    const signature = digest(canonical(input));
    return this.rows.leased(this.key(key), async (prev, persist) => {
      if (prev && prev.signature !== signature) {
        throw new BusError('submission_conflict', 'this submission ID already identifies a different message');
      }
      const record = prev ?? { key, signature, input, envelope, routes: [...routes], destinations: {} };
      if (!prev) await persist(record);
      return send(record, () => persist(record));
    });
  }
}

export class KVState {
  constructor(rows, agent, localSecurityState, { events = null, scrubber = null } = {}) {
    this.rows = rows;
    this.agent = agent;
    // Enrollment keys, grants and local trust checks belong to this installation.
    this.localSecurityState = localSecurityState;
    this.dir = localSecurityState.dir;
    this.events = events ?? null;
    this.scrubber = scrubber ?? null;
  }

  scoped(agent) {
    if (!this.agent || agent !== this.agent) throw new BusError('mailbox_identity', 'this mailbox belongs to a different agent');
    return this.rows;
  }

  key(kind, id) {
    return kind + '.' + digest(check(ID_RE, id, 'message id'));
  }

  adapterKey(kind, name) {
    return kind + '.' + digest(check(AGENT_RE, name, 'adapter'));
  }

  outbox(agent) {
    return new KVOutbox(this.scoped(agent));
  }

  async floor(agent, name) {
    const row = await this.scoped(agent).value(this.adapterKey('floors', name));
    return row?.epoch === FLOOR_EPOCH ? row.cursor : undefined;
  }

  setFloor(agent, name, cursor) {
    return this.scoped(agent).set(this.adapterKey('floors', name), { epoch: FLOOR_EPOCH, cursor });
  }

  advanceFloor(agent, name, expected, cursor) {
    if (cursor === undefined || cursor === expected) return;
    return this.scoped(agent).change(this.adapterKey('floors', name), (old) =>
      (old?.epoch === FLOOR_EPOCH ? old.cursor : undefined) === expected ? { value: { epoch: FLOOR_EPOCH, cursor } } : {},
    );
  }

  async rejection(agent, name, cursor, reason) {
    const rows = this.scoped(agent);
    const key = this.adapterKey('reject', name) + '.' + digest(String(cursor));
    if (reason) return rows.change(key, (old) => (old ? { result: old } : { value: reason, result: reason }));
    return rows.value(key);
  }

  markHandled(agent, id, how = 'ack') {
    return this.scoped(agent).once(this.key('handled', id), how);
  }

  handledHow(agent, id) {
    return this.scoped(agent).value(this.key('handled', id));
  }

  async isHandled(agent, id) {
    return Boolean(await this.handledHow(agent, id));
  }

  async isAnnounced(agent, id) {
    return Boolean(await this.scoped(agent).value(this.key('announced', id)));
  }

  markAnnounced(agent, id) {
    return this.scoped(agent).once(this.key('announced', id), true);
  }

  async claimAnnouncements(agent, candidates, limit) {
    return this.scoped(agent).leased('locks.announcements', async () => {
      const out = [];
      for (const { group, digest: grouped } of candidates) {
        if (out.length >= limit) break;
        const fresh = [];
        for (const m of group) if (await this.markAnnounced(agent, m.envelope.id)) fresh.push(m);
        if (fresh.length) out.push({ digest: grouped, fresh });
      }
      return out;
    });
  }

  notificationLock(agent, kind, id, fn) {
    return this.scoped(agent).leased('locks.' + kind + '.' + id, fn);
  }

  async isTimedOut(agent, id) {
    return Boolean(await this.scoped(agent).value(this.key('timeouts', id)));
  }

  markTimedOut(agent, id) {
    return this.scoped(agent).once(this.key('timeouts', id), true);
  }

  async isReceipted(agent, id) {
    return Boolean(await this.scoped(agent).value(this.key('receipts', id)));
  }

  markReceipted(agent, id) {
    return this.scoped(agent).once(this.key('receipts', id), true);
  }

  once(key) {
    return this.rows.once('notices.' + digest(key), true);
  }

  queueAck(agent, id, input) {
    return this.scoped(agent).once(this.key('acks', id), input);
  }

  removeAck(agent, id) {
    return this.scoped(agent).delete(this.key('acks', id));
  }

  pendingAcks(agent) {
    return this.scoped(agent).list('acks');
  }

  async isPaused(adapter) {
    return Boolean((await this.rows.value('pause.all')) || (await this.rows.value(this.adapterKey('pause', adapter))));
  }

  async setPaused(adapter, on) {
    const key = adapter === 'ALL' ? 'pause.all' : this.adapterKey('pause', adapter);
    const res = on ? await this.rows.set(key, adapter) : await this.rows.delete(key);
    if (this.events) {
      const data = { target: adapter, paused: Boolean(on) };
      this.events.emit({
        type: on ? 'control.paused' : 'control.resumed',
        source: 'state',
        actor: typeof this.agent === 'string' && this.agent.trim() ? this.agent : null,
        data: this.scrubber ? this.scrubber.redactDeep(data) : data,
      });
    }
    return res;
  }

  pausedList() {
    return this.rows.list('pause');
  }

  roomKey(kind, name) {
    return kind + '.' + check(ROOM_RE, name, 'room');
  }

  async getRoom(name) {
    const room = await this.rows.value(this.roomKey('rooms', name));
    return room ? { ...room, refs: Array.isArray(room.refs) ? [...room.refs] : [] } : null;
  }

  putRoom(room) {
    return this.rows.change(this.roomKey('rooms', room.name), (prev) => ({
      value: {
        ...prev,
        ...room,
        refs: Array.isArray(room.refs) ? [...room.refs] : (Array.isArray(prev?.refs) ? [...prev.refs] : []),
        adapters: { ...prev?.adapters, ...room.adapters },
      },
    }));
  }

  mergeRoom(room) {
    return this.rows.change(this.roomKey('rooms', room.name), (prev) => {
      const archived = prev?.state === 'archived' || room.state === 'archived';
      const next = {
        ...room,
        ...prev,
        state: archived ? 'archived' : (prev?.state ?? room.state),
        archived_at: prev?.archived_at ?? room.archived_at ?? null,
        refs: Array.isArray(room.refs) ? [...room.refs] : (Array.isArray(prev?.refs) ? [...prev.refs] : []),
        adapters: { ...prev?.adapters, ...room.adapters },
      };
      return { value: next, result: { room: next, created: !prev } };
    });
  }

  async listRooms({ state } = {}) {
    return (await this.rows.list('rooms'))
      .filter((r) => !state || state === r.state)
      .map((r) => ({ ...r, refs: Array.isArray(r.refs) ? [...r.refs] : [] }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  hasEnrollPending(agent) {
    return this.localSecurityState.hasEnrollPending(agent);
  }

  touchRoom(name, iso = new Date().toISOString()) {
    return this.rows.change(this.roomKey('activity', name), (old) => (!old || old < iso ? { value: iso } : {}));
  }

  lastActivity(name) {
    return this.rows.value(this.roomKey('activity', name));
  }

  async health() {
    return { ok: true, type: 'nats', agent: this.agent };
  }
}

export const RECORD_SINK_REGISTRY = createTypeRegistry(
  'record sink',
  {
    filesystem: (opts) => new RecordSink(opts),
    nats: ({ rows, ...opts }) => new KVRecordSink(rows, opts),
  },
  {
    validate: checkRecordSink,
    errorCode: 'bad_config',
  },
);

export const RECORD_SINK_TYPES = RECORD_SINK_REGISTRY.asObject();

function createFilesystemMailbox({ config, agent, now, readOnly = false, events = null, scrubber = null, recordSinkRegistry = RECORD_SINK_REGISTRY }) {
  const state = new FileState(path.join(config.root, 'state'), { readOnly, events, scrubber });
  const sinkType = config.record?.type ?? 'filesystem';
  const opts = {
    dir: config.record.queue_dir,
    ticketPattern: config.record.ticket_pattern,
    now,
    owner: agent ?? 'local',
    readOnly,
    events,
    scrubber,
  };
  const sink = recordSinkRegistry.create(sinkType, opts);
  return { state, sink, type: 'filesystem' };
}

function createNatsMailbox({ config, agent, principal = agent, now, env, readOnly = false, connect, events = null, scrubber = null, recordSinkRegistry = RECORD_SINK_REGISTRY }) {
  const local = new FileState(path.join(config.root, 'state'), { readOnly: true, events, scrubber });
  const opts = {
    dir: config.record.queue_dir,
    ticketPattern: config.record.ticket_pattern,
    now,
    owner: agent ?? 'local',
    readOnly,
    events,
    scrubber,
  };
  const cfg = config.mailbox;
  const open = connect ?? (async (c, o) => (await import('./nats-client.mjs')).openJetStream(c, o));
  let session;
  const buckets = new Map();
  const bucket = (name) => {
    if (!buckets.has(name)) {
      session ??= open(cfg, { env, name: 'agent-bus-mailbox' }).catch((err) => {
        session = null;
        throw err;
      });
      buckets.set(
        name,
        session
          .then((client) => client.kv(name, { create: cfg.provision === true && !readOnly, history: 1 }))
          .catch((err) => {
            buckets.delete(name);
            throw err;
          }),
      );
    }
    return buckets.get(name);
  };
  const names = () => mailboxBuckets(cfg, principal ?? agent);
  const sessionPrefix = principal && principal !== agent ? 'sessions.' + digest(agent) + '.' : '';
  const rows = (kind) =>
    new KVRows(
      () => bucket(names()[kind]),
      readOnly,
      async (prefix) => {
        const name = names()[kind];
        const kv = await bucket(name);
        const client = await session;
        return client.nc ? bucketKeys(client, name, prefix) : kv.keys(prefix + '.>');
      },
      kind === 'mailbox' ? sessionPrefix : '',
    );
  const own = rows('mailbox');
  const records = rows('records');
  const sinkType = config.record?.type ?? 'nats';
  const sink = recordSinkRegistry.create(sinkType, { ...opts, rows: records });
  return {
    type: 'nats',
    state: new KVState(own, agent, local, { events, scrubber }),
    sink,
    health: async () => {
      await (await bucket(names().mailbox)).status();
    },
    close: async () => {
      const client = await session?.catch(() => null);
      await client?.close();
    },
  };
}

export const MAILBOX_REGISTRY = createTypeRegistry(
  'mailbox',
  {
    filesystem: createFilesystemMailbox,
    nats: createNatsMailbox,
  },
  {
    validate: (mb) => {
      checkStateStore(mb?.state);
      if (mb?.sink !== undefined) checkRecordSink(mb.sink);
      return mb;
    },
    errorCode: 'bad_config',
  },
);

export const MAILBOX_TYPES = MAILBOX_REGISTRY.asObject();

/** Backend selection is independent of message adapters. Connect lazily on first I/O. */
export function createMailbox({
  config,
  agent,
  principal = agent,
  now,
  env,
  readOnly = false,
  connect,
  events = null,
  scrubber = null,
  mailboxRegistry = MAILBOX_REGISTRY,
  recordSinkRegistry = RECORD_SINK_REGISTRY,
}) {
  const type = config.mailbox?.type ?? 'filesystem';
  return mailboxRegistry.create(type, {
    config,
    agent,
    principal,
    now,
    env,
    readOnly,
    connect,
    events,
    scrubber,
    recordSinkRegistry,
  });
}
