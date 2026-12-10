import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { BusError } from './errors.mjs';
import { ensureDir } from './util.mjs';

const NAME_RE = /^[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*$/;
const PREFIX_RE = /^[A-Za-z0-9_.-]*$/;
const REVISION_RE = /^\d{16}\.json$/;
const DEFAULT_MAX_BYTES = 65536;
const DEFAULT_STORE_MAX_BYTES = 1024 * 1024;
const READ_RETRIES = 8;

function validateName(name) {
  if (typeof name !== 'string' || name.length === 0 || name.length > 160 || !NAME_RE.test(name)) {
    throw new BusError('cas_invalid_key', `Invalid FileCasStore entry name "${String(name)}"`);
  }
  return name;
}

function readBounded(fd, maxBytes) {
  const chunks = [];
  let total = 0;
  const step = Math.min(Math.max(maxBytes, 4096), 65536);
  const scratch = Buffer.allocUnsafe(step);
  while (true) {
    const remaining = maxBytes + 1 - total;
    const toRead = Math.min(scratch.length, remaining);
    const n = fs.readSync(fd, scratch, 0, toRead, null);
    if (n === 0) break;
    total += n;
    if (total > maxBytes) {
      throw new BusError('file_too_large', `File exceeds maximum allowed size of ${maxBytes} bytes`);
    }
    chunks.push(Buffer.from(scratch.subarray(0, n)));
  }
  return Buffer.concat(chunks, total);
}

/**
 * Safely read a private or sensitive file without following symlinks (`O_NOFOLLOW`),
 * verifying regular-file type, optional owner-only permissions (`mode & 0o077 === 0`),
 * and enforcing a strict upper byte bound.
 */
export function readPrivateFile(
  filePath,
  { maxBytes = DEFAULT_MAX_BYTES, requireOwnerOnly = false, encoding = 'utf8' } = {},
) {
  if (typeof filePath !== 'string' || !filePath.length) {
    throw new BusError('invalid_file', 'File path must be a non-empty string');
  }
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) {
    throw new BusError('bad_config', 'maxBytes must be a positive integer');
  }
  let fd;
  try {
    fd = fs.openSync(filePath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  } catch (err) {
    if (err.code === 'ELOOP' || err.code === 'EMLINK') {
      throw new BusError('symlink_rejected', `Refusing to follow symbolic link at "${filePath}"`);
    }
    throw err;
  }
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) {
      throw new BusError('invalid_file', `Expected a regular file at "${filePath}"`);
    }
    if (st.size > maxBytes) {
      throw new BusError('file_too_large', `File exceeds maximum allowed size of ${maxBytes} bytes`);
    }
    if (requireOwnerOnly && process.platform !== 'win32') {
      const wrongOwner = typeof process.getuid === 'function' && st.uid !== process.getuid();
      if (wrongOwner || (st.mode & 0o077) !== 0) {
        throw new BusError('insecure_permissions', 'File must be owner-private and owned by the current user');
      }
    }
    const buf = readBounded(fd, maxBytes);
    return encoding === null ? buf : buf.toString(encoding);
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Atomically create `targetPath` only if it does not already exist by writing a sibling
 * temporary file, setting its mode, and linking it into place (`fs.linkSync`).
 * Returns `true` when this call created `targetPath`, or `false` on `EEXIST`.
 */
export function writeExclusiveHardLink(targetPath, content, { mode = 0o640 } = {}) {
  if (typeof targetPath !== 'string' || !targetPath.length) {
    throw new BusError('invalid_file', 'Target path must be a non-empty string');
  }
  const parent = path.dirname(targetPath);
  if (!fs.existsSync(parent)) ensureDir(parent);
  const tmp = path.join(parent, `.${randomUUID()}.tmp`);
  try {
    fs.writeFileSync(tmp, content, { flag: 'wx', mode: 0o600 });
    try {
      fs.chmodSync(tmp, mode);
    } catch (err) {
      if (err.code !== 'EPERM') throw err;
    }
    try {
      fs.linkSync(tmp, targetPath);
      return true;
    } catch (err) {
      if (err.code === 'EEXIST') return false;
      throw err;
    }
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

function ensureEntryDir(dir, shared, dirMode) {
  if (!shared) {
    ensureDir(dir, dirMode);
    return;
  }
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o2750 });
    fs.chmodSync(dir, 0o2750);
  } catch (err) {
    if (err.code !== 'EEXIST' && err.code !== 'EPERM') throw err;
  }
  if (!fs.lstatSync(dir).isDirectory()) {
    throw new BusError('invalid_file', 'Expected a real directory for CAS entry');
  }
}

/**
 * Revisioned POSIX hard-link compare-and-swap JSON store keeping the newest `generations`
 * revisions (default 3) so concurrent readers and paused writers are fenced safely.
 */
export class FileCasStore {
  constructor({
    dir,
    prefix = '',
    generations = 3,
    mode = 0o640,
    dirMode = 0o700,
    maxBytes = DEFAULT_STORE_MAX_BYTES,
    shared = false,
  } = {}) {
    if (typeof dir !== 'string' || !dir.length) {
      throw new BusError('bad_config', 'FileCasStore requires a directory path');
    }
    if (typeof prefix !== 'string' || !PREFIX_RE.test(prefix)) {
      throw new BusError('bad_config', 'FileCasStore prefix contains invalid characters');
    }
    if (!Number.isSafeInteger(generations) || generations < 1) {
      throw new BusError('bad_config', 'FileCasStore generations must be a positive integer');
    }
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) {
      throw new BusError('bad_config', 'FileCasStore maxBytes must be a positive integer');
    }
    this.dir = dir;
    this.prefix = prefix;
    this.generations = generations;
    this.mode = mode;
    this.dirMode = dirMode;
    this.maxBytes = maxBytes;
    this.shared = Boolean(shared);
    if (!this.shared) ensureDir(this.dir, this.dirMode);
  }

  #entryDir(name) {
    validateName(name);
    return path.join(this.dir, this.prefix + name);
  }

  #revFile(entryDir, rev) {
    return path.join(entryDir, `${String(rev).padStart(16, '0')}.json`);
  }

  #listRevisions(entryDir) {
    let names;
    try {
      names = fs.readdirSync(entryDir);
    } catch (err) {
      if (err.code === 'ENOENT') return [];
      throw err;
    }
    return names
      .filter((n) => REVISION_RE.test(n))
      .sort()
      .map((n) => Number(n.slice(0, -5)));
  }

  #compact(entryDir, newestRev) {
    const cutoff = newestRev - this.generations;
    if (cutoff < 1) return;
    for (const rev of this.#listRevisions(entryDir)) {
      if (rev <= cutoff) {
        fs.rmSync(this.#revFile(entryDir, rev), { force: true });
      }
    }
  }

  /** Read the newest committed revision and parsed JSON value for `name`. */
  async read(name) {
    const entryDir = this.#entryDir(name);
    for (let attempt = 0; attempt < READ_RETRIES; attempt++) {
      const revs = this.#listRevisions(entryDir);
      const rev = revs.at(-1);
      if (!rev) return { rev: 0, value: null };
      try {
        const raw = readPrivateFile(this.#revFile(entryDir, rev), { maxBytes: this.maxBytes });
        return { rev, value: JSON.parse(raw) };
      } catch (err) {
        if (err.code === 'ENOENT') continue;
        throw err;
      }
    }
    throw new BusError('cas_conflict', `File CAS entry "${name}" changed concurrently during read`);
  }

  /**
   * Attempt a single revisioned compare-and-swap commit from `expectedRev` to `expectedRev + 1`.
   * Returns `true` if committed as the winning revision, or `false` on concurrent conflict.
   */
  async compareAndSwap(name, expectedRev, value) {
    if (!Number.isSafeInteger(expectedRev) || expectedRev < 0) {
      throw new BusError('bad_config', 'expectedRev must be a non-negative integer');
    }
    const bytes = Buffer.from(JSON.stringify(value), 'utf8');
    if (bytes.length > this.maxBytes) {
      throw new BusError('file_too_large', `CAS record exceeds maximum size of ${this.maxBytes} bytes`);
    }
    const entryDir = this.#entryDir(name);
    ensureEntryDir(entryDir, this.shared, this.dirMode);
    const nextRev = expectedRev + 1;
    const target = this.#revFile(entryDir, nextRev);
    const created = writeExclusiveHardLink(target, bytes, { mode: this.mode });
    if (!created) return false;
    const newest = await this.read(name);
    if (newest.rev > nextRev) {
      if (newest.rev > expectedRev + this.generations) {
        fs.rmSync(target, { force: true });
      }
      return false;
    }
    this.#compact(entryDir, nextRev);
    return true;
  }

  /**
   * Atomic read-modify-write loop over `name`.
   * `mutator(currentValue, currentRev)` returns the next JSON value, or `undefined` to abort without writing.
   */
  async cas(name, mutator, { retries = 8 } = {}) {
    if (typeof mutator !== 'function') {
      throw new BusError('bad_config', 'FileCasStore.cas requires a mutator function');
    }
    if (!Number.isSafeInteger(retries) || retries < 1) {
      throw new BusError('bad_config', 'FileCasStore.cas retries must be a positive integer');
    }
    validateName(name);
    for (let attempt = 0; attempt < retries; attempt++) {
      const current = await this.read(name);
      const next = await mutator(current.value, current.rev);
      if (next === undefined) {
        return { rev: current.rev, value: current.value, changed: false };
      }
      if (await this.compareAndSwap(name, current.rev, next)) {
        return { rev: current.rev + 1, value: next, changed: true };
      }
    }
    throw new BusError('cas_conflict', `File CAS entry "${name}" changed concurrently; retry`);
  }

  /** Remove an entry and all of its stored revision files. */
  async remove(name) {
    const entryDir = this.#entryDir(name);
    fs.rmSync(entryDir, { recursive: true, force: true });
  }

  /** List stored entry names matching an optional prefix. */
  async list(prefix = '') {
    let entries;
    try {
      entries = fs.readdirSync(this.dir, { withFileTypes: true });
    } catch (err) {
      if (err.code === 'ENOENT') return [];
      throw err;
    }
    const fullPrefix = this.prefix + prefix;
    const out = [];
    for (const entry of entries) {
      if (!entry.isDirectory() || !entry.name.startsWith(fullPrefix)) continue;
      const logical = entry.name.slice(this.prefix.length);
      if (NAME_RE.test(logical)) out.push(logical);
    }
    return out.sort();
  }
}
