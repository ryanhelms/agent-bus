import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const UI_ROOT = path.resolve(import.meta.dirname, '..');
const j = (...p: string[]) => p.join('');

const BANNED: readonly RegExp[] = [
  j('back', 'plane'),
  j('b', 'ms'),
  j('cs', 'ai'),
  j('ad', 'ag'),
  j('ni', 'ck'),
  j('klu', 'te'),
  j('atlassian', '.net'),
  j('wag', 'o'),
  j('codes', 'ys'),
  j('/Us', 'ers/'),
  j('/ho', 'me/'),
  j('C:', '\\\\Users'),
  j('shared-az', 'ure-nats'),
  j('/authority-', 'data'),
  j('toc-', 'ui'),
  j('stad', 'ium-comms'),
].map((w) => new RegExp(w.replace(/[.\\/]/g, '\\$&'), 'i'));

const KEY_OK = new Set(['PROJ', 'UTF', 'ISO', 'SHA', 'RFC', 'AES', 'HTTP', 'TLS', 'IPV', 'LICENSE', 'WCAG', 'SSE', 'AG']);

const SECRET_RE: readonly RegExp[] = [
  /ab_[0-9a-fA-F]{32,}/,
  /(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9_]{20,}/,
  /xox[baprs]-[A-Za-z0-9-]{10,}/,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
];

function walkFiles(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name === '.hallmark' || entry.name === 'fonts') {
      continue;
    }
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkFiles(full, out);
    } else if (/\.(ts|tsx|css|html|svg|json|mjs)$/.test(entry.name) || entry.name === 'Dockerfile') {
      if (entry.name === 'package-lock.json') continue;
      out.push(full);
    }
  }
  return out;
}

describe('ui hygiene & architectural boundaries', () => {
  const all = walkFiles(UI_ROOT);

  it('finds ui source files', () => {
    expect(all.length).toBeGreaterThan(20);
  });

  it('contains no banned host/org/personal/stadium strings', () => {
    for (const file of all) {
      if (file.endsWith(path.join('test', 'hygiene.test.ts'))) continue;
      const text = fs.readFileSync(file, 'utf8');
      for (const re of BANNED) {
        expect(re.test(text), `${path.relative(UI_ROOT, file)} matched ${re}`).toBe(false);
      }
    }
  });

  it('contains no ticket keys outside allowlist', () => {
    for (const file of all) {
      if (file.endsWith(path.join('test', 'hygiene.test.ts'))) continue;
      const text = fs.readFileSync(file, 'utf8');
      for (const match of text.matchAll(/\b([A-Z]{2,10})-\d+\b/g)) {
        const prefix = match[1] ?? '';
        expect(KEY_OK.has(prefix), `${path.relative(UI_ROOT, file)} has ticket key ${match[0]}`).toBe(true);
      }
    }
  });

  it('contains no secret-shaped literals', () => {
    for (const file of all) {
      if (file.endsWith(path.join('server', 'scrub.ts')) || file.endsWith(path.join('test', 'hygiene.test.ts'))) {
        continue;
      }
      const text = fs.readFileSync(file, 'utf8');
      for (const re of SECRET_RE) {
        expect(re.test(text), `${path.relative(UI_ROOT, file)} matched secret pattern ${re}`).toBe(false);
      }
    }
  });

  it('restricts network imports strictly to server/http.ts and src/api/client.ts', () => {
    const allowedServerNet = new Set([path.join('server', 'http.ts')]);
    const allowedClientNet = new Set([path.join('src', 'api', 'client.ts')]);

    for (const file of all) {
      const rel = path.relative(UI_ROOT, file);
      if (rel.startsWith(`test${path.sep}`) || rel === 'Dockerfile') continue;
      if (!/\.(ts|tsx)$/.test(rel)) continue;
      const text = fs.readFileSync(file, 'utf8');
      if (!allowedServerNet.has(rel)) {
        expect(/node:(http|https|net|tls|dgram|dns)['"]/.test(text), `${rel} imports node network module`).toBe(false);
      }
      if (!allowedClientNet.has(rel)) {
        expect(/\bfetch\(/.test(text), `${rel} calls fetch()`).toBe(false);
        expect(/\bEventSource\b/.test(text), `${rel} uses EventSource`).toBe(false);
        expect(/\bWebSocket\b/.test(text), `${rel} uses WebSocket`).toBe(false);
      }
    }
  });

  it('keeps presentational atomic layers free of state/ and api/ imports', () => {
    const presentationalDirs = ['atoms', 'molecules', 'organisms', 'templates'].map((d) =>
      path.join('src', d) + path.sep,
    );
    for (const file of all) {
      const rel = path.relative(UI_ROOT, file);
      if (!presentationalDirs.some((prefix) => rel.startsWith(prefix))) continue;
      const text = fs.readFileSync(file, 'utf8');
      expect(/from\s+['"][^'"]*\/(state|api)\//.test(text), `${rel} imports state/ or api/`).toBe(false);
    }
  });

  it('contains no em-dash placeholders in UI source', () => {
    for (const file of all) {
      const rel = path.relative(UI_ROOT, file);
      if (!rel.startsWith(`src${path.sep}`)) continue;
      const text = fs.readFileSync(file, 'utf8');
      expect(text.includes('\u2014'), `${rel} contains em-dash placeholder`).toBe(false);
    }
  });
});
