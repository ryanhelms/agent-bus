import fs from 'node:fs';
import path from 'node:path';
import { NatsAdapter } from '../adapters/nats.mjs';
import { cursorFor, subjects } from '../adapters/nats-subjects.mjs';
import { ADAPTER_NAME_RE, AGENT_RE, problems } from '../envelope.mjs';
import { BusError } from '../errors.mjs';
import { openJetStream } from '../nats-client.mjs';
import { redactDeep, scrubText } from '../secrets.mjs';
import { ensureDir, globMatch, isPlainObject, readJson, writeFileAtomic, writeJsonAtomic } from '../util.mjs';
import { checkExtension, hasVia, scrubEnvelope, scrubEvent, stampVia } from './base.mjs';
import { createExtension } from './index.mjs';

const MAX_INBOUND_SEEN = 4096;
const DEFAULT_BATCH_SIZE = 64;
const DEFAULT_POLL_MS = 250;

function checkExtName(name) {
  if (name === 'ALL') return name;
  if (typeof name !== 'string' || !ADAPTER_NAME_RE.test(name)) {
    throw new BusError('bad_extension', `bad extension name "${String(name)}"`);
  }
  return name;
}

/**
 * Memento state store keeping durable per-extension checkpoints, pause flags, and inbound dedupe sets in memory.
 */
export class MemoryExtensionStore {
  #checkpoints = new Map();
  #paused = new Set();
  #inboundSeen = new Map();

  async getCheckpoint(name) {
    checkExtName(name);
    const cur = this.#checkpoints.get(name);
    return cur ? { seq: cur.seq ?? 0, cursors: { ...(cur.cursors ?? {}) }, updated_at: cur.updated_at ?? null } : { seq: 0, cursors: {}, updated_at: null };
  }

  async setCheckpoint(name, patch = {}) {
    checkExtName(name);
    const prev = await this.getCheckpoint(name);
    const next = {
      seq: patch.seq ?? prev.seq,
      cursors: { ...prev.cursors, ...(patch.cursors ?? {}) },
      updated_at: new Date().toISOString(),
    };
    this.#checkpoints.set(name, next);
    return next;
  }

  async isPaused(name) {
    return this.#paused.has('ALL') || this.#paused.has(checkExtName(name));
  }

  async setPaused(name, on) {
    const key = checkExtName(name);
    if (on) this.#paused.add(key);
    else this.#paused.delete(key);
  }

  async hasInboundSeen(name, id) {
    return this.#inboundSeen.get(checkExtName(name))?.has(id) ?? false;
  }

  async markInboundSeen(name, id) {
    const key = checkExtName(name);
    let set = this.#inboundSeen.get(key);
    if (!set) {
      set = new Set();
      this.#inboundSeen.set(key, set);
    }
    set.add(id);
    if (set.size > MAX_INBOUND_SEEN) set.delete(set.values().next().value);
  }
}

/**
 * Durable filesystem Memento store under `<stateDir>/extensions/`.
 * Honors both per-extension pause files and the global `<stateDir>/paused/ALL` kill switch.
 */
export class FileExtensionStore {
  constructor(stateDir, { readOnly = false } = {}) {
    this.stateDir = stateDir;
    this.dir = path.join(stateDir, 'extensions');
    this.readOnly = Boolean(readOnly);
  }

  #writable() {
    if (this.readOnly) throw new BusError('read_only', 'extension state storage is open for reading only');
  }

  #checkpointFile(name) {
    return path.join(this.dir, checkExtName(name), 'checkpoint.json');
  }

  #seenFile(name) {
    return path.join(this.dir, checkExtName(name), 'inbound-seen.json');
  }

  #pauseFile(name) {
    const key = checkExtName(name);
    return key === 'ALL' ? path.join(this.stateDir, 'paused', 'ALL') : path.join(this.dir, 'paused', key);
  }

  async getCheckpoint(name) {
    const data = readJson(this.#checkpointFile(name), null);
    if (!data || typeof data !== 'object') return { seq: 0, cursors: {}, updated_at: null };
    return {
      seq: Number.isInteger(data.seq) && data.seq >= 0 ? data.seq : 0,
      cursors: isPlainObject(data.cursors) ? { ...data.cursors } : {},
      updated_at: typeof data.updated_at === 'string' ? data.updated_at : null,
    };
  }

  async setCheckpoint(name, patch = {}) {
    this.#writable();
    const prev = await this.getCheckpoint(name);
    const next = {
      seq: patch.seq ?? prev.seq,
      cursors: { ...prev.cursors, ...(patch.cursors ?? {}) },
      updated_at: new Date().toISOString(),
    };
    writeJsonAtomic(this.#checkpointFile(name), next);
    return next;
  }

  async isPaused(name) {
    const key = checkExtName(name);
    return (
      fs.existsSync(path.join(this.stateDir, 'paused', 'ALL'))
      || fs.existsSync(path.join(this.dir, 'paused', 'ALL'))
      || fs.existsSync(this.#pauseFile(key))
    );
  }

  async setPaused(name, on) {
    this.#writable();
    const key = checkExtName(name);
    const file = key === 'ALL' ? path.join(this.dir, 'paused', 'ALL') : this.#pauseFile(key);
    if (on) writeFileAtomic(file, new Date().toISOString() + '\n');
    else fs.rmSync(file, { force: true });
  }

  async hasInboundSeen(name, id) {
    const list = readJson(this.#seenFile(name), []);
    return Array.isArray(list) && list.includes(id);
  }

  async markInboundSeen(name, id) {
    this.#writable();
    const file = this.#seenFile(name);
    const existing = readJson(file, []);
    const list = Array.isArray(existing) ? existing.filter((x) => x !== id) : [];
    list.push(id);
    if (list.length > MAX_INBOUND_SEEN) list.splice(0, list.length - MAX_INBOUND_SEEN);
    ensureDir(path.dirname(file));
    writeJsonAtomic(file, list);
  }
}

function normalizeNatsEvent(seq, raw, fallbackTs, source = 'nats') {
  const base = {
    seq,
    cursor: cursorFor(seq),
    kind: raw?.kind ?? 'unknown',
    source,
  };
  if (raw?.kind === 'post') {
    return {
      ...base,
      ts: raw.envelope?.ts ?? fallbackTs ?? new Date().toISOString(),
      envelope: raw.envelope,
      targets: Array.isArray(raw.targets) ? [...raw.targets] : [],
    };
  }
  if (raw?.kind === 'create') {
    return {
      ...base,
      ts: raw.room?.created_at ?? fallbackTs ?? new Date().toISOString(),
      room: raw.room,
    };
  }
  if (raw?.kind === 'update') {
    return {
      ...base,
      ts: fallbackTs ?? new Date().toISOString(),
      name: raw.name,
      changes: raw.changes ?? {},
    };
  }
  if (raw?.kind === 'members') {
    return {
      ...base,
      ts: fallbackTs ?? new Date().toISOString(),
      name: raw.name,
      changes: Array.isArray(raw.changes) ? raw.changes : [],
    };
  }
  if (raw?.kind === 'archive') {
    return {
      ...base,
      ts: raw.at ?? fallbackTs ?? new Date().toISOString(),
      name: raw.name,
      at: raw.at ?? fallbackTs,
    };
  }
  if (raw?.kind === 'protocol') {
    return {
      ...base,
      ts: fallbackTs ?? new Date().toISOString(),
      previous: raw.previous,
      ref: raw.ref,
    };
  }
  if (raw?.kind === 'binding') {
    return {
      ...base,
      ts: fallbackTs ?? new Date().toISOString(),
      endpoint: raw.endpoint,
      principal: raw.principal,
    };
  }
  return { ...base, ts: fallbackTs ?? new Date().toISOString(), data: raw };
}

function isStreamMissing(err) {
  return err?.code === 404 || err?.api_error?.code === 404 || err?.name === 'StreamNotFoundError';
}

/** Find the primary NATS adapter config (`{ name, config }`) in a bus config, or null. */
export function selectNatsBackboneConfig(config, preferredName = null) {
  const adapters = config?.adapters ?? {};
  if (preferredName) {
    const cfg = adapters[preferredName];
    if (!cfg || (cfg.type ?? preferredName) !== 'nats') {
      throw new BusError('bad_config', `backbone "${preferredName}" is not a configured NATS adapter`);
    }
    return { name: preferredName, config: cfg };
  }
  for (const [name, cfg] of Object.entries(adapters)) {
    if ((cfg?.type ?? name) === 'nats') return { name, config: cfg };
  }
  return null;
}

/**
 * Create a canonical NATS JetStream EventSource reading from `ABUS_<namespace>`
 * and optionally publishing bridged inbound envelopes back through NatsAdapter.
 */
export function createNatsEventSource({
  config,
  name = 'nats',
  env = process.env,
  agent = null,
  principal = null,
  identity = null,
  adapter = null,
  publish = null,
} = {}) {
  const paths = subjects(config?.namespace);
  let connectionPromise = null;
  const adapters = new Map();

  const connect = async () => {
    if (connectionPromise) {
      const existing = await connectionPromise.catch(() => null);
      if (existing && !existing.nc.isClosed()) return existing;
      connectionPromise = null;
    }
    connectionPromise = openJetStream(config, { env, name: 'agent-bus-extension-host' }).catch((err) => {
      connectionPromise = null;
      throw err;
    });
    return connectionPromise;
  };

  const adapterFor = (from) => {
    if (adapter && adapter.agent === from) return adapter;
    if (!adapters.has(from)) {
      const matchIdentity = identity && (identity.principal === from || identity.mailbox === from) ? identity : null;
      adapters.set(
        from,
        new NatsAdapter({
          agent: from,
          principal: matchIdentity?.principal ?? (principal === from ? principal : from),
          identity: matchIdentity,
          name,
          config,
          env,
        }),
      );
    }
    return adapters.get(from);
  };

  return {
    name,
    stream: paths.stream,
    namespace: paths.namespace,
    async readAfter(seq = 0, limit = DEFAULT_BATCH_SIZE) {
      const { jsm } = await connect();
      let info;
      try {
        info = await jsm.streams.info(paths.stream);
      } catch (err) {
        if (isStreamMissing(err)) return [];
        throw err;
      }
      const lastSeq = info.state?.last_seq ?? 0;
      const start = Math.max(0, Number(seq) || 0);
      if (lastSeq <= start) return [];
      const end = Math.min(lastSeq, start + limit);
      const events = [];
      for (let cursor = start + 1; cursor <= end; cursor += 32) {
        const chunkEnd = Math.min(end, cursor + 31);
        const batch = await Promise.all(
          Array.from({ length: chunkEnd - cursor + 1 }, (_, i) => jsm.streams.getMessage(paths.stream, { seq: cursor + i })),
        );
        for (const msg of batch) {
          const parsed = JSON.parse(Buffer.from(msg.data).toString('utf8'));
          events.push(normalizeNatsEvent(msg.seq, parsed, msg.timestamp, name));
        }
      }
      return events;
    },
    async subscribe(onWake) {
      const { nc } = await connect();
      const sub = nc.subscribe(paths.events, {
        callback: (err) => {
          if (err) {
            // Restricted logins without subscribe on `<ns>.events` fall back cleanly to stream polling.
            sub.unsubscribe();
            return;
          }
          onWake();
        },
      });
      await nc.flush().catch(() => {});
      return {
        close: () => sub.unsubscribe(),
      };
    },
    async publish(envelope, meta = {}) {
      if (publish) return publish(envelope, meta);
      const from = envelope.from ?? agent;
      if (!from || !AGENT_RE.test(from)) {
        throw new BusError('no_agent', 'cannot bridge inbound envelope without a valid sender');
      }
      const ad = adapterFor(from);
      return ad.send(envelope, { recipients: meta.recipients, system: Boolean(meta.system) });
    },
    async health() {
      const started = Date.now();
      try {
        const { jsm } = await connect();
        const info = await jsm.streams.info(paths.stream);
        return { ok: true, ms: Date.now() - started, stream: paths.stream, last_seq: info.state?.last_seq ?? 0 };
      } catch (err) {
        if (isStreamMissing(err)) {
          return { ok: true, ms: Date.now() - started, stream: paths.stream, last_seq: 0, detail: 'stream not yet created' };
        }
        return {
          ok: false,
          ms: Date.now() - started,
          code: err?.code ?? 'nats_unavailable',
          detail: scrubText(err?.message ?? 'NATS backbone unreachable'),
        };
      }
    },
    async close() {
      await Promise.allSettled([
        ...[...adapters.values()].map((a) => a.close()),
        connectionPromise?.then((c) => c.close()).catch(() => {}),
      ]);
      adapters.clear();
      connectionPromise = null;
    },
  };
}

/**
 * Wrap any Adapter instance (such as FakeAdapter or LocalAdapter) as an EventSource for tests/offline bridges.
 */
export function createAdapterEventSource({ adapter, address = adapter?.agent, box = 'inbox', name = adapter?.name ?? 'adapter', publish = null } = {}) {
  const seen = [];
  const seenIds = new Set();
  let lastCursor;

  const refresh = async () => {
    const items = await adapter.history({ address, box }, lastCursor);
    for (const item of items) {
      lastCursor = item.cursor;
      if (seenIds.has(item.envelope.id)) continue;
      seenIds.add(item.envelope.id);
      seen.push({
        seq: seen.length + 1,
        cursor: item.cursor,
        kind: 'post',
        ts: item.envelope.ts,
        envelope: item.envelope,
        targets: [address],
        source: name,
      });
    }
  };

  return {
    name,
    async readAfter(seq = 0, limit = DEFAULT_BATCH_SIZE) {
      await refresh();
      return seen.filter((e) => e.seq > seq).slice(0, limit);
    },
    async subscribe(onWake) {
      return adapter.subscribe({ address, box }, () => onWake());
    },
    async publish(envelope, meta = {}) {
      if (publish) return publish(envelope, meta);
      return adapter.send(envelope, { recipients: meta.recipients, system: Boolean(meta.system) });
    },
    async health() {
      if (typeof adapter.health === 'function') return adapter.health();
      return { ok: true };
    },
    async close() {
      await adapter.close?.();
    },
  };
}

const matchesPatternList = (patterns, value) => {
  if (!patterns || !patterns.length) return true;
  if (value === null || value === undefined) return patterns.includes('*') || patterns.includes('direct');
  return patterns.some((p) => globMatch(p, String(value)));
};

const roomNameOf = (event) => {
  if (event.kind === 'post') return event.envelope?.room ?? null;
  if (event.kind === 'create') return event.room?.name ?? null;
  if (event.kind === 'members' || event.kind === 'archive' || event.kind === 'update') return event.name ?? null;
  return undefined;
};

/**
 * ExtensionHost (GoF Facade + Observer + Chain of Responsibility + Memento).
 *
 * Attaches BackboneExtensions to the canonical NATS JetStream backbone (or a test EventSource),
 * executes an ordered filter/scrubbing/loop-prevention pipeline, isolates faults per extension,
 * persists durable sequence checkpoints, and optionally bridges inbound extension events back.
 */
export class ExtensionHost {
  #entries = new Map();
  #store;
  #subscription = null;
  #timer = null;
  #running = false;
  #pumping = null;
  #again = false;
  #onError;
  #identity;

  constructor({
    config = {},
    extensions = null,
    eventSource = null,
    store = null,
    stateDir = null,
    state = null,
    pollMs = 250,
    batchSize = DEFAULT_BATCH_SIZE,
    backboneName = null,
    identity = null,
    onError = () => {},
    env = process.env,
    extensionContexts = {},
  } = {}) {
    this.config = config;
    this.pollMs = pollMs;
    this.batchSize = batchSize;
    this.#identity = identity;
    this.#onError = onError;
    this.env = env;

    if (eventSource) {
      this.eventSource = eventSource;
    } else {
      const selected = selectNatsBackboneConfig(config);
      this.eventSource = selected
        ? createNatsEventSource({ config: selected.config, name: selected.name, env, agent: config.agent, identity })
        : null;
    }
    this.backboneName = backboneName ?? this.eventSource?.name ?? 'nats';

    const dir = stateDir ?? state?.dir ?? (config.root ? path.join(config.root, 'state') : null);
    this.#store = store ?? (dir ? new FileExtensionStore(dir) : new MemoryExtensionStore());

    const list = extensions
      ? (extensions instanceof Map ? [...extensions.values()] : extensions)
      : Object.entries(config.extensions ?? {}).map(([name, cfg]) =>
          createExtension(name, cfg, {
            env,
            agent: cfg.agent ?? config.agent,
            admins: config.rooms?.admins ?? [],
            ...(extensionContexts[name] ?? {}),
          }),
        );

    for (const ext of list) {
      checkExtension(ext);
      if (this.#entries.has(ext.name)) {
        throw new BusError('bad_config', `duplicate extension name "${ext.name}"`);
      }
      this.#entries.set(ext.name, {
        name: ext.name,
        extension: ext,
        rooms: ext.rooms ? [...ext.rooms] : null,
        markers: ext.markers ? ext.markers.map((m) => String(m).toUpperCase()) : null,
        started: false,
        healthy: true,
        lastError: null,
        stats: {
          delivered: 0,
          skipped_paused: 0,
          skipped_loop: 0,
          skipped_filter: 0,
          errors: 0,
          bridged_inbound: 0,
          inbound_skipped_loop: 0,
          inbound_errors: 0,
        },
      });
    }
  }

  get store() {
    return this.#store;
  }

  get extensions() {
    return new Map([...this.#entries.entries()].map(([k, v]) => [k, v.extension]));
  }

  #recordFault(entry, phase, err) {
    const message = scrubText(err?.message ?? 'extension error');
    const code = err?.code ?? 'extension_error';
    entry.healthy = false;
    entry.lastError = { phase, code, message, at: new Date().toISOString() };
    if (phase === 'inbound') entry.stats.inbound_errors++;
    else entry.stats.errors++;
    this.#onError({ extension: entry.name, phase, code, message });
  }

  #contextFor(entry) {
    return {
      extension: entry.name,
      backbone: this.backboneName,
      getCursor: (key) => this.#store.getCheckpoint(entry.name).then((cp) => cp.cursors?.[key]),
      setCursor: (key, cursor) => this.#store.setCheckpoint(entry.name, { cursors: { [key]: cursor } }),
    };
  }

  /**
   * Ordered outbound Chain of Responsibility:
   *   pause kill-switch -> direction/mode gate -> via loop prevention ->
   *   room/marker filter -> secret scrub -> deliver & durable checkpoint
   */
  async #runOutboundChain(entry, rawEvent) {
    // 1. Pause kill-switch
    if (await this.#store.isPaused(entry.name)) {
      entry.stats.skipped_paused++;
      return { delivered: false, reason: 'paused', advance: false };
    }

    // 2. Direction / mode gate
    const caps = entry.extension.capabilities();
    const mode = entry.extension.mode;
    if (rawEvent.kind === 'protocol' || rawEvent.kind === 'binding') {
      if (mode !== 'tap' && !caps.tap) {
        entry.stats.skipped_filter++;
        return { delivered: false, reason: 'tap_only_event', advance: true };
      }
    } else if (['create', 'members', 'archive'].includes(rawEvent.kind)) {
      if (!caps.rooms || (mode === 'tap' ? !caps.tap : !caps.replicate)) {
        entry.stats.skipped_filter++;
        return { delivered: false, reason: 'rooms_unsupported', advance: true };
      }
    } else if (rawEvent.kind === 'post') {
      if (mode === 'tap' ? !caps.tap : !caps.replicate) {
        entry.stats.skipped_filter++;
        return { delivered: false, reason: 'direction_mode_gate', advance: true };
      }
    }

    // 3. `via` loop prevention
    if (rawEvent.kind === 'post' && rawEvent.envelope && hasVia(rawEvent.envelope, entry.name)) {
      entry.stats.skipped_loop++;
      return { delivered: false, reason: 'loop', advance: true };
    }

    // 4. Room & marker filter
    const roomName = roomNameOf(rawEvent);
    if (entry.rooms && roomName !== undefined && !matchesPatternList(entry.rooms, roomName)) {
      entry.stats.skipped_filter++;
      return { delivered: false, reason: 'room_filtered', advance: true };
    }
    if (entry.markers && rawEvent.kind === 'post') {
      const marker = String(rawEvent.envelope?.marker ?? '').toUpperCase();
      if (!entry.markers.includes(marker)) {
        entry.stats.skipped_filter++;
        return { delivered: false, reason: 'marker_filtered', advance: true };
      }
    }

    // 5. Secret scrub (extensions stamp `via` on outbound replication via stampEnvelope)
    const prepared = scrubEvent(rawEvent);

    // 6. Deliver & durable sequence checkpoint (fault-isolated)
    try {
      await entry.extension.onEvent(prepared, this.#contextFor(entry));
      entry.healthy = true;
      entry.stats.delivered++;
      await this.#store.setCheckpoint(entry.name, { seq: rawEvent.seq });
      return { delivered: true, advance: true };
    } catch (err) {
      this.#recordFault(entry, 'outbound', err);
      return { delivered: false, reason: 'error', advance: false };
    }
  }

  /**
   * Ordered inbound Chain of Responsibility (only for enabled `bridge` extensions):
   *   pause kill-switch -> direction/mode gate -> validate -> via loop prevention ->
   *   room/marker filter -> secret scrub -> dedupe -> stamp `via`/re-sign & publish
   */
  async #runInboundChain(entry, item) {
    if (await this.#store.isPaused(entry.name)) return { bridged: false, reason: 'paused' };
    const caps = entry.extension.capabilities();
    if (entry.extension.mode !== 'bridge' || !caps.ingest) {
      return { bridged: false, reason: 'direction_mode_gate' };
    }
    const env = item?.envelope;
    if (!env || problems(env).length > 0) {
      return { bridged: false, reason: 'invalid_envelope' };
    }
    if (hasVia(env, entry.name) || (this.backboneName && hasVia(env, this.backboneName))) {
      entry.stats.inbound_skipped_loop++;
      return { bridged: false, reason: 'loop' };
    }
    if (entry.rooms && !matchesPatternList(entry.rooms, env.room)) {
      return { bridged: false, reason: 'room_filtered' };
    }
    if (entry.markers && !entry.markers.includes(String(env.marker).toUpperCase())) {
      return { bridged: false, reason: 'marker_filtered' };
    }
    if (await this.#store.hasInboundSeen(entry.name, env.id)) {
      return { bridged: false, reason: 'duplicate' };
    }
    if (typeof this.eventSource?.publish !== 'function') {
      throw new BusError('bad_extension', 'backbone event source does not support inbound publishing');
    }

    const scrubbed = scrubEnvelope(env);
    let bridged = stampVia(scrubbed, entry.name);
    if (
      this.#identity?.signEnvelope
      && (bridged.from === this.#identity.principal || bridged.from === this.#identity.mailbox)
    ) {
      bridged = this.#identity.signEnvelope(bridged);
    }
    await this.eventSource.publish(bridged, { extension: entry.name, raw: item.raw });
    await this.#store.markInboundSeen(entry.name, bridged.id);
    entry.stats.bridged_inbound++;
    return { bridged: true, id: bridged.id };
  }

  async start() {
    if (this.#running) return;
    this.#running = true;
    for (const entry of this.#entries.values()) {
      if (!entry.extension.enabled) continue;
      try {
        await entry.extension.start(this.#contextFor(entry));
        entry.started = true;
        entry.healthy = true;
      } catch (err) {
        entry.started = false;
        this.#recordFault(entry, 'start', err);
      }
    }
    if (typeof this.eventSource?.subscribe === 'function') {
      try {
        this.#subscription = await this.eventSource.subscribe(() => {
          void this.syncOnce();
        });
      } catch (err) {
        this.#onError({ extension: null, phase: 'subscribe', code: err?.code ?? 'error', message: scrubText(err?.message ?? '') });
      }
    }
    await this.syncOnce();
    if (this.#running && this.pollMs > 0 && Number.isFinite(this.pollMs)) {
      this.#timer = setInterval(() => {
        void this.syncOnce();
      }, this.pollMs);
      this.#timer.unref?.();
    }
  }

  /**
   * Perform one coalesced outbound + inbound synchronization pass across all enabled extensions.
   */
  async syncOnce() {
    this.#again = true;
    if (this.#pumping) return this.#pumping;
    this.#pumping = (async () => {
      while (this.#again) {
        this.#again = false;
        await this.#pumpOutbound();
        const bridged = await this.#pumpInbound();
        if (bridged > 0) await this.#pumpOutbound();
      }
    })();
    try {
      await this.#pumping;
    } finally {
      this.#pumping = null;
    }
  }

  async #pumpOutbound() {
    if (!this.eventSource) return;
    const active = [...this.#entries.values()].filter((e) => e.extension.enabled && e.started);
    if (!active.length) return;

    const checkpoints = new Map();
    let minSeq = Infinity;
    for (const entry of active) {
      const cp = await this.#store.getCheckpoint(entry.name);
      checkpoints.set(entry.name, cp.seq);
      const paused = await this.#store.isPaused(entry.name);
      if (!paused && cp.seq < minSeq) minSeq = cp.seq;
    }
    if (!Number.isFinite(minSeq)) return;

    let cursor = minSeq;
    const halted = new Set();
    for (;;) {
      let events;
      try {
        events = await this.eventSource.readAfter(cursor, this.batchSize);
      } catch (err) {
        this.#onError({ extension: null, phase: 'backbone_read', code: err?.code ?? 'error', message: scrubText(err?.message ?? '') });
        break;
      }
      if (!events.length) break;
      for (const event of events) {
        cursor = event.seq;
        for (const entry of active) {
          if (halted.has(entry.name) || checkpoints.get(entry.name) >= event.seq) continue;
          const res = await this.#runOutboundChain(entry, event);
          if (res.advance) {
            if (!res.delivered) await this.#store.setCheckpoint(entry.name, { seq: event.seq });
            checkpoints.set(entry.name, event.seq);
          } else {
            // Preserve per-extension ordering: never advance checkpoint past a fault or pause.
            halted.add(entry.name);
          }
        }
      }
      if (events.length < this.batchSize) break;
    }
  }

  async #pumpInbound() {
    let bridged = 0;
    for (const entry of this.#entries.values()) {
      if (!entry.extension.enabled || !entry.started) continue;
      if (entry.extension.mode !== 'bridge' || !entry.extension.capabilities().ingest) continue;
      if (await this.#store.isPaused(entry.name)) continue;
      try {
        const inbound = await entry.extension.pollInbound(this.#contextFor(entry));
        let itemFailed = false;
        for (const item of inbound ?? []) {
          try {
            const res = await this.#runInboundChain(entry, item);
            if (res?.bridged) bridged++;
          } catch (err) {
            itemFailed = true;
            this.#recordFault(entry, 'inbound', err);
          }
        }
        if (!itemFailed && entry.lastError?.phase === 'inbound') entry.healthy = true;
      } catch (err) {
        this.#recordFault(entry, 'inbound', err);
      }
    }
    return bridged;
  }

  async pause(name) {
    if (name !== 'ALL' && !this.#entries.has(name)) {
      throw new BusError('not_found', `unknown extension "${name}"`);
    }
    await this.#store.setPaused(name, true);
    return { name, paused: true };
  }

  async resume(name) {
    if (name !== 'ALL' && !this.#entries.has(name)) {
      throw new BusError('not_found', `unknown extension "${name}"`);
    }
    await this.#store.setPaused(name, false);
    return { name, paused: false };
  }

  async status() {
    const out = {};
    for (const entry of this.#entries.values()) {
      const cp = await this.#store.getCheckpoint(entry.name);
      const paused = await this.#store.isPaused(entry.name);
      out[entry.name] = redactDeep({
        type: entry.extension.type,
        mode: entry.extension.mode,
        enabled: entry.extension.enabled,
        paused,
        healthy: entry.healthy,
        capabilities: entry.extension.capabilities(),
        rooms: entry.rooms,
        markers: entry.markers,
        checkpoint: cp,
        stats: { ...entry.stats },
        last_error: entry.lastError,
      });
    }
    return {
      running: this.#running,
      backbone: this.backboneName,
      extensions: out,
    };
  }

  async health() {
    const backbone = this.eventSource?.health
      ? await this.eventSource.health().catch((err) => ({ ok: false, code: err?.code ?? 'error', detail: scrubText(err?.message ?? '') }))
      : { ok: true };
    const extensions = {};
    let allOk = backbone.ok !== false;
    for (const entry of this.#entries.values()) {
      const paused = await this.#store.isPaused(entry.name);
      if (!entry.extension.enabled || paused) {
        extensions[entry.name] = { ok: true, skipped: true, reason: paused ? 'paused' : 'disabled' };
        continue;
      }
      try {
        const res = await entry.extension.health();
        const ok = res?.ok !== false && entry.healthy;
        if (!ok) allOk = false;
        extensions[entry.name] = redactDeep({ ...res, ok, ...(entry.lastError && !entry.healthy ? { last_error: entry.lastError } : {}) });
      } catch (err) {
        allOk = false;
        extensions[entry.name] = redactDeep({ ok: false, code: err?.code ?? 'error', detail: scrubText(err?.message ?? '') });
      }
    }
    return { ok: allOk, backbone: redactDeep(backbone), extensions };
  }

  async stop() {
    this.#running = false;
    if (this.#timer) {
      clearInterval(this.#timer);
      this.#timer = null;
    }
    this.#subscription?.close?.();
    this.#subscription = null;
    if (this.#pumping) await this.#pumping.catch(() => {});
    await Promise.allSettled([...this.#entries.values()].map(async (e) => {
      e.started = false;
      await e.extension.stop();
    }));
  }

  async close() {
    await this.stop();
    await this.eventSource?.close?.();
  }
}
