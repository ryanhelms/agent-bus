import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

let dir;
beforeEach(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agent-bus-sdk-')));
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('package.json exports and curated public SDK entrypoints', () => {
  it('resolves all self-referenced package exports without runtime dependencies', async () => {
    const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
    assert.equal(pkg.dependencies, undefined);
    assert.equal(pkg.devDependencies, undefined);
    assert.equal(pkg.main, './lib/index.mjs');
    assert.equal(pkg.types, './types/agent-bus.d.ts');
    assert.equal(pkg.bin['agent-bus'], './scripts/agent-bus');
    assert.deepEqual(Object.keys(pkg.exports).sort(), ['.', './adapters', './extensions', './protocol', './testing']);

    const sdk = await import('agent-bus');
    const adapters = await import('agent-bus/adapters');
    const extensions = await import('agent-bus/extensions');
    const protocol = await import('agent-bus/protocol');
    const testing = await import('agent-bus/testing');

    assert.equal(typeof sdk.createBus, 'function');
    assert.equal(typeof sdk.Router, 'function');
    assert.equal(typeof sdk.createEnvelope, 'function');
    assert.equal(typeof sdk.BusError, 'function');
    assert.equal(typeof sdk.BusEventBus, 'function');
    assert.equal(typeof sdk.InterceptorPipeline, 'function');
    assert.equal(typeof sdk.TypeRegistry, 'function');
    assert.equal(typeof sdk.createScrubber, 'function');
    assert.equal(typeof sdk.createMcpServer, 'function');
    assert.equal(typeof sdk.runDoctor, 'function');
    assert.equal(typeof sdk.watchInbox, 'function');
    assert.equal(typeof sdk.PriorityInboxStrategy, 'function');
    assert.equal(typeof sdk.ChronologicalInboxStrategy, 'function');

    assert.equal(typeof adapters.Adapter, 'function');
    assert.equal(typeof adapters.createAdapter, 'function');
    assert.ok(adapters.ADAPTER_TYPES.local && adapters.ADAPTER_TYPES.nats && adapters.ADAPTER_TYPES.slack);

    assert.equal(typeof extensions.BackboneExtension, 'function');
    assert.equal(typeof extensions.ExtensionHost, 'function');
    assert.equal(typeof extensions.SubprocessExtension, 'function');
    assert.equal(typeof extensions.WebhookExtension, 'function');

    assert.equal(typeof protocol.ProtocolStore, 'function');
    assert.equal(typeof protocol.ProtocolSource, 'function');
    assert.equal(typeof protocol.createProtocolStore, 'function');
    assert.equal(typeof protocol.createProtocolSource, 'function');
    assert.equal(typeof protocol.parseProtocolMarkdown, 'function');

    assert.equal(typeof testing.FakeAdapter, 'function');
    assert.equal(typeof testing.FakeHub, 'function');
    assert.equal(typeof testing.FakeExtension, 'function');
    assert.equal(typeof testing.MemoryExtensionStore, 'function');
    assert.equal(typeof testing.MemoryProtocolStore, 'function');
    assert.equal(typeof testing.stateStoreConformance, 'function');
    assert.equal(typeof testing.recordSinkConformance, 'function');
    assert.equal(typeof testing.extensionStoreConformance, 'function');
    assert.equal(typeof testing.credentialStoreConformance, 'function');
    assert.equal(typeof testing.harnessAdapterConformance, 'function');
    assert.equal(typeof testing.mcpServerConformance, 'function');
  });
});

describe('createBus() high-level SDK lifecycle', () => {
  it('supports send, receive, reply, ack, watch, doctor, EventBus, interceptors, and close over FakeHub', async () => {
    const { createBus } = await import('agent-bus');
    const { FakeAdapter, FakeHub } = await import('agent-bus/testing');

    const hub = new FakeHub();
    const sharedConfig = {
      root: path.join(dir, 'bus-a'),
      routes: ['fake'],
      adapters: { fake: { type: 'fake' } },
      registry: {
        agents: {
          'agent-a': { kind: 'agent', may_send: '*' },
          'agent-b': { kind: 'agent', may_send: '*' },
        },
        roles: { coordinator: 'agent-a' },
      },
      poll_ms: 25,
    };

    const busA = await createBus({
      config: { ...sharedConfig, agent: 'agent-a', root: path.join(dir, 'bus-a') },
      adapters: { fake: new FakeAdapter({ hub, agent: 'agent-a', name: 'fake' }) },
    });
    const busB = await createBus({
      config: { ...sharedConfig, agent: 'agent-b', root: path.join(dir, 'bus-b') },
      adapters: new Map([['fake', new FakeAdapter({ hub, agent: 'agent-b', name: 'fake' })]]),
    });

    try {
      const seenEvents = [];
      busA.events.on('message.*', (evt) => seenEvents.push(evt.type));

      const interceptorCalls = [];
      busA.useOutbound('before_deliver', async (ctx, next) => {
        interceptorCalls.push(ctx.phase);
        return next();
      });

      const sent = await busA.send({
        to: 'agent-b',
        marker: 'QUESTION',
        subject: 'PROJ-10 status check',
        body: 'Are all checks green?',
        needs: 'answer',
      });
      assert.equal(sent.delivered.length, 1);
      assert.equal(sent.envelope.from, 'agent-a');
      assert.equal(interceptorCalls.length, 1);
      assert.ok(seenEvents.includes('message.sent'));

      // Watch catches the unread message once and exits cleanly
      const watched = [];
      await busB.watch({
        once: true,
        deadline: Date.now() + 2000,
        reconcileMs: 25,
        onBatch: (msgs) => watched.push(...msgs),
      });
      assert.equal(watched.length, 1);
      assert.equal(watched[0].envelope.id, sent.envelope.id);

      // Receive + reply automatically marks original handled and preserves thread/subject
      const inbox = await busB.receive();
      assert.equal(inbox.messages.length, 1);
      const replied = await busB.reply(sent.envelope.id, 'Yes, all green!', { needs: 'ack' });
      assert.equal(replied.envelope.marker, 'ANSWER');
      assert.equal(replied.envelope.reply_to, sent.envelope.id);
      assert.equal(replied.envelope.thread, sent.envelope.thread);
      assert.deepEqual(replied.acked, [sent.envelope.id]);

      const afterReply = await busB.receive();
      assert.equal(afterReply.messages.length, 0);

      // Agent A receives the ANSWER (needs=ack) and acks it, sending an ACK back
      const inboxA = await busA.receive();
      assert.equal(inboxA.messages.length, 1);
      assert.equal(inboxA.messages[0].envelope.id, replied.envelope.id);
      const acked = await busA.ack(replied.envelope.id);
      assert.deepEqual(acked.acked, [replied.envelope.id]);
      assert.equal(acked.sent.length, 1);

      const inboxBAck = await busB.receive();
      assert.equal(inboxBAck.messages.length, 1);
      assert.equal(inboxBAck.messages[0].envelope.marker, 'ACK');
      assert.equal(inboxBAck.messages[0].envelope.reply_to, replied.envelope.id);

      const doc = await busA.doctor({ offline: true, cwd: dir, env: { HOME: dir, AGENT_BUS_CONFIG: path.join(dir, 'none.json'), AGENT_BUS_ROOT: path.join(dir, 'doc-root') } });
      assert.ok(Array.isArray(doc.checks));
    } finally {
      await busA.close();
      await busB.close();
    }
  });

  it('wraps reply() and ack() with identity.withAckClaims and starts/stops optional ExtensionHost', async () => {
    const { createBus } = await import('agent-bus');
    const { FakeAdapter, FakeExtension, FakeHub } = await import('agent-bus/testing');
    const { ensureIdentity } = await import('../lib/identity.mjs');

    const hub = new FakeHub();
    const claimCalls = [];
    const ext = new FakeExtension({ name: 'sdk-tap', mode: 'replicate' });
    const baseCfg = {
      routes: ['fake'],
      adapters: { fake: { type: 'fake' } },
      registry: { agents: {}, roles: {} },
    };

    const receiverRoot = path.join(dir, 'r');
    const realIdentity = await ensureIdentity({
      config: { root: receiverRoot, registry: { agents: {}, roles: {} }, identity: { collision_policy: 'name' } },
      cwd: dir,
      env: { HOME: dir },
      principal: 'agent-b',
    });
    const origWithAckClaims = realIdentity.withAckClaims.bind(realIdentity);
    realIdentity.withAckClaims = async (messages, fn) => {
      claimCalls.push(messages.map((m) => m.envelope.id));
      return origWithAckClaims(messages, fn);
    };

    const sender = await createBus({
      config: { ...baseCfg, agent: 'agent-a', root: path.join(dir, 's') },
      adapters: { fake: new FakeAdapter({ hub, agent: 'agent-a', name: 'fake' }) },
    });
    const receiver = await createBus({
      config: { ...baseCfg, agent: 'agent-b', root: receiverRoot },
      agent: 'agent-b',
      identity: realIdentity,
      adapters: { fake: new FakeAdapter({ hub, agent: 'agent-b', name: 'fake' }) },
      extensions: [ext],
      startExtensions: true,
    });

    try {
      assert.ok(receiver.extensionHost);
      assert.equal(ext.started, true);

      const m1 = await sender.send({ to: 'agent-b', marker: 'PROGRESS', subject: 'PROJ-11 a', body: 'one' });
      const m2 = await sender.send({ to: 'agent-b', marker: 'QUESTION', subject: 'PROJ-11 b', body: 'two' });

      await receiver.ack(m1.envelope.id, { noReply: true });
      await receiver.reply(m2.envelope.id, 'answered');
      assert.deepEqual(claimCalls, [[m1.envelope.id], [m2.envelope.id]]);

      await receiver.extensionHost.syncOnce();
      assert.ok(ext.events.length >= 2);
    } finally {
      await sender.close();
      await receiver.close();
      assert.equal(ext.started, false);
    }
  });

  it('auto-resolves session identity in open local multi-harness mode when agent is omitted', async () => {
    const { createBus } = await import('agent-bus');
    const bus = await createBus({
      cwd: dir,
      env: {
        HOME: dir,
        AGENT_BUS_CONFIG: path.join(dir, 'missing.json'),
        AGENT_BUS_ROOT: path.join(dir, 'open-root'),
        AGENT_BUS_NO_PROJECT_CONFIG: '1',
        CURSOR_SESSION_ID: 'cursor-sdk-1',
      },
    });
    try {
      assert.ok(bus.identity);
      assert.equal(bus.identity.host, 'cursor');
      assert.ok(bus.agent);
    } finally {
      await bus.close();
    }
  });
});
