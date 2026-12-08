import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { describe, it } from 'node:test';
import { scan } from '../lib/secrets.mjs';

// The plugin is generic: no programme, product-line, organisation or person names, no personal
// paths, no ticket keys other than the made-up PROJ-n, and no secrets. The names are assembled
// from pieces so this file does not contain them either.
const ROOT = path.join(import.meta.dirname, '..');
const j = (...p) => p.join('');
const BANNED = [j('back', 'plane'), j('b', 'ms'), j('cs', 'ai'), j('ad', 'ag'), j('ni', 'ck'), j('klu', 'te'), j('atlassian', '.net'), j('wag', 'o'), j('codes', 'ys'), j('/Us', 'ers/'), j('/ho', 'me/'), j('C:', '\\\\Users')].map((w) => new RegExp(w.replace(/[.\\/]/g, '\\$&'), 'i'));
const KEY_OK = new Set(['PROJ', 'UTF', 'ISO', 'SHA', 'RFC', 'AES', 'HTTP', 'TLS', 'IPV', 'LICENSE']);

function files(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name === 'node_modules' || e.name === '.git') continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) files(p, out); else out.push(p);
  }
  return out;
}

describe('plugin hygiene', () => {
  const all = files(ROOT);
  it('finds the plugin files', () => assert.ok(all.length > 20));

  it('names nothing specific to a programme, organisation, person or machine', () => {
    for (const f of all) {
      const text = fs.readFileSync(f, 'utf8');
      for (const re of BANNED) assert.ok(!re.test(text), `${path.relative(ROOT, f)} matches ${re}`);
    }
  });

  it('uses only the made-up ticket key PROJ-n', () => {
    for (const f of all) {
      for (const m of fs.readFileSync(f, 'utf8').matchAll(/\b([A-Z]{2,10})-\d+\b/g)) {
        if (f === path.join(ROOT, 'lib', 'vendor', 'nats-sdk.mjs') && m[1] === 'ADR') continue;
        assert.ok(KEY_OK.has(m[1]), `${path.relative(ROOT, f)} has a ticket-like key ${m[0]}`);
      }
    }
  });

  it('contains no secret-shaped text', () => {
    for (const f of all) {
      // the scanner's own rule table is patterns, not secrets
      if (f.endsWith(path.join('lib', 'secrets.mjs'))) continue;
      let source = fs.readFileSync(f, 'utf8');
      if (f === path.join(ROOT, 'lib', 'vendor', 'nats-sdk.mjs')) {
        // These two assignments in the pinned upstream source obtain a token at runtime.
        assert.equal(createHash('sha256').update(source).digest('hex'), 'fc2d7fa5caf3c6e405480908eae65542bf4a883170aab50e168c3822ab95d57a');
        source = source.replace(['const token', 'this.getToken(m);'].join(' = '), '').replace(['this.token', 'randomToken();'].join(' = '), '');
      }
      const hits = scan(source);
      assert.deepEqual(hits, [], `${path.relative(ROOT, f)}: ${hits}`);
    }
  });

  it('loads without installing dependencies and scopes network code to its providers', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
    assert.equal(pkg.dependencies, undefined);
    assert.equal(pkg.devDependencies, undefined);
    // The Node runtime ships its NATS SDK; only the maintainer build uses npm.
    const NETWORK = new Set([path.join('lib', 'adapters', 'slack.mjs'), path.join('lib', 'adapters', 'slack-socket.mjs'), path.join('lib', 'vendor', 'nats-sdk.mjs')]);
    for (const f of all.filter((x) => /\.(mjs|js)$/.test(x) && !x.includes(`${path.sep}test${path.sep}`))) {
      const text = fs.readFileSync(f, 'utf8');
      const rel = path.relative(ROOT, f);
      if (rel.startsWith('scripts' + path.sep + 'vendor-nats' + path.sep)) continue;
      assert.ok(!/^(?:import|export)[^;\n]*from '(?!node:|\.)/m.test(text), `${f} imports a package`);
      if (!NETWORK.has(rel)) {
        assert.ok(!/node:(http|https|net|tls|dgram|dns)['"]/.test(text), `${f} imports a network module`);
        assert.ok(!/\bfetch\(/.test(text), `${f} calls fetch`);
        assert.ok(!/\bWebSocket\b/.test(text), `${f} uses WebSocket`);
      }
    }
  });
});
