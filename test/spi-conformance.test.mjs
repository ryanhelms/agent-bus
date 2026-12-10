import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { EnvStore, FileStore } from '../lib/enroll-store.mjs';
import { FileExtensionStore } from '../lib/extensions/host.mjs';
import { HARNESS_ADAPTERS } from '../lib/identity-host.mjs';
import { createBus } from '../lib/index.mjs';
import { createMcpServer } from '../lib/mcp.mjs';
import { RecordSink } from '../lib/records.mjs';
import { FileState } from '../lib/state.mjs';
import {
  FakeAdapter,
  FakeExtension,
  FakeHub,
  MemoryExtensionStore,
  MemoryProtocolStore,
  credentialStoreConformance,
  extensionConformance,
  extensionStoreConformance,
  harnessAdapterConformance,
  mcpServerConformance,
  recordSinkConformance,
  stateStoreConformance,
} from '../lib/testing/index.mjs';
import { protocolStoreConformance } from './helpers/protocol-conformance.mjs';

const runner = { describe, it };

describe('lib/testing/index.mjs hygiene', () => {
  it('contains no top-level static import of node:test', () => {
    const src = fs.readFileSync(new URL('../lib/testing/index.mjs', import.meta.url), 'utf8');
    assert.equal(/^\s*import\b[^;\n]*['"]node:test['"]/m.test(src), false);
  });
});

stateStoreConformance('FileState', () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'bus-spi-state-')));
  return {
    store: new FileState(tmp),
    cleanup: async () => fs.rmSync(tmp, { recursive: true, force: true }),
  };
}, runner);

recordSinkConformance('RecordSink', () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'bus-spi-rec-')));
  return {
    sink: new RecordSink({ dir: tmp }),
    cleanup: async () => fs.rmSync(tmp, { recursive: true, force: true }),
  };
}, runner);

extensionStoreConformance('MemoryExtensionStore', () => new MemoryExtensionStore(), runner);

extensionStoreConformance('FileExtensionStore', () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'bus-spi-extstore-')));
  return {
    store: new FileExtensionStore(tmp),
    cleanup: async () => fs.rmSync(tmp, { recursive: true, force: true }),
  };
}, runner);

credentialStoreConformance('FileStore', () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'bus-spi-cred-')));
  return {
    store: new FileStore({ dir: path.join(tmp, 'creds'), home: tmp }),
    cleanup: async () => fs.rmSync(tmp, { recursive: true, force: true }),
  };
}, runner);

credentialStoreConformance('EnvStore (read-only)', () => ({
  store: new EnvStore({}),
  readOnly: true,
}), runner);

for (const adapter of Object.values(HARNESS_ADAPTERS)) {
  harnessAdapterConformance(`built-in ${adapter.id}`, adapter, runner);
}

mcpServerConformance('createMcpServer (cli executor)', () => createMcpServer({
  invoke: async () => ({ content: [{ type: 'text', text: '{}' }], isError: false }),
}), runner);

mcpServerConformance('createMcpServer (in-process executor)', async () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'bus-spi-mcp-')));
  const hub = new FakeHub();
  const bus = await createBus({
    config: {
      agent: 'agent-a',
      root: tmp,
      routes: ['fake'],
      adapters: { fake: { type: 'fake' } },
      registry: { agents: { 'agent-a': { may_send: '*' } }, roles: {} },
    },
    adapters: { fake: new FakeAdapter({ hub, agent: 'agent-a', name: 'fake' }) },
  });
  return {
    server: createMcpServer({ executor: 'in-process', bus }),
    cleanup: async () => {
      await bus.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    },
  };
}, runner);

extensionConformance(
  () => {
    const ext = new FakeExtension({ name: 'spi-fake-bridge', mode: 'bridge' });
    return {
      extension: ext,
      readDelivered: () => ext.events,
      injectInbound: (env) => ext.pushInbound(env),
    };
  },
  { ...runner, label: 'FakeExtension (bridge)' },
);

protocolStoreConformance('MemoryProtocolStore', () => {
  const backing = { records: new Map(), subscribers: new Set() };
  return {
    open: () => new MemoryProtocolStore({ backing }),
    cleanup: async () => {},
  };
}, runner);
