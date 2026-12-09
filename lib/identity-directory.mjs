// A directory entry is read and updated by revision. File commits use a hard
// link for compare-and-swap, including between hosts on a shared POSIX mount.
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { BusError } from './errors.mjs';
import { ensureDir } from './util.mjs';

const conflict = () => new BusError('directory_busy', 'The identity directory changed concurrently. Retry the operation.');
const unavailable = () => new BusError('directory_offline', 'The configured identity directory is unavailable.');
const REVISIONS = /^\d{16}\.json$/;
const KEY_RE = /^[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*$/;
const LIMIT = 1024 * 1024;
const LIST_CONCURRENCY = 16;

function checkKey(key) {
  if (typeof key !== 'string' || key.length > 160 || !KEY_RE.test(key)) {
    throw new BusError('directory_invalid', 'Invalid identity directory key.');
  }
  return key;
}

function encoded(value) {
  const bytes = Buffer.from(JSON.stringify(value));
  if (bytes.length > LIMIT) {
    throw new BusError('directory_full', 'The identity directory record exceeds its size limit.');
  }
  return bytes;
}

function ensureKeyDir(dir, shared) {
  if (!shared) {
    ensureDir(dir);
    return;
  }
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o2750 });
    fs.chmodSync(dir, 0o2750);
  } catch (err) {
    if (err.code !== 'EEXIST' && err.code !== 'EPERM') throw err;
  }
}

function fileDirectory(base, local) {
  const shared = !local;
  if (local) ensureDir(base);
  if (!fs.statSync(base).isDirectory()) throw unavailable();
  const keyDir = (key) => path.join(base, checkKey(key));
  const file = (key, rev) => path.join(keyDir(key), String(rev).padStart(16, '0') + '.json');

  return {
    async read(key) {
      checkKey(key);
      for (let i = 0; i < 8; i++) {
        let names;
        try {
          names = fs.readdirSync(keyDir(key));
        } catch (err) {
          if (err.code === 'ENOENT') return { rev: 0, value: null };
          throw err;
        }
        const last = names.filter((n) => REVISIONS.test(n)).sort().at(-1);
        if (!last) return { rev: 0, value: null };
        const rev = Number(last.slice(0, -5));
        let fd;
        try {
          const name = file(key, rev);
          fd = fs.openSync(name, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
          const st = fs.fstatSync(fd);
          if (!st.isFile() || st.size > LIMIT) {
            throw new BusError('directory_invalid', 'Invalid identity directory record.');
          }
          return { rev, value: JSON.parse(fs.readFileSync(fd, 'utf8')) };
        } catch (err) {
          if (err.code === 'ENOENT') continue;
          throw err;
        } finally {
          if (fd !== undefined) fs.closeSync(fd);
        }
      }
      throw conflict();
    },

    async cas(key, rev, value) {
      const dir = keyDir(key);
      ensureKeyDir(dir, shared);
      const tmp = path.join(dir, '.' + randomUUID() + '.tmp');
      try {
        fs.writeFileSync(tmp, encoded(value), { flag: 'wx', mode: 0o600 });
        if (shared) {
          try {
            fs.chmodSync(tmp, 0o640);
          } catch (err) {
            if (err.code !== 'EPERM') throw err;
          }
        }
        try {
          fs.linkSync(tmp, file(key, rev + 1));
        } catch (err) {
          if (err.code === 'EEXIST') return false;
          throw err;
        }
        // Keep the newest three commits so a slow reader or paused writer is
        // fenced cleanly without racing against premature compaction.
        const newest = await this.read(key);
        if (newest.rev > rev + 1) {
          if (newest.rev > rev + 3) fs.rmSync(file(key, rev + 1), { force: true });
          return false;
        }
        if (rev >= 3) fs.rmSync(file(key, rev - 2), { force: true });
        return true;
      } finally {
        fs.rmSync(tmp, { force: true });
      }
    },

    async list(prefix) {
      let entries;
      try {
        entries = fs.readdirSync(base, { withFileTypes: true });
      } catch (err) {
        if (err.code === 'ENOENT') return {};
        throw err;
      }
      const out = {};
      for (const entry of entries) {
        if (!entry.isDirectory() || !entry.name.startsWith(prefix) || !KEY_RE.test(entry.name)) continue;
        try {
          const { value } = await this.read(entry.name);
          if (value !== null) out[entry.name] = value;
        } catch {
          // Quarantine corrupt or unreadable individual entries instead of failing the directory.
        }
      }
      return out;
    },

    async remove(key) {
      fs.rmSync(keyDir(key), { recursive: true, force: true });
    },
  };
}

async function natsDirectory(cfg, env) {
  const { openJetStream } = await import('./nats-client.mjs');
  const bucket = cfg.bucket ?? 'AGENT_BUS_IDENTITIES';
  const conn = await openJetStream(cfg, { env, name: 'agent-bus-identity' });
  try {
    const kv = await conn.kv(bucket, { create: cfg.provision === true });
    return {
      async read(key) {
        checkKey(key);
        const e = await kv.get(key);
        if (!e || e.operation === 'DEL' || e.operation === 'PURGE') return { rev: 0, value: null };
        if (e.value.length > LIMIT) {
          throw new BusError('directory_invalid', 'Invalid identity directory record.');
        }
        return { rev: e.revision, value: JSON.parse(Buffer.from(e.value).toString()) };
      },

      async cas(key, rev, value) {
        checkKey(key);
        try {
          if (rev) await kv.update(key, encoded(value), rev);
          else await kv.create(key, encoded(value));
          return true;
        } catch (err) {
          // Only an observed winning revision turns a failed write into a
          // retry. A permission or transport error must surface.
          const current = await this.read(key);
          if (current.rev !== rev) return false;
          throw err;
        }
      },

      async list(prefix) {
        const base = '$KV.' + bucket + '.';
        const keys = [];
        for (let offset = 0; ;) {
          const resp = (
            await conn.nc.request(
              '$JS.API.STREAM.INFO.KV_' + bucket,
              Buffer.from(JSON.stringify({ subjects_filter: base + prefix + '>', offset })),
              { timeout: cfg.timeout_ms ?? 5000 },
            )
          ).json();
          if (resp.error) throw unavailable();
          const chunk = Object.keys(resp.state?.subjects ?? {});
          for (const subject of chunk) {
            const key = subject.slice(base.length);
            if (key.startsWith(prefix) && KEY_RE.test(key)) keys.push(key);
          }
          offset += chunk.length;
          if (!chunk.length || offset >= (resp.total ?? chunk.length)) break;
        }
        const out = {};
        for (let i = 0; i < keys.length; i += LIST_CONCURRENCY) {
          const batch = keys.slice(i, i + LIST_CONCURRENCY);
          const results = await Promise.all(
            batch.map(async (key) => {
              try {
                const { value } = await this.read(key);
                return [key, value];
              } catch {
                return [key, null];
              }
            }),
          );
          for (const [key, value] of results) {
            if (value !== null) out[key] = value;
          }
        }
        return out;
      },

      async remove(key) {
        checkKey(key);
        try {
          await kv.purge(key);
        } catch {
          try {
            await kv.delete(key);
          } catch {
            // Best-effort expiration cleanup.
          }
        }
      },

      isClosed: () => conn.nc.isClosed(),
      close: () => conn.close(),
    };
  } catch (err) {
    await conn.close();
    throw err;
  }
}

function validateDirectoryConfig(cfg) {
  if (
    cfg &&
    !(typeof cfg === 'string' && path.isAbsolute(cfg)) &&
    !(cfg.type === 'nats' && (cfg.bucket == null || /^[A-Za-z0-9_-]{1,64}$/.test(cfg.bucket)))
  ) {
    throw new BusError('bad_config', 'identity.directory must be an absolute shared directory or a NATS bucket configuration.');
  }
}

async function openBackend(config, env) {
  const cfg = config.identity?.directory;
  validateDirectoryConfig(cfg);
  return cfg?.type === 'nats'
    ? natsDirectory(cfg, env)
    : fileDirectory(cfg ?? path.join(config.root, 'identity', 'directory'), !cfg);
}

/** Persistent identity directory handle (reuses one NATS connection across calls). */
export async function openIdentityDirectory(config, env = process.env) {
  validateDirectoryConfig(config.identity?.directory);
  let db = null;
  let closed = false;

  async function ensure() {
    if (closed) throw unavailable();
    if (db && (!db.isClosed || !db.isClosed())) return db;
    db = await openBackend(config, env);
    return db;
  }

  async function run(op) {
    try {
      const handle = await ensure();
      return await op(handle);
    } catch (err) {
      if (db?.isClosed?.()) db = null;
      if (err instanceof BusError) throw err;
      throw unavailable();
    }
  }

  return {
    read: (key) => run(async (handle) => (await handle.read(key)).value),
    list: (prefix) => run((handle) => handle.list(prefix)),
    remove: (key) => run((handle) => handle.remove(key)),
    change: (key, update) =>
      run(async (handle) => {
        for (let n = 0; n < 32; n++) {
          const { rev, value } = await handle.read(key);
          const next = update(value);
          if (next === undefined) return value;
          if (await handle.cas(key, rev, next)) return next;
        }
        throw conflict();
      }),
    async close() {
      closed = true;
      const current = db;
      db = null;
      await current?.close?.();
    },
  };
}

export function identityDirectory(config, env = process.env) {
  validateDirectoryConfig(config.identity?.directory);
  async function using(operation) {
    let db;
    try {
      db = await openBackend(config, env);
      return await operation(db);
    } catch (err) {
      if (err instanceof BusError) throw err;
      throw unavailable();
    } finally {
      await db?.close?.();
    }
  }
  return {
    read: (key) => using(async (db) => (await db.read(key)).value),
    list: (prefix) => using((db) => db.list(prefix)),
    remove: (key) => using((db) => db.remove(key)),
    change: (key, update) =>
      using(async (db) => {
        for (let n = 0; n < 32; n++) {
          const { rev, value } = await db.read(key);
          const next = update(value);
          if (next === undefined) return value;
          if (await db.cas(key, rev, next)) return next;
        }
        throw conflict();
      }),
  };
}
