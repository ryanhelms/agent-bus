import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { FakeAdapter, FakeHub } from '../lib/adapters/fake.mjs';
import { ADAPTER_REGISTRY, ADAPTER_TYPES, createAdapter } from '../lib/adapters/index.mjs';
import { LocalAdapter } from '../lib/adapters/local.mjs';
import { SlackAdapter } from '../lib/adapters/slack.mjs';
import { DEFAULTS } from '../lib/config.mjs';
import { createContext } from '../lib/context.mjs';
import {
  CREDENTIAL_STORE_REGISTRY,
  CREDENTIAL_STORE_TYPES,
  EnvStore,
  FileStore,
  KeychainStore,
  openStore,
} from '../lib/enroll-store.mjs';
import { BusError } from '../lib/errors.mjs';
import { BusEventBus } from '../lib/events.mjs';
import { validateIdentityConfig } from '../lib/identity-config.mjs';
import {
  IDENTITY_DIRECTORY_REGISTRY,
  IDENTITY_DIRECTORY_TYPES,
  identityDirectory,
  openIdentityDirectory,
} from '../lib/identity-directory.mjs';
import { KVRows } from '../lib/mailbox-kv.mjs';
import { KVRecordSink } from '../lib/mailbox-records.mjs';
import {
  KVState,
  MAILBOX_REGISTRY,
  MAILBOX_TYPES,
  RECORD_SINK_REGISTRY,
  RECORD_SINK_TYPES,
  createMailbox,
} from '../lib/mailbox.mjs';
import { builtinProtocol, validateBundle } from '../lib/protocol-bundle.mjs';
import { validateProtocolConfig } from '../lib/protocol-config.mjs';
import { initProtocolKeys, openProtocolRegistry } from '../lib/protocol-registry.mjs';
import {
  MarkdownProtocolSource,
  PROTOCOL_SOURCE_REGISTRY,
  PROTOCOL_SOURCE_TYPES,
  createProtocolSource,
} from '../lib/protocol-sources.mjs';
import {
  MemoryProtocolStore,
  PROTOCOL_STORE_REGISTRY,
  PROTOCOL_STORE_TYPES,
  createProtocolStore,
} from '../lib/protocol-storage.mjs';
import { RecordSink } from '../lib/records.mjs';
import { compact } from '../lib/retention.mjs';
import { Router } from '../lib/router.mjs';
import { forgetSecrets, scrubText } from '../lib/secrets.mjs';
import { checkRecordSink, checkStateStore } from '../lib/state-base.mjs';
import { FileState } from '../lib/state.mjs';
import { deepMerge } from '../lib/util.mjs';
import { protocolSourceConformance } from './helpers/protocol-conformance.mjs';

const tempDirs = [];
function makeTmp(prefix = 'agent-bus-spi-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  forgetSecrets();
  while (tempDirs.length) fs.rmSync(tempDirs.pop(), { recursive: true, force: true });
});

function memoryKv() {
  const store = new Map();
  let rev = 0;
  const conflict = () => Object.assign(new Error('wrong last sequence'), { api_error: { err_code: 10071 } });
  return {
    get: async (k) => store.get(k),
    create: async (k, v) => {
      if (store.has(k)) throw conflict();
      store.set(k, { value: v, revision: ++rev });
      return rev;
    },
    update: async (k, v, r) => {
      if (store.get(k)?.revision !== r) throw conflict();
      store.set(k, { value: v, revision: ++rev });
      return rev;
    },
    delete: async (k) => { store.delete(k); },
    purge: async (k) => { store.delete(k); },
    keys: async function* (filter) {
      const prefix = filter.slice(0, -1);
      for (const k of store.keys()) if (k.startsWith(prefix)) yield k;
    },
  };
}

// Run official ProtocolSource conformance suite on the new built-in MarkdownProtocolSource!
protocolSourceConformance('markdown', {
  source: PROTOCOL_SOURCE_TYPES.markdown(),
  sample: {
    input: {
      address: 'docs/protocol.md',
      version: 2,
      title: 'Team Markdown Rules',
      content: 'Keep handoffs clear.\n\n## Agent Bus rules\n\n```yaml\nrules:\n  BLOCKED:\n    required: [body]\n```\n',
    },
    expectedSource: {
      type: 'markdown',
      ref: 'docs/protocol.md',
      version: 2,
      title: 'Team Markdown Rules',
    },
  },
  bad: [
    { address: '', version: 1, title: 'T', content: 'x' },
    { address: 'docs/p.md', version: 0, title: 'T', content: 'x' },
    { address: 'docs/p.md', version: 1, title: '', content: 'x' },
    { address: 'docs/p.md', version: 1, title: 'T', content: '## Agent Bus rules\n\n```json\n{broken\n```\n' },
  ],
});

describe('Adapter registry, capability flags, and Slack secret registration', () => {
  it('supports ADAPTER_REGISTRY.extend() overlays without mutating built-ins and wires into createContext', async () => {
    assert.ok(Object.isFrozen(ADAPTER_TYPES));
    assert.deepEqual(ADAPTER_REGISTRY.types(), ['nats', 'local', 'slack']);
    assert.equal(ADAPTER_REGISTRY.has('constructor'), false);

    const hub = new FakeHub();
    const customRegistry = ADAPTER_REGISTRY.extend({
      memory: (name, _cfg, { agent }) => new FakeAdapter({ agent, hub, name }),
    });
    assert.equal(ADAPTER_REGISTRY.has('memory'), false);
    assert.equal(customRegistry.has('memory'), true);

    const custom = createAdapter('mem', { type: 'memory' }, { agent: 'agent-a' }, { registry: customRegistry });
    assert.ok(custom instanceof FakeAdapter);

    // Invalid adapter capabilities are rejected by registry validate hook
    const badRegistry = ADAPTER_REGISTRY.extend({
      broken: () => ({ name: 'broken', capabilities: () => ({ rooms: true }) }),
    });
    assert.throws(
      () => createAdapter('bad', { type: 'broken' }, { agent: 'agent-a' }, { registry: badRegistry }),
      { code: 'bad_adapter' },
    );

    // createContext honors custom adapterRegistry
    const root = makeTmp();
    const config = deepMerge(structuredClone(DEFAULTS), {
      agent: 'agent-a',
      root,
      routes: ['mem'],
      record: { queue_dir: path.join(root, 'records') },
      adapters: { mem: { type: 'memory' } },
    });
    const ctx = createContext({ config, adapterRegistry: customRegistry });
    assert.ok(ctx.adapters.get('mem') instanceof FakeAdapter);
    await ctx.close();
  });

  it('exposes network and local_compaction capability flags and registers Slack tokens globally', () => {
    const root = makeTmp();
    const local = new LocalAdapter({ agent: 'agent-a', root });
    assert.equal(local.capabilities().network, false);
    assert.equal(local.capabilities().local_compaction, true);

    const fake = new FakeAdapter({ agent: 'agent-a' });
    assert.equal(fake.capabilities().network, false);
    assert.equal(fake.capabilities().local_compaction, false);

    const botTok = ['xox', 'b-', '999999999999-testsecretvalue'].join('');
    const appTok = ['xapp', '-1-A0123456-testappsecret'].join('');
    const slack = new SlackAdapter({
      agent: 'agent-a',
      env: { SLACK_BOT_TOKEN: botTok, SLACK_APP_TOKEN: appTok },
    });
    assert.equal(slack.capabilities().network, true);
    assert.equal(slack.capabilities().local_compaction, false);

    // Tokens registered via registerSecret() are scrubbed globally by scrubText and BusEventBus
    assert.equal(scrubText(`leaked ${botTok} and ${appTok}`).includes(botTok), false);
    assert.equal(scrubText(`leaked ${botTok} and ${appTok}`).includes(appTok), false);
    const bus = new BusEventBus();
    const evt = bus.emit({ type: 'room.updated', source: 'router', data: { raw: `tok=${botTok}` } });
    assert.equal(evt.data.raw.includes(botTok), false);
  });
});

describe('StateStore, RecordSink, Mailbox, IdentityDirectory, and CredentialStore registries', () => {
  it('validates FileState/KVState and RecordSink/KVRecordSink SPIs including KVRecordSink.unresolvedIds()', async () => {
    const root = makeTmp();
    assert.deepEqual(MAILBOX_REGISTRY.types(), ['filesystem', 'nats']);
    assert.ok(Object.isFrozen(MAILBOX_TYPES));
    assert.deepEqual(RECORD_SINK_REGISTRY.types(), ['filesystem', 'nats']);
    assert.ok(Object.isFrozen(RECORD_SINK_TYPES));

    const fileState = new FileState(path.join(root, 'state'));
    assert.equal(checkStateStore(fileState), fileState);
    assert.equal(fileState.health().ok, true);

    const kv = memoryKv();
    const rows = new KVRows(async () => kv);
    const kvState = new KVState(rows, 'agent-a', fileState);
    assert.equal(checkStateStore(kvState), kvState);
    assert.equal((await kvState.health()).ok, true);

    const fileSink = new RecordSink({ dir: path.join(root, 'rec'), owner: 'agent-a' });
    assert.equal(checkRecordSink(fileSink), fileSink);
    assert.equal(fileSink.health().ok, true);

    const kvSink = new KVRecordSink(rows, { owner: 'agent-a' });
    assert.equal(checkRecordSink(kvSink), kvSink);
    assert.equal((await kvSink.health()).ok, true);

    // KVRecordSink.unresolvedIds() parity: includes pending, claimed, failed; excludes done
    const baseEnv = { from: 'agent-a', to: 'agent-b', marker: 'HANDOFF', subject: 'PROJ-7', body: 'hi', thread: 'PROJ-7', ts: '2026-12-10T00:00:00Z', needs: 'none', room: null, refs: [], reply_to: null, ttl: null, via: [] };
    await kvSink.write({ ...baseEnv, id: 'rec-pending' });
    await kvSink.write({ ...baseEnv, id: 'rec-claimed' });
    await kvSink.write({ ...baseEnv, id: 'rec-done' });
    await kvSink.write({ ...baseEnv, id: 'rec-failed' });

    const claimed = await kvSink.claim({ limit: 4 });
    const byId = Object.fromEntries(claimed.map((r) => [r.id, r]));
    await kvSink.done('rec-done', { ref: 'comment-1', lease: byId['rec-done'].lease });
    // Release rec-pending back to pending via 1 retry
    await kvSink.fail('rec-pending', 'retry-once', byId['rec-pending'].lease);
    // Exhaust MAX_ATTEMPTS (5) for rec-failed so it lands in failed bucket
    let failLease = byId['rec-failed'].lease;
    for (let i = 0; i < 4; i++) {
      await kvSink.fail('rec-failed', 'err', failLease);
      const [reclaimed] = await kvSink.claim({ limit: 10 }).then((list) => list.filter((r) => r.id === 'rec-failed'));
      failLease = reclaimed.lease;
    }
    const finalFailed = await kvSink.fail('rec-failed', 'final', failLease);
    assert.equal(finalFailed.status, 'failed');

    const unresolved = await kvSink.unresolvedIds();
    assert.equal(unresolved.has('rec-pending'), true);
    assert.equal(unresolved.has('rec-claimed'), true);
    assert.equal(unresolved.has('rec-failed'), true);
    assert.equal(unresolved.has('rec-done'), false);

    // Scoped overlay on RECORD_SINK_REGISTRY via createMailbox
    let customSinkBuilt = false;
    const customSinkReg = RECORD_SINK_REGISTRY.extend({
      custom: (opts) => {
        customSinkBuilt = true;
        return new RecordSink(opts);
      },
    });
    const mb = createMailbox({
      config: deepMerge(structuredClone(DEFAULTS), {
        root,
        record: { queue_dir: path.join(root, 'rec2'), type: 'custom' },
      }),
      agent: 'agent-a',
      recordSinkRegistry: customSinkReg,
    });
    assert.equal(customSinkBuilt, true);
    assert.equal(checkRecordSink(mb.sink), mb.sink);
  });

  it('supports IDENTITY_DIRECTORY_REGISTRY overlays and CREDENTIAL_STORE_REGISTRY + health()', async () => {
    const root = makeTmp();
    assert.deepEqual(IDENTITY_DIRECTORY_REGISTRY.types(), ['filesystem', 'nats']);
    assert.ok(Object.isFrozen(IDENTITY_DIRECTORY_TYPES));
    validateIdentityConfig({ identity: { collision_policy: 'name' } });
    assert.throws(() => validateIdentityConfig({ identity: { collision_policy: 'bogus' } }), { code: 'bad_config' });

    // Programmatic memory identity directory overlay
    const mem = new Map();
    const dirRegistry = IDENTITY_DIRECTORY_REGISTRY.extend({
      memory: () => ({
        async read(key) { return mem.get(key) ?? { rev: 0, value: null }; },
        async cas(key, rev, value) {
          const cur = mem.get(key) ?? { rev: 0, value: null };
          if (cur.rev !== rev) return false;
          mem.set(key, { rev: rev + 1, value });
          return true;
        },
        async list(prefix) {
          const out = {};
          for (const [k, v] of mem) if (k.startsWith(prefix)) out[k] = v.value;
          return out;
        },
        async remove(key) { mem.delete(key); },
      }),
    });
    const cfg = { root, identity: { directory: { type: 'memory' } } };
    const d1 = identityDirectory(cfg, {}, { registry: dirRegistry });
    await d1.change('sessions.k1', () => ({ ok: true }));
    assert.deepEqual(await d1.read('sessions.k1'), { ok: true });
    const d2 = await openIdentityDirectory(cfg, {}, { registry: dirRegistry });
    assert.deepEqual(await d2.list('sessions.'), { 'sessions.k1': { ok: true } });
    await d2.close();

    // Credential store registry & health()
    assert.deepEqual(CREDENTIAL_STORE_REGISTRY.types(), ['auto', 'file', 'keychain']);
    assert.ok(Object.isFrozen(CREDENTIAL_STORE_TYPES));
    const credDir = path.join(root, 'creds');
    const fileStore = new FileStore({ dir: credDir });
    assert.equal(fileStore.health().ok, true);
    fileStore.set('slack/TEST', 'val');
    assert.equal(fileStore.health().ok, true);

    const okKeychain = new KeychainStore({ run: () => ({ status: 0, stdout: '' }), account: 'tester' });
    assert.equal(okKeychain.health().ok, true);
    const badKeychain = new KeychainStore({ run: () => ({ status: null, stdout: '', error: new Error('ENOENT') }), account: 'tester' });
    assert.equal(badKeychain.health().ok, false);

    assert.equal(new EnvStore().health().ok, true);

    const customCredReg = CREDENTIAL_STORE_REGISTRY.extend({
      mem: () => new EnvStore({ K: 'V' }, { 'a/K': 'K' }),
    });
    const customCred = openStore({ env: { AGENT_BUS_CREDENTIAL_STORE: 'mem' }, registry: customCredReg });
    assert.equal(customCred.get('a/K'), 'V');
  });
});

describe('Protocol SPIs: Markdown source, generic source provenance, MemoryProtocolStore injection, and ProtocolBarrier', () => {
  it('validates both legacy Confluence and generic bundle.source and supports memory store config', async () => {
    const legacy = validateBundle({
      ...builtinProtocol,
      source: { page_id: '12345', page_version: 2, title: 'Legacy Wiki' },
    });
    assert.deepEqual(legacy.source, { page_id: '12345', page_version: 2, title: 'Legacy Wiki' });

    const generic = validateBundle({
      ...builtinProtocol,
      source: { type: 'git', ref: 'protocols/team.md', version: 'abc1234', title: 'Git Protocol' },
    });
    assert.deepEqual(generic.source, { type: 'git', ref: 'protocols/team.md', version: 'abc1234', title: 'Git Protocol' });

    assert.ok(createProtocolSource('markdown') instanceof MarkdownProtocolSource);
    assert.deepEqual(PROTOCOL_SOURCE_REGISTRY.types(), ['confluence', 'markdown']);
    assert.equal(Object.hasOwn(PROTOCOL_SOURCE_TYPES, 'markdown'), true);

    assert.deepEqual(PROTOCOL_STORE_REGISTRY.types(), ['filesystem', 'nats', 'memory']);
    assert.equal(Object.hasOwn(PROTOCOL_STORE_TYPES, 'memory'), true);
    assert.ok(createProtocolStore({ type: 'memory' }) instanceof MemoryProtocolStore);
    assert.doesNotThrow(() => validateProtocolConfig({ protocol: { registry: { type: 'memory', id: 'test-mem' } } }));
  });

  it('opens protocol registry with injected MemoryProtocolStore and invokes adapter.installProtocolBarrier', async () => {
    const root = makeTmp('bus-proto-spi-');
    const config = deepMerge(structuredClone(DEFAULTS), {
      agent: 'pub',
      root,
      protocol: { publishers: ['pub'] },
    });
    initProtocolKeys({ config });

    const barrierCalls = [];
    const customBarrierAdapter = {
      name: 'custom-fence',
      capabilities: () => ({ protocol_fence: true }),
      async installProtocolBarrier(stage) {
        barrierCalls.push(stage);
      },
    };

    const store = new MemoryProtocolStore();
    const reg = await openProtocolRegistry({
      config,
      builtin: builtinProtocol,
      validateBundle,
      store,
      barriers: [customBarrierAdapter],
    });
    const h0 = await reg.current();
    assert.equal(h0.sequence, 0);

    const b1 = validateBundle({
      ...builtinProtocol,
      id: 'mem-proto',
      title: 'Memory Protocol',
      instructions: 'All checks must pass.',
      source: { type: 'markdown', ref: 'PROTOCOL.md', version: 1, title: 'Memory Protocol' },
    });
    const rev1 = await reg.publish(b1, { actor: 'pub', expectedRevision: h0.revision });
    assert.equal(rev1.sequence, 1);
    assert.equal(rev1.source, 'memory');
    assert.equal(barrierCalls.length, 1);
    assert.equal(barrierCalls[0].next.revision, rev1.revision);
    assert.equal(fs.existsSync(path.join(root, 'protocol-registry')), false, 'must not create filesystem protocol-registry when MemoryProtocolStore is injected');
    await reg.close();
  });
});

describe('Capability-based retention compaction', () => {
  it('delegates compaction to any adapter with local_compaction capability and skips state compaction if any adapter is non-local', async () => {
    const root = makeTmp('bus-compact-spi-');
    const config = deepMerge(structuredClone(DEFAULTS), {
      agent: 'reader',
      root,
      routes: ['custom-local'],
      record: { queue_dir: path.join(root, 'records') },
    });
    const now = new Date('2026-12-10T10:00:00Z');
    const state = new FileState(path.join(root, 'state'));
    const sink = new RecordSink({ dir: path.join(root, 'records'), owner: 'reader', now: () => now });

    // Create an expired handled marker to verify state.compactState runs
    state.markHandled('reader', 'old-msg-1', 'ack');
    const handledFile = path.join(root, 'state', 'handled', 'reader', 'old-msg-1');
    const oldDate = new Date('2026-01-01T00:00:00Z');
    fs.utimesSync(handledFile, oldDate, oldDate);

    // Custom non-LocalAdapter object advertising local_compaction: true
    let mailboxCompactCalls = 0;
    const customLocal = {
      name: 'custom-local',
      capabilities: () => ({
        rooms: false, private_rooms: false, invite: false, archive: false, threads: false, edit: false, push: false,
        max_size: 4096, rate_limit: null, retention: null, formatting: 'plain', shared_identity: false,
        agent_id_addresses: true, network: false, local_compaction: true,
      }),
      async compactMailbox({ apply }) {
        mailboxCompactCalls++;
        return { files: 2, bytes: 256, by_kind: { inbox: 2 }, retained: new Set(), applied: apply };
      },
    };

    // With a non-local sibling adapter, mailbox compaction runs for customLocal, but state compaction is skipped
    const remoteSibling = new FakeAdapter({ agent: 'reader', name: 'remote' });
    const mixedRouter = new Router({
      config,
      adapters: new Map([['custom-local', customLocal], ['remote', remoteSibling]]),
      self: 'reader',
      state,
      sink,
      now: () => now,
    });
    const mixedReport = await compact({ router: mixedRouter, sink, adapters: mixedRouter.adapters }, { days: 30, replayDays: 30, apply: true });
    assert.equal(mailboxCompactCalls, 1);
    assert.equal(mixedReport.by_kind.inbox, 2);
    assert.equal(mixedReport.by_kind.handled, undefined, 'state compaction must be skipped when a non-local adapter exists');
    assert.equal(fs.existsSync(handledFile), true);

    // With only local_compaction adapters, both adapter.compactMailbox and state.compactState run
    const localOnlyRouter = new Router({
      config,
      adapters: new Map([['custom-local', customLocal]]),
      self: 'reader',
      state,
      sink,
      now: () => now,
    });
    const fullReport = await compact({ router: localOnlyRouter, sink, adapters: localOnlyRouter.adapters }, { days: 30, replayDays: 30, apply: true });
    assert.equal(mailboxCompactCalls, 2);
    assert.equal(fullReport.by_kind.inbox, 2);
    assert.equal(fullReport.by_kind.handled, 1);
    assert.equal(fs.existsSync(handledFile), false);
  });
});
