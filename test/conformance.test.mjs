import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { conformanceSuite, routerConformance, AGENTS } from './helpers/conformance.mjs';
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
