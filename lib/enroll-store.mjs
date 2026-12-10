import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { BusError } from './errors.mjs';
import { createTypeRegistry } from './registry-table.mjs';
import { ensureDir, expandHome } from './util.mjs';

/**
 * CREDENTIAL STORE INTERFACE. Where a machine keeps the secrets it is given. Keys are
 * `<adapter>/<credential name>` (for example `teams/TEAMS_SECRET`), plus `enroll-key/<agent>` for a
 * requester's private key. The store holds values and nothing else; it has no idea what they are for.
 *
 *   get(key)           -> string | undefined
 *   set(key, value)    -> void
 *   delete(key)        -> void
 *   describe()         -> a one-line, secret-free description for output ("macOS keychain", "file ...")
 *
 * Three implementations:
 *   KeychainStore   the macOS keychain through `security`. The value goes in on stdin (`security -i`),
 *                   never in a command line, where `ps` could read it. `security ... -w` prints any value
 *                   that has a byte outside printable ASCII (a newline, a tab, an accent: a PEM key has newlines)
 *                   as a lower-case hex string, so a value like that is stored as `b64:<base64>` and read back
 *                   from it (see `needsMarker`). Values that print as they are stay as they are.
 *   FileStore       one file per key, mode 0600, in a 0700 directory derived from the environment
 *                   (never from a config file, and never inside a git work tree).
 *   EnvStore        read-only: a key's value comes from an environment variable (the approver's own copy).
 * `openStore` picks Keychain where `security` exists, else File. AGENT_BUS_CREDENTIAL_STORE=file|keychain
 * forces one.
 */
export const KEY_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}(?:\/[A-Za-z0-9][A-Za-z0-9._-]{0,63}){1,2}$/;
export const KEYCHAIN_PREFIX = 'agent-bus/';

const checkKey = (key) => {
  if (typeof key !== 'string' || !KEY_RE.test(key) || key.split('/').includes('..')) throw new BusError('bad_key', `bad credential key ${String(key).slice(0, 80)}`);
  return key;
};

export class EnvStore {
  /** `map`: store key -> environment variable name. */
  constructor(env = process.env, map = {}) {
    this.env = env;
    this.map = map;
  }

  get(key) {
    const name = this.map[key];
    const v = name ? this.env[name] : undefined;
    return v ? v : undefined;
  }

  set() { throw new BusError('store_readonly', 'the environment store is read-only'); }
  delete() { throw new BusError('store_readonly', 'the environment store is read-only'); }
  describe() { return 'environment'; }
  health() { return { ok: true, type: 'env', readOnly: true }; }
}

/** Is there a `.git` in `dir` or any parent below the home directory? Home itself does not count. */
export function insideRepo(dir, home = os.homedir()) {
  let d = path.resolve(dir);
  const stop = path.resolve(home);
  for (;;) {
    if (d === stop) return false;
    if (fs.existsSync(path.join(d, '.git'))) return true;
    const up = path.dirname(d);
    if (up === d) return false;
    d = up;
  }
}

/** The credential directory: from the environment and the home directory only. */
export function credentialDir(env = process.env) {
  if (env.AGENT_BUS_CREDENTIAL_DIR) return path.resolve(expandHome(env.AGENT_BUS_CREDENTIAL_DIR));
  const home = env.HOME || os.homedir();
  const base = env.XDG_STATE_HOME ? expandHome(env.XDG_STATE_HOME) : path.join(home, '.local', 'state');
  return path.join(base, 'agent-bus', 'credentials');
}

export class FileStore {
  constructor({ dir, home = os.homedir() }) {
    if (insideRepo(dir, home)) throw new BusError('store_in_repo', `refusing to keep credentials under ${dir}: it is inside a git work tree`);
    this.dir = dir;
  }

  _file(key) {
    return path.join(this.dir, ...checkKey(key).split('/'));
  }

  get(key) {
    try {
      return fs.readFileSync(this._file(key), 'utf8');
    } catch (err) {
      if (err.code === 'ENOENT') return undefined;
      throw new BusError('store_failed', `cannot read the credential file for ${key}`);
    }
  }

  set(key, value) {
    const file = this._file(key);
    ensureDir(this.dir, 0o700);
    ensureDir(path.dirname(file), 0o700);
    const tmp = `${file}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
    fs.writeFileSync(tmp, value, { mode: 0o600, flag: 'wx' });
    fs.chmodSync(tmp, 0o600);
    fs.renameSync(tmp, file);
  }

  delete(key) {
    fs.rmSync(this._file(key), { force: true });
  }

  describe() { return `file under ${this.dir} (mode 0600)`; }

  health() {
    try {
      if (!fs.existsSync(this.dir)) {
        return { ok: true, type: 'file', dir: this.dir, exists: false };
      }
      const st = fs.statSync(this.dir);
      if (!st.isDirectory()) {
        return { ok: false, type: 'file', code: 'store_failed', detail: 'credential store path is not a directory' };
      }
      if ((st.mode & 0o077) !== 0) {
        return { ok: false, type: 'file', code: 'insecure_permissions', detail: 'credential store directory must be mode 0700' };
      }
      return { ok: true, type: 'file', dir: this.dir, exists: true };
    } catch (err) {
      return { ok: false, type: 'file', code: 'store_failed', detail: err?.code ?? 'unreadable' };
    }
  }
}

const defaultRun = (args, input) => {
  const r = spawnSync('security', args, { input, encoding: 'utf8' });
  return { status: r.status, stdout: r.stdout ?? '', error: r.error };
};

/** Marks a keychain value this store wrote in base64, because `security -w` would have printed the raw value as hex. */
export const B64_MARKER = 'b64:';
const BASE64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const HEX_RE = /^(?:[0-9a-fA-F]{2})+$/;
const PLAIN_RE = /^[\x20-\x7e]*$/; // what `security -w` prints as it is

/**
 * The text behind an old-style hex print, or undefined. macOS printed a multi-line value (the PEM private key
 * stored before the marker existed) as hex, and nothing marks it. It is decoded only when the whole output is
 * hex AND decodes to valid UTF-8 that contains a newline and no control character but CR, LF and tab. A hex
 * token or a 64-digit public key does not meet that (random bytes are not valid text), so it is returned as it is.
 */
export function decodeLegacyHex(raw) {
  if (!HEX_RE.test(raw)) return undefined;
  let text;
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.from(raw, 'hex')); } catch { return undefined; }
  if (!text.includes('\n') || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(text)) return undefined;
  return text;
}

/** Does this value need the base64 marker to come back the same? Non-printable bytes, a value that already starts with the marker, or a plain value that would be mistaken for old-style hex. */
export const needsMarker = (value) => !PLAIN_RE.test(value) || value.startsWith(B64_MARKER) || decodeLegacyHex(value) !== undefined;

export class KeychainStore {
  /** `run(args, input)` -> { status, stdout }: replaceable, so tests never reach a real keychain. */
  constructor({ run = defaultRun, account = os.userInfo().username } = {}) {
    this.run = run;
    this.account = /^[A-Za-z0-9_][A-Za-z0-9._-]*$/.test(account) ? account
      : `encoded:${createHash('sha256').update(account).digest('hex')}`;
  }

  _svc(key) { return KEYCHAIN_PREFIX + checkKey(key); }

  get(key) {
    const r = this.run(['find-generic-password', '-a', this.account, '-s', this._svc(key), '-w']);
    if (r.status === 44) return undefined; // item not found
    if (r.status !== 0) throw new BusError('store_failed', `the keychain could not read ${key} (exit ${r.status})`);
    const raw = r.stdout.replace(/\r?\n$/, '');
    if (raw.startsWith(B64_MARKER)) {
      const body = raw.slice(B64_MARKER.length);
      if (BASE64_RE.test(body)) return Buffer.from(body, 'base64').toString('utf8');
    }
    return decodeLegacyHex(raw) ?? raw;
  }

  set(key, value) {
    // The hex form keeps any character out of the interactive parser; `-i` keeps the value off the command line.
    // A value that `security -w` would print as hex is stored as `b64:<base64>`, which prints as it is and reads back exactly.
    const text = String(value);
    const hex = Buffer.from(needsMarker(text) ? B64_MARKER + Buffer.from(text, 'utf8').toString('base64') : text, 'utf8').toString('hex');
    const r = this.run(['-i'], `add-generic-password -U -a ${this.account} -s ${this._svc(key)} -X ${hex}\n`);
    if (r.status !== 0) throw new BusError('store_failed', `the keychain could not store ${key} (exit ${r.status})`);
  }

  delete(key) {
    const r = this.run(['delete-generic-password', '-a', this.account, '-s', this._svc(key)]);
    if (r.status !== 0 && r.status !== 44) throw new BusError('store_failed', `the keychain could not delete ${key} (exit ${r.status})`);
  }

  describe() { return 'macOS keychain'; }

  health() {
    if (keychainAvailable(this.run)) {
      return { ok: true, type: 'keychain' };
    }
    return { ok: false, type: 'keychain', code: 'store_failed', detail: 'macOS security tool is unavailable' };
  }
}

export function keychainAvailable(run = defaultRun) {
  const r = run(['help']);
  return !r.error;
}

export const CREDENTIAL_STORE_REGISTRY = createTypeRegistry(
  'credential store',
  {
    auto: ({ env = process.env, platform = process.platform, run, home } = {}) => {
      const useKeychain = platform === 'darwin' && keychainAvailable(run);
      return useKeychain ? new KeychainStore({ run }) : new FileStore({ dir: credentialDir(env), home });
    },
    file: ({ env = process.env, home } = {}) => new FileStore({ dir: credentialDir(env), home }),
    keychain: ({ run } = {}) => new KeychainStore({ run }),
  },
  { errorCode: 'bad_config' },
);

export const CREDENTIAL_STORE_TYPES = CREDENTIAL_STORE_REGISTRY.asObject();

/** The store this machine should use for what it is given. */
export function openStore({ env = process.env, platform = process.platform, run, home, registry = CREDENTIAL_STORE_REGISTRY } = {}) {
  const want = env.AGENT_BUS_CREDENTIAL_STORE || 'auto';
  return registry.create(want, { env, platform, run, home });
}
