import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { BusError } from './errors.mjs';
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
 *                   never in a command line, where `ps` could read it.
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
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, value, { mode: 0o600 });
    fs.chmodSync(tmp, 0o600);
    fs.renameSync(tmp, file);
  }

  delete(key) {
    fs.rmSync(this._file(key), { force: true });
  }

  describe() { return `file under ${this.dir} (mode 0600)`; }
}

const defaultRun = (args, input) => {
  const r = spawnSync('security', args, { input, encoding: 'utf8' });
  return { status: r.status, stdout: r.stdout ?? '', error: r.error };
};

export class KeychainStore {
  /** `run(args, input)` -> { status, stdout }: replaceable, so tests never reach a real keychain. */
  constructor({ run = defaultRun, account = os.userInfo().username } = {}) {
    if (!/^[A-Za-z0-9._-]+$/.test(account)) throw new BusError('store_failed', 'the account name for the keychain has characters this store does not quote');
    this.run = run;
    this.account = account;
  }

  _svc(key) { return KEYCHAIN_PREFIX + checkKey(key); }

  get(key) {
    const r = this.run(['find-generic-password', '-a', this.account, '-s', this._svc(key), '-w']);
    if (r.status === 44) return undefined; // item not found
    if (r.status !== 0) throw new BusError('store_failed', `the keychain could not read ${key} (exit ${r.status})`);
    return r.stdout.replace(/\r?\n$/, '');
  }

  set(key, value) {
    // The hex form keeps any character out of the interactive parser; `-i` keeps the value off the command line.
    const hex = Buffer.from(String(value), 'utf8').toString('hex');
    const r = this.run(['-i'], `add-generic-password -U -a ${this.account} -s ${this._svc(key)} -X ${hex}\n`);
    if (r.status !== 0) throw new BusError('store_failed', `the keychain could not store ${key} (exit ${r.status})`);
  }

  delete(key) {
    const r = this.run(['delete-generic-password', '-a', this.account, '-s', this._svc(key)]);
    if (r.status !== 0 && r.status !== 44) throw new BusError('store_failed', `the keychain could not delete ${key} (exit ${r.status})`);
  }

  describe() { return 'macOS keychain'; }
}

export function keychainAvailable(run = defaultRun) {
  const r = run(['help']);
  return !r.error;
}

/** The store this machine should use for what it is given. */
export function openStore({ env = process.env, platform = process.platform, run, home } = {}) {
  const want = env.AGENT_BUS_CREDENTIAL_STORE || 'auto';
  if (!['auto', 'file', 'keychain'].includes(want)) throw new BusError('bad_config', 'AGENT_BUS_CREDENTIAL_STORE must be auto, file or keychain');
  const useKeychain = want === 'keychain' || (want === 'auto' && platform === 'darwin' && keychainAvailable(run));
  if (useKeychain) return new KeychainStore({ run });
  return new FileStore({ dir: credentialDir(env), home });
}
