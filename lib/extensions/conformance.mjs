import assert from 'node:assert/strict';
import * as nodeTest from 'node:test';
import { createEnvelope } from '../envelope.mjs';
import { registerSecret, unregisterSecret } from '../secrets.mjs';
import { BackboneExtension, checkExtension, checkExtensionCapabilities } from './base.mjs';
import { FakeExtension } from './fake.mjs';
import { ExtensionHost, MemoryExtensionStore } from './host.mjs';

function makeMemorySource(name = 'nats') {
  const events = [];
  const published = [];
  return {
    name,
    events,
    published,
    push(event) {
      const seq = event.seq ?? events.length + 1;
      const item = { seq, cursor: String(seq).padStart(16, '0'), ts: new Date().toISOString(), source: name, ...event };
      events.push(item);
      return item;
    },
    async readAfter(seq = 0, limit = 64) {
      return events.filter((e) => e.seq > seq).slice(0, limit);
    },
    async publish(envelope, meta) {
      published.push({ envelope, meta });
      const seq = events.length + 1;
      events.push({
        seq,
        cursor: String(seq).padStart(16, '0'),
        kind: 'post',
        ts: envelope.ts,
        envelope,
        targets: [envelope.to],
        source: name,
      });
      return { adapter: name, id: envelope.id, duplicate: false, delivered: [envelope.to] };
    },
    async health() {
      return { ok: true };
    },
    async close() {},
  };
}

let seqCounter = 0;
function mkEnvelope(over = {}) {
  seqCounter += 1;
  return createEnvelope({
    from: 'agent-a',
    to: 'agent-b',
    marker: 'PROGRESS',
    subject: `PROJ-1 item ${seqCounter}`,
    body: `conformance payload ${seqCounter}`,
    ...over,
  });
}

async function openHarness(createExtension) {
  const raw = await createExtension();
  if (raw instanceof BackboneExtension) {
    return { extension: raw, readDelivered: null, injectInbound: null, cleanup: async () => {} };
  }
  return {
    extension: raw.extension,
    readDelivered: raw.readDelivered ?? null,
    injectInbound: raw.injectInbound ?? null,
    cleanup: raw.cleanup ?? (async () => {}),
  };
}

/**
 * Reusable BackboneExtension conformance suite (matching adapterConformance / protocolStoreConformance).
 * Proves lifecycle, capabilities, idempotency, loop prevention, fault isolation, pause/resume, and secret scrubbing.
 */
export function extensionConformance(createExtension, opts = {}) {
  const describe = opts.describe ?? nodeTest.describe;
  const it = opts.it ?? nodeTest.it;
  const label = opts.label ?? 'extension';

  const run = (name, fn) => it(name, async () => {
    const h = await openHarness(createExtension);
    try {
      await fn(h);
    } finally {
      await h.extension.stop().catch(() => {});
      await h.cleanup?.();
    }
  });

  describe(`extension conformance: ${label}`, () => {
    run('implements BackboneExtension contract and valid capabilities()', async ({ extension }) => {
      checkExtension(extension);
      const caps = checkExtensionCapabilities(extension.capabilities(), extension.name);
      assert.equal(typeof extension.name, 'string');
      assert.equal(typeof caps.replicate, 'boolean');
    });

    run('supports start(), health(), and idempotent stop() lifecycle', async ({ extension }) => {
      await extension.start({});
      assert.equal(extension.started, true);
      const h = await extension.health();
      assert.equal(h.ok, true);
      await extension.stop();
      assert.equal(extension.started, false);
      await extension.stop();
    });

    run('delivers canonical events idempotently without duplicating repeated sequences or ids', async ({ extension, readDelivered }) => {
      const source = makeMemorySource();
      const host = new ExtensionHost({ extensions: [extension], eventSource: source, store: new MemoryExtensionStore(), pollMs: 0 });
      await host.start();
      try {
        const env = mkEnvelope({ body: 'idempotent delivery' });
        const evt = source.push({ kind: 'post', envelope: env, targets: ['agent-b'] });
        await host.syncOnce();
        // Direct duplicate delivery attempt on the extension itself must remain idempotent.
        await extension.onEvent({ ...evt, envelope: extension.mode === 'tap' ? env : extension.stampEnvelope(env) }, {});
        await host.syncOnce();
        const st = await host.status();
        assert.equal(st.extensions[extension.name].checkpoint.seq, 1);
        assert.equal(st.extensions[extension.name].stats.delivered, 1);
        if (readDelivered) {
          const delivered = await readDelivered();
          assert.equal(delivered.filter((d) => (d.envelope?.id ?? d.id) === env.id).length, 1);
        }
      } finally {
        await host.close();
      }
    });

    run('enforces via loop prevention on outbound and bridged inbound paths', async ({ extension, readDelivered, injectInbound }) => {
      const env = mkEnvelope({ body: 'loop guard' });
      assert.equal(extension.shouldSkipLoop(env), false);
      const stamped = extension.stampEnvelope(env);
      assert.equal(extension.shouldSkipLoop(stamped), true);

      const source = makeMemorySource();
      const host = new ExtensionHost({ extensions: [extension], eventSource: source, store: new MemoryExtensionStore(), pollMs: 0 });
      await host.start();
      try {
        // Outbound event already stamped with extension name must be dropped by loop prevention.
        source.push({ kind: 'post', envelope: stamped, targets: ['agent-b'] });
        await host.syncOnce();
        const st = await host.status();
        assert.equal(st.extensions[extension.name].stats.skipped_loop, 1);
        assert.equal(st.extensions[extension.name].stats.delivered, 0);
        assert.equal(st.extensions[extension.name].checkpoint.seq, 1);
        if (readDelivered) {
          assert.equal((await readDelivered()).filter((d) => (d.envelope?.id ?? d.id) === stamped.id).length, 0);
        }

        // If bridge mode with injectInbound is provided, prove inbound loop rejection + zero echo.
        if (extension.mode === 'bridge' && extension.capabilities().ingest && injectInbound) {
          const loopedInbound = mkEnvelope({ via: [source.name], body: 'already from backbone' });
          await injectInbound(loopedInbound);
          const freshInbound = mkEnvelope({ via: [], body: 'fresh inbound from external product' });
          await injectInbound(freshInbound);
          await host.syncOnce();

          assert.equal(source.published.some((p) => p.envelope.id === loopedInbound.id), false);
          const bridged = source.published.find((p) => p.envelope.id === freshInbound.id);
          assert.ok(bridged, 'fresh inbound envelope must be bridged onto backbone');
          assert.ok(bridged.envelope.via.includes(extension.name), 'bridged envelope must stamp via');

          // Subsequent sync must NOT echo freshInbound back into the bridge extension.
          await host.syncOnce();
          const after = await host.status();
          assert.equal(after.extensions[extension.name].stats.skipped_loop, 2);
        }
      } finally {
        await host.close();
      }
    });

    run('isolates sibling extension faults and respects pause/resume kill-switch', async ({ extension, readDelivered }) => {
      const source = makeMemorySource();
      const failing = new FakeExtension({
        name: 'failing-sibling',
        mode: 'replicate',
        failOn: () => true,
      });
      const host = new ExtensionHost({
        extensions: [failing, extension],
        eventSource: source,
        store: new MemoryExtensionStore(),
        pollMs: 0,
      });
      await host.start();
      try {
        const first = mkEnvelope({ body: 'survives sibling fault' });
        source.push({ kind: 'post', envelope: first, targets: ['agent-b'] });
        await host.syncOnce();

        let st = await host.status();
        assert.equal(st.extensions['failing-sibling'].healthy, false);
        assert.equal(st.extensions['failing-sibling'].stats.errors, 1);
        assert.equal(st.extensions[extension.name].healthy, true);
        assert.equal(st.extensions[extension.name].stats.delivered, 1);

        // Pause blocks delivery without losing sequence; resume catches up.
        await host.pause(extension.name);
        const whilePaused = mkEnvelope({ body: 'sent while paused' });
        source.push({ kind: 'post', envelope: whilePaused, targets: ['agent-b'] });
        await host.syncOnce();
        st = await host.status();
        assert.equal(st.extensions[extension.name].stats.delivered, 1);
        assert.equal(st.extensions[extension.name].checkpoint.seq, 1);

        await host.resume(extension.name);
        await host.syncOnce();
        st = await host.status();
        assert.equal(st.extensions[extension.name].stats.delivered, 2);
        assert.equal(st.extensions[extension.name].checkpoint.seq, 2);
        if (readDelivered) {
          const ids = (await readDelivered()).map((d) => d.envelope?.id ?? d.id);
          assert.ok(ids.includes(first.id) && ids.includes(whilePaused.id));
        }
      } finally {
        await host.close();
      }
    });

    run('scrubs registered runtime secrets and token-shaped values before extension sink and status', async ({ extension, readDelivered }) => {
      const runtimeSecret = 'conformance-registered-secret-998877';
      const tokenLike = ['gh', 'p_', 'ConformanceTestToken0123456789012345'].join('');
      registerSecret(runtimeSecret);
      const source = makeMemorySource();
      const host = new ExtensionHost({ extensions: [extension], eventSource: source, store: new MemoryExtensionStore(), pollMs: 0 });
      await host.start();
      try {
        const env = mkEnvelope({ body: `secret=${runtimeSecret} token=${tokenLike}` });
        source.push({ kind: 'post', envelope: env, targets: ['agent-b'] });
        await host.syncOnce();

        const st = JSON.stringify(await host.status());
        const hl = JSON.stringify(await host.health());
        assert.equal(st.includes(runtimeSecret), false);
        assert.equal(st.includes(tokenLike), false);
        assert.equal(hl.includes(runtimeSecret), false);
        assert.equal(hl.includes(tokenLike), false);

        if (readDelivered) {
          const serialized = JSON.stringify(await readDelivered());
          assert.equal(serialized.includes(runtimeSecret), false, 'registered secret must not reach delivered sink');
          assert.equal(serialized.includes(tokenLike), false, 'token-shaped string must not reach delivered sink');
          assert.match(serialized, /\[redacted/);
        }
      } finally {
        unregisterSecret(runtimeSecret);
        await host.close();
      }
    });
  });
}
