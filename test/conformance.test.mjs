import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { conformanceSuite, routerConformance, AGENTS } from './helpers/conformance.mjs';
import { checkCapabilities } from '../lib/adapters/base.mjs';
import { ADAPTER_TYPES, createAdapter } from '../lib/adapters/index.mjs';
import { FakeAdapter, FakeHub } from '../lib/adapters/fake.mjs';
import { LocalAdapter } from '../lib/adapters/local.mjs';
import { VaultAdapter } from './helpers/enroll-adapters.mjs';

const makers = {
  fake: async () => {
    const hub = new FakeHub();
    const make = (agent) => new FakeAdapter({ agent, hub, maxSize: 2048 });
    return { adapters: { a: make(AGENTS.a), b: make(AGENTS.b), c: make(AGENTS.c) }, reopen: (ad) => ad.reopen(), cleanup: async () => {} };
  },
  // a test-only provider with a per-agent minted credential: the enrollment checks run against it too
  vault: async () => {
    const hub = new FakeHub();
    const make = (agent) => new VaultAdapter({ agent, hub, maxSize: 2048 });
    return { adapters: { a: make(AGENTS.a), b: make(AGENTS.b), c: make(AGENTS.c) }, reopen: (ad) => ad.reopen(), cleanup: async () => {} };
  },
  local: async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-bus-local-'));
    const make = (agent) => new LocalAdapter({ agent, root, maxSize: 2048, pollMs: 20 });
    return { adapters: { a: make(AGENTS.a), b: make(AGENTS.b), c: make(AGENTS.c) }, reopen: (ad) => ad.reopen(), cleanup: async () => fs.rmSync(root, { recursive: true, force: true }) };
  },
};

for (const [label, factory] of Object.entries(makers)) {
  conformanceSuite(label, factory);
  routerConformance(label, factory);
}

describe('adapter registry hardening', () => {
  it('freezes ADAPTER_TYPES, rejects prototype property lookups, and validates capabilities', () => {
    assert.equal(Object.isFrozen(ADAPTER_TYPES), true);
    for (const badType of ['constructor', 'toString', 'valueOf', '__proto__', 'unknown-adapter']) {
      assert.throws(
        () => createAdapter('bad', { type: badType }, { agent: 'agent-a', root: os.tmpdir(), admins: [] }),
        (err) => err.code === 'bad_config',
        `expected bad_config for type=${badType}`,
      );
    }
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-bus-ad-reg-'));
    try {
      const local = createAdapter('local', { type: 'local' }, { agent: 'agent-a', root: tmp, admins: [] });
      assert.equal(local.name, 'local');
      assert.equal(checkCapabilities(local.capabilities()).rooms, true);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
    assert.throws(() => checkCapabilities(null), (err) => err.code === 'bad_adapter');
    assert.throws(() => checkCapabilities({ rooms: true }), (err) => err.code === 'bad_adapter');
  });
});
