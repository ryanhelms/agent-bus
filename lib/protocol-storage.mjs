import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { BusError } from './errors.mjs';
import { ensureDir } from './util.mjs';
import { ProtocolStore, PROTOCOL_KEY, checkProtocolStore, PROTOCOL_RECORD_LIMIT, checkProtocolKey, protocolRecordBytes } from './protocol-store.mjs';
import { MemoryProtocolStore } from './protocol-store-memory.mjs';
import { createTypeRegistry } from './registry-table.mjs';

export { MemoryProtocolStore } from './protocol-store-memory.mjs';

// The two backends for the signed protocol registry. The contract is in protocol-store.mjs.

const fileName = (dir, key) => {
  checkProtocolKey(key);
  const [kind, first, second] = key.split('.');
  return kind === 'receipts' ? path.join(dir, kind, first, second) : path.join(dir, kind, first + '.json');
};

function makeDir(dir, mode) {
  try {
    fs.mkdirSync(dir, { mode });
    fs.chmodSync(dir, mode);
  } catch (err) {
    if (err.code !== 'EEXIST' && err.code !== 'EPERM') throw err;
  }
  if (!fs.lstatSync(dir).isDirectory()) {
    throw new BusError('protocol_invalid', 'Expected a real protocol registry directory');
  }
}

export function initSharedProtocolDirectory(dir) {
  if (!fs.statSync(dir).isDirectory()) {
    throw new BusError('protocol_offline', 'Mount the configured shared registry directory before initialization');
  }
  for (const kind of ['versions', 'stages', 'aborts', 'receipts']) {
    makeDir(path.join(dir, kind), 0o2750);
  }
}

function readFile(file) {
  let fd;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.size > PROTOCOL_RECORD_LIMIT) {
      throw new BusError('protocol_invalid', 'Invalid protocol registry file');
    }
    return JSON.parse(fs.readFileSync(fd, 'utf8'));
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

function latest(dir) {
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch (err) {
    if (err.code === 'ENOENT') return 0;
    throw err;
  }
  return Number(names.filter((n) => /^\d{12}$/.test(n)).sort().at(-1) ?? 0);
}

/** Records are files. A hard link to a temporary file is the atomic create, so it also holds on a shared mount. */
export class FileProtocolStore extends ProtocolStore {
  /** `shared` means a mounted team directory that an operator prepared; otherwise the directory is private and created on demand. */
  constructor({ directory, shared = false }) {
    super();
    this.dir = directory;
    this.shared = Boolean(shared);
  }

  get type() {
    return 'filesystem';
  }

  #check() {
    if (this.shared && !fs.statSync(this.dir).isDirectory()) {
      throw new BusError('protocol_offline', 'Shared protocol registry directory is unavailable');
    }
  }

  #writeExclusive(dest, value) {
    const parent = path.dirname(dest);
    const tmp = path.join(parent, '.' + randomUUID() + '.tmp');
    try {
      if (!this.shared) ensureDir(parent);
      else if (!fs.existsSync(parent)) makeDir(parent, 0o2750);
      fs.writeFileSync(tmp, protocolRecordBytes(value), { mode: 0o600, flag: 'wx' });
      if (this.shared) {
        try {
          fs.chmodSync(tmp, 0o640);
        } catch (err) {
          if (err.code !== 'EPERM') throw err;
        }
      }
      try {
        fs.linkSync(tmp, dest);
        return true;
      } catch (err) {
        if (err.code === 'EEXIST') return false;
        throw err;
      }
    } finally {
      fs.rmSync(tmp, { force: true });
    }
  }

  async read(key) {
    this.#check();
    const file = fileName(this.dir, key);
    if (!key.startsWith('receipts.')) return readFile(file);
    const seq = latest(file);
    return seq ? readFile(path.join(file, String(seq).padStart(12, '0'))) : null;
  }

  async create(key, value) {
    this.#check();
    return this.#writeExclusive(fileName(this.dir, key), value);
  }

  async receipt(key, value, keep) {
    this.#check();
    const base = fileName(this.dir, key);
    if (this.shared) {
      // An operator can pre-assign this session directory to its writer.
      // A cooperative shared group can alternatively permit self-allocation.
      makeDir(path.dirname(base), 0o2750);
      makeDir(base, 0o2750);
    } else {
      ensureDir(base);
    }
    // Cross-host hard-link CAS does not rely on remote process IDs or clocks.
    for (let i = 0; i < 32; i++) {
      const n = latest(base);
      const old = n ? readFile(path.join(base, String(n).padStart(12, '0'))) : null;
      if (old && keep(old, value)) return old;
      if (this.#writeExclusive(path.join(base, String(n + 1).padStart(12, '0')), value)) {
        // Compact old receipt generations while keeping the newest three for slow readers.
        if (n >= 3) fs.rmSync(path.join(base, String(n - 2).padStart(12, '0')), { force: true });
        return value;
      }
    }
    throw new BusError('protocol_busy', 'Protocol receipt changed concurrently');
  }

  async receiptKeys() {
    this.#check();
    const root = path.join(this.dir, 'receipts');
    const names = [];
    if (!fs.existsSync(root)) return [];
    for (const session of fs.readdirSync(root, { withFileTypes: true })) {
      if (!session.isDirectory() || !/^\w{64}$/.test(session.name)) continue;
      for (const seq of fs.readdirSync(path.join(root, session.name), { withFileTypes: true })) {
        const key = 'receipts.' + session.name + '.' + seq.name;
        if (seq.isDirectory() && PROTOCOL_KEY.test(key)) names.push(key);
      }
    }
    return names;
  }

  async subscribe(wake) {
    this.#check();
    const versions = path.join(this.dir, 'versions');
    if (!this.shared) ensureDir(versions);
    const w = fs.watch(versions, { persistent: false }, (_event, name) => {
      if (!name || /^\d{12}\.json$/.test(String(name))) wake();
    });
    w.on('error', () => {
      w.close();
      wake();
    });
    return () => w.close();
  }
}

/** Records are keys in a JetStream key-value bucket. KV create and update-at-revision are the atomic operations. */
export class NatsProtocolStore extends ProtocolStore {
  /** `open` replaces the JetStream connection; tests use it to run the store against an in-process server. */
  constructor({ config, env, open }) {
    super();
    this.cfg = config;
    this.env = env;
    this.bucket = config.bucket ?? 'AGENT_BUS_PROTOCOL';
    this.open = open;
    this.session = null;
  }

  get type() {
    return 'nats';
  }

  #wrap(err) {
    if (err instanceof BusError) return err;
    return new BusError('protocol_offline', err?.message || 'NATS protocol registry is unavailable');
  }

  #connect() {
    return (this.session ??= (async () => {
      const open = this.open ?? (await import('./nats-client.mjs')).openJetStream;
      const client = await open(this.cfg, { env: this.env, name: 'agent-bus-protocol' });
      try {
        return { client, kv: await client.kv(this.bucket, { create: this.cfg.provision === true, history: 1 }) };
      } catch (err) {
        await client.close();
        throw err;
      }
    })().catch((err) => {
      this.session = null;
      throw this.#wrap(err);
    }));
  }

  async #row(key) {
    try {
      const { kv } = await this.#connect();
      const e = await kv.get(key);
      if (!e || e.operation === 'DEL' || e.operation === 'PURGE') return { rev: 0, value: null };
      if (e.value.length > PROTOCOL_RECORD_LIMIT) {
        throw new BusError('protocol_too_large', 'Registry record exceeds its size limit');
      }
      return { rev: e.revision, value: JSON.parse(Buffer.from(e.value).toString('utf8')) };
    } catch (err) {
      throw this.#wrap(err);
    }
  }

  async #cas(key, rev, value) {
    const b = protocolRecordBytes(value);
    try {
      const { kv } = await this.#connect();
      try {
        if (rev) await kv.update(key, b, rev);
        else await kv.create(key, b);
        return true;
      } catch (err) {
        if ((await this.#row(key)).rev !== rev) return false;
        throw err;
      }
    } catch (err) {
      throw this.#wrap(err);
    }
  }

  async read(key) {
    return (await this.#row(checkProtocolKey(key))).value;
  }

  async create(key, value) {
    return this.#cas(checkProtocolKey(key), 0, value);
  }

  async receipt(key, value, keep) {
    checkProtocolKey(key);
    for (let i = 0; i < 20; i++) {
      const old = await this.#row(key);
      if (old.value && keep(old.value, value)) return old.value;
      if (await this.#cas(key, old.rev, value)) return value;
    }
    throw new BusError('protocol_busy', 'Protocol receipt changed concurrently');
  }

  async receiptKeys() {
    try {
      const { client } = await this.#connect();
      const base = '$KV.' + this.bucket + '.';
      const keys = [];
      for (let offset = 0; ;) {
        const r = (
          await client.nc.request(
            '$JS.API.STREAM.INFO.KV_' + this.bucket,
            Buffer.from(JSON.stringify({ subjects_filter: base + 'receipts.>', offset })),
            { timeout: this.cfg.timeout_ms ?? 5000 },
          )
        ).json();
        if (r.error) throw new BusError('protocol_offline', 'Cannot enumerate protocol receipts');
        const chunk = Object.keys(r.state?.subjects ?? {});
        keys.push(...chunk.map((s) => s.slice(base.length)).filter((k) => PROTOCOL_KEY.test(k) && k.startsWith('receipts.')));
        offset += chunk.length;
        if (!chunk.length || offset >= (r.total ?? chunk.length)) return keys;
      }
    } catch (err) {
      throw this.#wrap(err);
    }
  }

  async subscribe(wake) {
    try {
      const { client } = await this.#connect();
      // Payload is only a hint. Readers fetch and verify an immutable signed activation.
      const sub = client.nc.subscribe('$KV.' + this.bucket + '.versions.*', {
        callback: (err) => {
          if (!err) wake();
        },
      });
      await client.nc.flush();
      return () => sub.unsubscribe();
    } catch (err) {
      throw this.#wrap(err);
    }
  }

  async close() {
    await (await this.session?.catch(() => null))?.client.close();
  }
}

/**
 * The backends `protocol.registry.type` can name. A fixed table on purpose: a config file selects a
 * type and never names code to load. `directory` is where a filesystem registry lives.
 */
export const PROTOCOL_STORE_REGISTRY = createTypeRegistry(
  'protocol registry',
  {
    filesystem: (cfg, { directory } = {}) => new FileProtocolStore({ directory, shared: Boolean(cfg?.directory) }),
    nats: (cfg, { env } = {}) => new NatsProtocolStore({ config: cfg, env }),
    memory: (cfg = {}) => new MemoryProtocolStore({ state: cfg?.state }),
  },
  {
    validate: checkProtocolStore,
    errorCode: 'bad_config',
  },
);

// Preserve exact enumerable keys (`filesystem`, `nats`) on legacy PROTOCOL_STORE_TYPES
// while exposing `memory` as an own property and full entry on PROTOCOL_STORE_REGISTRY.
const legacyProtocolStoreTypes = {
  filesystem: PROTOCOL_STORE_REGISTRY.get('filesystem'),
  nats: PROTOCOL_STORE_REGISTRY.get('nats'),
};
Object.defineProperty(legacyProtocolStoreTypes, 'memory', {
  value: PROTOCOL_STORE_REGISTRY.get('memory'),
  enumerable: false,
  writable: false,
  configurable: false,
});
export const PROTOCOL_STORE_TYPES = Object.freeze(legacyProtocolStoreTypes);

export function createProtocolStore(cfg, ctx, { registry = PROTOCOL_STORE_REGISTRY } = {}) {
  const type = cfg?.type ?? 'filesystem';
  return registry.create(type, cfg ?? {}, ctx ?? {});
}
