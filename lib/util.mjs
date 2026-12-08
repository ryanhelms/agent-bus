import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function expandHome(p) {
  if (p === '~') return os.homedir();
  if (typeof p === 'string' && p.startsWith('~/')) return path.join(os.homedir(), p.slice(2));
  return p;
}

export function ensureDir(dir, mode = 0o700) {
  fs.mkdirSync(dir, { recursive: true, mode });
  return dir;
}

export function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    if (err.code === 'ENOENT' && fallback !== undefined) return fallback;
    throw err;
  }
}

const rand = () => crypto.randomBytes(6).toString('hex');

/** Write a whole file so a reader sees the old content or the new, never half. */
export function writeFileAtomic(file, data, mode = 0o600) {
  ensureDir(path.dirname(file));
  const tmp = `${file}.${process.pid}.${rand()}.tmp`;
  fs.writeFileSync(tmp, data, { mode });
  fs.renameSync(tmp, file);
}

export const writeJsonAtomic = (file, obj) => writeFileAtomic(file, JSON.stringify(obj, null, 2) + '\n');

/** Create a file only if it does not exist. Returns true when this call created it. */
export function createExclusive(file, data = '', mode = 0o600) {
  ensureDir(path.dirname(file));
  try {
    fs.writeFileSync(file, data, { flag: 'wx', mode });
    return true;
  } catch (err) {
    if (err.code === 'EEXIST') return false;
    throw err;
  }
}

const SEQ_RE = /^(\d{12})\.json$/;

export function listSeq(dir) {
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch (err) {
    if (err.code === 'ENOENT') return [];
    throw err;
  }
  return names
    .map((name) => ({ name, m: SEQ_RE.exec(name) }))
    .filter((x) => x.m)
    .map((x) => ({ name: x.name, seq: Number(x.m[1]) }))
    .sort((a, b) => a.seq - b.seq);
}

export const seqString = (n) => String(n).padStart(12, '0');

/**
 * Publish `data` as the next numbered file in `dir` (000000000001.json, ...).
 * The file is written whole to a scratch name, then hard-linked to its final name.
 * link() fails with EEXIST when another process took that number, so two writers can
 * never share a number, and a number is visible only once its file is complete. A reader
 * that has seen number N has therefore seen every number below N.
 */
export function publishNext(dir, data) {
  ensureDir(dir);
  const tmpDir = ensureDir(path.join(dir, '.tmp'));
  const tmp = path.join(tmpDir, `${process.pid}-${rand()}`);
  fs.writeFileSync(tmp, data, { mode: 0o600 });
  try {
    let seq = (listSeq(dir).at(-1)?.seq ?? 0) + 1;
    for (;;) {
      const name = `${seqString(seq)}.json`;
      try {
        fs.linkSync(tmp, path.join(dir, name));
        return { name, seq, cursor: seqString(seq) };
      } catch (err) {
        if (err.code !== 'EEXIST') throw err;
        seq = Math.max(seq + 1, (listSeq(dir).at(-1)?.seq ?? 0) + 1);
      }
    }
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

export const byteLength = (s) => Buffer.byteLength(s, 'utf8');

/** Match `*` wildcards only. */
export function globMatch(pattern, text) {
  if (pattern === '*') return true;
  const re = new RegExp('^' + pattern.split('*').map((p) => p.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*') + '$');
  return re.test(text);
}

export const asArray = (v) => (v === undefined || v === null ? [] : Array.isArray(v) ? v : [v]);

/** Keys that can reach Object.prototype or a constructor. JSON.parse makes `__proto__` an ordinary own key, so it must be removed by hand. */
export const UNSAFE_KEYS = Object.freeze(['__proto__', 'constructor', 'prototype']);

/** A copy of parsed JSON without any unsafe key, at any depth (arrays included). */
export function dropUnsafeKeys(v) {
  if (Array.isArray(v)) return v.map(dropUnsafeKeys);
  if (v === null || typeof v !== 'object') return v;
  const out = {};
  for (const [k, x] of Object.entries(v)) if (!UNSAFE_KEYS.includes(k)) out[k] = dropUnsafeKeys(x);
  return out;
}

export function deepMerge(base, over) {
  if (over === undefined) return base;
  if (!isPlainObject(base) || !isPlainObject(over)) return over;
  const out = { ...base };
  for (const [k, v] of Object.entries(over)) {
    if (UNSAFE_KEYS.includes(k)) continue;
    out[k] = Object.hasOwn(base, k) ? deepMerge(base[k], v) : v;
  }
  return out;
}

export const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
