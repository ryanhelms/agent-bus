import crypto from 'node:crypto';
import { sha256Hex } from '../crypto.mjs';
import { ADAPTER_NAME_RE } from '../envelope.mjs';
import { BusError } from '../errors.mjs';
import { NatsKvClient, sharedNatsPool } from '../kv-nats.mjs';
import { LeaseCoordinator } from '../lease.mjs';
import { createTypeRegistry } from '../registry-table.mjs';
import { scrubText } from '../secrets.mjs';
import { isPlainObject } from '../util.mjs';
import {
  EXTENSION_STORE_METHODS,
  ExtensionStore,
  checkExtensionStore,
  matchesDeadLetterKey,
  normalizeDeadLetter,
} from './base.mjs';
import { FileExtensionStore, MemoryExtensionStore } from './host.mjs';

export { ExtensionStore, EXTENSION_STORE_METHODS, checkExtensionStore };

const DEFAULT_BUCKET = 'AGENT_BUS_EXTENSIONS';
const DEFAULT_PREFIX = 'ext';
const PREFIX_RE = /^[A-Za-z0-9_-]{1,32}$/;
const BUCKET_RE = /^[A-Za-z0-9_-]{1,80}$/;
const LEASE_KEY_RE = /^[A-Za-z0-9_.-]{1,64}$/;

function checkExtName(name) {
  if (name === 'ALL') return name;
  if (typeof name !== 'string' || !ADAPTER_NAME_RE.test(name)) {
    throw new BusError('bad_extension', `bad extension name "${String(name)}"`);
  }
  return name;
}

function checkNonAllExtName(name) {
  if (typeof name !== 'string' || !ADAPTER_NAME_RE.test(name)) {
    throw new BusError('bad_extension', `bad extension name "${String(name)}"`);
  }
  return name;
}

function dlqKeyToken(id) {
  const m = /^seq-(\d+)$/.exec(String(id));
  if (m) return `s${m[1].padStart(16, '0')}`;
  return `h${sha256Hex(String(id)).slice(0, 32)}`;
}

/**
 * HA JetStream KV ExtensionStore (GoF Strategy / Memento).
 *
 * Stores per-extension checkpoints, pause flags, inbound deduplication keys,
 * Dead Letter Queue (DLQ) records, and optional `LeaseCoordinator` leader election
 * leases in a shared NATS JetStream KV bucket via `NatsKvClient` and `sharedNatsPool`.
 */
export class KVExtensionStore extends ExtensionStore {
  #config;
  #env;
  #pool;
  #isolated;
  #prefix;
  #clock;
  #injectedClient;
  #client = null;
  #handle = null;
  #openPromise = null;

  constructor(configOrOpts = {}, extraOpts = {}) {
    super();
    const opts = isPlainObject(configOrOpts?.config)
      ? { ...configOrOpts, ...extraOpts }
      : { config: configOrOpts, ...extraOpts };

    const rawConfig = isPlainObject(opts.config) ? { ...opts.config } : {};
    const bucket = opts.bucket ?? rawConfig.bucket ?? DEFAULT_BUCKET;
    if (typeof bucket !== 'string' || !BUCKET_RE.test(bucket)) {
      throw new BusError('bad_store', `invalid KVExtensionStore bucket "${String(bucket)}"`);
    }
    const prefix = opts.prefix ?? DEFAULT_PREFIX;
    if (typeof prefix !== 'string' || !PREFIX_RE.test(prefix)) {
      throw new BusError('bad_store', `invalid KVExtensionStore prefix "${String(prefix)}"`);
    }

    this.bucket = bucket;
    this.readOnly = Boolean(opts.readOnly);
    this.#prefix = prefix;
    this.#config = rawConfig;
    this.#env = opts.env ?? process.env;
    this.#pool = opts.pool ?? sharedNatsPool;
    this.#isolated = Boolean(opts.isolated);
    this.#clock = typeof opts.clock === 'function' ? opts.clock : Date.now;
    this.#injectedClient = opts.client ?? null;
  }

  #writable() {
    if (this.readOnly) {
      throw new BusError('read_only', 'extension state storage is open for reading only');
    }
  }

  #now() {
    return Number(this.#clock());
  }

  #cpKey(name) {
    return `${this.#prefix}.cp.${checkExtName(name)}`;
  }

  #pauseKey(name) {
    return `${this.#prefix}.pause.${checkExtName(name)}`;
  }

  #seenKey(name, id) {
    return `${this.#prefix}.seen.${checkExtName(name)}.${sha256Hex(String(id)).slice(0, 32)}`;
  }

  #dlqPrefix(name) {
    return `${this.#prefix}.dlq.${checkNonAllExtName(name)}`;
  }

  #dlqKey(name, id) {
    return `${this.#dlqPrefix(name)}.${dlqKeyToken(id)}`;
  }

  #leaseKey(key) {
    if (typeof key !== 'string' || !LEASE_KEY_RE.test(key)) {
      throw new BusError('bad_config', `invalid extension leader lease key "${String(key)}"`);
    }
    return `${this.#prefix}.lease.${key}`;
  }

  async #open() {
    if (this.#injectedClient) return this.#injectedClient;
    if (this.#client && !this.#handle?.nc?.isClosed?.()) return this.#client;
    if (this.#openPromise) return this.#openPromise;

    this.#openPromise = (async () => {
      const handle = await this.#pool.acquire(this.#config, {
        env: this.#env,
        name: 'agent-bus-ext-store',
        isolated: this.#isolated,
      });
      try {
        const kv = await handle.kv(this.bucket, {
          create: this.#config.provision === true,
          history: 1,
        });
        const client = new NatsKvClient({
          nc: handle.nc,
          js: handle.js,
          kv,
          bucket: this.bucket,
          timeoutMs: this.#config.timeout_ms ?? 5000,
        });
        this.#handle = handle;
        this.#client = client;
        return client;
      } catch (err) {
        await handle.release().catch(() => {});
        throw err;
      } finally {
        this.#openPromise = null;
      }
    })();

    return this.#openPromise;
  }

  async getCheckpoint(name) {
    const client = await this.#open();
    const { value } = await client.getJson(this.#cpKey(name));
    if (!value || typeof value !== 'object') {
      return { seq: 0, cursors: {}, updated_at: null };
    }
    return {
      seq: Number.isInteger(value.seq) && value.seq >= 0 ? value.seq : 0,
      cursors: isPlainObject(value.cursors) ? { ...value.cursors } : {},
      updated_at: typeof value.updated_at === 'string' ? value.updated_at : null,
    };
  }

  async setCheckpoint(name, patch = {}) {
    this.#writable();
    const client = await this.#open();
    const { value } = await client.cas(this.#cpKey(name), (cur) => {
      const prev = cur && typeof cur === 'object'
        ? {
            seq: Number.isInteger(cur.seq) && cur.seq >= 0 ? cur.seq : 0,
            cursors: isPlainObject(cur.cursors) ? { ...cur.cursors } : {},
          }
        : { seq: 0, cursors: {} };
      return {
        seq: patch.seq ?? prev.seq,
        cursors: { ...prev.cursors, ...(patch.cursors ?? {}) },
        updated_at: new Date(this.#now()).toISOString(),
      };
    });
    return {
      seq: value.seq,
      cursors: { ...value.cursors },
      updated_at: value.updated_at,
    };
  }

  async isPaused(name) {
    const key = checkExtName(name);
    const client = await this.#open();
    const allRow = await client.getJson(this.#pauseKey('ALL'));
    if (allRow.value?.paused === true) return true;
    if (key === 'ALL') return false;
    const ownRow = await client.getJson(this.#pauseKey(key));
    return ownRow.value?.paused === true;
  }

  async setPaused(name, on) {
    this.#writable();
    const client = await this.#open();
    const key = this.#pauseKey(name);
    if (on) {
      await client.putJson(key, { paused: true, at: new Date(this.#now()).toISOString() });
    } else {
      await client.delete(key, { purge: true });
    }
  }

  async hasInboundSeen(name, id) {
    const client = await this.#open();
    const { value } = await client.getJson(this.#seenKey(name, id));
    return value !== null;
  }

  async markInboundSeen(name, id) {
    this.#writable();
    const client = await this.#open();
    await client.putJson(this.#seenKey(name, id), {
      id: String(id),
      at: new Date(this.#now()).toISOString(),
    });
  }

  async addDeadLetter(name, entry) {
    this.#writable();
    const key = checkNonAllExtName(name);
    const record = normalizeDeadLetter(key, entry);
    const client = await this.#open();
    await client.putJson(this.#dlqKey(key, record.id), record);
    return structuredClone(record);
  }

  async listDeadLetters(name, { limit } = {}) {
    const key = checkNonAllExtName(name);
    const client = await this.#open();
    const keys = await client.listKeys(this.#dlqPrefix(key));
    const records = [];
    for (const fullKey of keys) {
      const { value } = await client.getJson(fullKey);
      if (value && typeof value === 'object') {
        records.push(value);
      }
    }
    records.sort((a, b) => {
      const sa = a.seq ?? Number.MAX_SAFE_INTEGER;
      const sb = b.seq ?? Number.MAX_SAFE_INTEGER;
      if (sa !== sb) return sa - sb;
      return String(a.at ?? '').localeCompare(String(b.at ?? ''));
    });
    const sliced = limit !== undefined
      ? (limit <= 0 ? [] : records.slice(0, limit))
      : records;
    return sliced.map((r) => structuredClone(r));
  }

  async removeDeadLetter(name, idOrSeq) {
    this.#writable();
    const key = checkNonAllExtName(name);
    const client = await this.#open();

    // Fast path for exact seq or direct id match.
    const candidates = [];
    if (typeof idOrSeq === 'number' || /^\d+$/.test(String(idOrSeq))) {
      candidates.push(this.#dlqKey(key, `seq-${idOrSeq}`));
    }
    candidates.push(this.#dlqKey(key, String(idOrSeq)));
    for (const directKey of [...new Set(candidates)]) {
      const { value } = await client.getJson(directKey);
      if (value && matchesDeadLetterKey(value, idOrSeq)) {
        await client.delete(directKey, { purge: true });
        return true;
      }
    }

    const keys = await client.listKeys(this.#dlqPrefix(key));
    for (const fullKey of keys) {
      const { value } = await client.getJson(fullKey);
      if (value && matchesDeadLetterKey(value, idOrSeq)) {
        await client.delete(fullKey, { purge: true });
        return true;
      }
    }
    return false;
  }

  async clearDeadLetters(name) {
    this.#writable();
    const key = checkNonAllExtName(name);
    const client = await this.#open();
    const keys = await client.listKeys(this.#dlqPrefix(key));
    let removed = 0;
    for (const fullKey of keys) {
      const { value } = await client.getJson(fullKey);
      if (value !== null) {
        await client.delete(fullKey, { purge: true });
        removed++;
      }
    }
    return removed;
  }

  /**
   * Create a `LeaseCoordinator` backed by JetStream KV revision CAS for active-standby
   * HA `ExtensionHost` leader election across multiple replicas.
   */
  createLeaderLease({ ttlMs = 30_000, renewRatio = 1 / 3, onLost = () => {} } = {}) {
    const store = this;
    return new LeaseCoordinator(
      {
        async acquire(leaseKey, owner, ttl) {
          store.#writable();
          const client = await store.#open();
          let fence = null;
          const { changed } = await client.cas(store.#leaseKey(leaseKey), (cur) => {
            const now = store.#now();
            if (cur && cur.owner && cur.expiresAt > now) return undefined;
            fence = crypto.randomUUID();
            return { owner, fence, expiresAt: now + ttl };
          });
          return changed ? fence : null;
        },
        async renew(leaseKey, owner, fence, ttl) {
          store.#writable();
          const client = await store.#open();
          const { changed } = await client.cas(store.#leaseKey(leaseKey), (cur) => {
            const now = store.#now();
            if (!cur || cur.owner !== owner || cur.fence !== fence || cur.expiresAt <= now) {
              return undefined;
            }
            return { owner, fence, expiresAt: now + ttl };
          });
          return Boolean(changed);
        },
        async release(leaseKey, owner, fence) {
          if (store.readOnly) return false;
          const client = await store.#open();
          const { changed } = await client.cas(store.#leaseKey(leaseKey), (cur) => {
            if (!cur || cur.owner !== owner || cur.fence !== fence) return undefined;
            return { owner: null, fence: null, expiresAt: 0 };
          });
          return Boolean(changed);
        },
      },
      { ttlMs, renewRatio, onLost },
    );
  }

  /** Convenience helper to execute `fn` while holding a JetStream KV leader lease. */
  async withLeaderLease(leaseKey, owner, fn, { ttlMs, renewRatio, onLost, signal } = {}) {
    const coordinator = this.createLeaderLease({ ttlMs, renewRatio, onLost });
    return coordinator.withLease(leaseKey, owner, fn, { signal });
  }

  async health() {
    const started = Date.now();
    try {
      const client = await this.#open();
      if (typeof client.kv.status === 'function') {
        await client.kv.status();
      } else {
        await client.getJson(this.#pauseKey('ALL'));
      }
      return { ok: true, bucket: this.bucket, ms: Date.now() - started };
    } catch (err) {
      return {
        ok: false,
        bucket: this.bucket,
        ms: Date.now() - started,
        code: err?.code ?? 'nats_unavailable',
        detail: scrubText(err?.message ?? 'KV extension store unavailable'),
      };
    }
  }

  async close() {
    const handle = this.#handle;
    this.#handle = null;
    this.#client = null;
    this.#openPromise = null;
    if (handle) await handle.release().catch(() => {});
  }
}

/**
 * Fixed registry table of ExtensionStore backends (`file`, `nats`, `memory`) using TypeRegistry.
 */
export const EXTENSION_STORE_REGISTRY = createTypeRegistry(
  'extension store',
  {
    file: (opts = {}) => {
      const dir = typeof opts === 'string' ? opts : (opts.stateDir ?? opts.dir);
      if (!dir) {
        throw new BusError('bad_store', 'file extension store requires a stateDir');
      }
      return new FileExtensionStore(dir, typeof opts === 'object' ? { readOnly: opts.readOnly } : {});
    },
    nats: (opts = {}) => new KVExtensionStore(opts),
    memory: () => new MemoryExtensionStore(),
  },
  {
    validate: (store) => checkExtensionStore(store),
    errorCode: 'bad_store',
  },
);

export const EXTENSION_STORE_TYPES = EXTENSION_STORE_REGISTRY.asObject();

/** Instantiate and validate a configured ExtensionStore by type (`file`, `nats`, `memory`). */
export function createExtensionStore(type, ...args) {
  return EXTENSION_STORE_REGISTRY.create(type, ...args);
}
