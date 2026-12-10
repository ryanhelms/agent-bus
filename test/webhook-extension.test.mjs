import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import { describe, it } from 'node:test';
import { createEnvelope } from '../lib/envelope.mjs';
import { BusError } from '../lib/errors.mjs';
import { extensionConformance } from '../lib/extensions/conformance.mjs';
import { ExtensionHost, MemoryExtensionStore } from '../lib/extensions/host.mjs';
import { WebhookExtension, verifyWebhookSignature } from '../lib/extensions/webhook.mjs';
import { registerSecret, unregisterSecret } from '../lib/secrets.mjs';

async function startWebhookReceiver(onRequest = null) {
  const deliveries = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const rawBody = Buffer.concat(chunks).toString('utf8');
      let json = null;
      try {
        json = rawBody ? JSON.parse(rawBody) : null;
      } catch {
        /* non-JSON */
      }
      const rec = {
        method: req.method,
        url: req.url,
        headers: { ...req.headers },
        rawBody,
        json,
      };
      if (req.method === 'POST') deliveries.push(rec);
      if (onRequest) {
        onRequest(rec, res);
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  return {
    deliveries,
    baseUrl: `http://127.0.0.1:${addr.port}`,
    async close() {
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

function makeEnvelope(over = {}) {
  return createEnvelope({
    from: 'agent-a',
    to: 'agent-b',
    marker: 'PROGRESS',
    subject: 'PROJ-1 webhook check',
    body: 'webhook event payload',
    ...over,
  });
}

describe('WebhookExtension', () => {
  it('delivers post, create, and archive events with valid HMAC-SHA-256 signatures and custom headers', async () => {
    const receiver = await startWebhookReceiver();
    const hmacKey = 'webhook-signing-key-value-2026';
    const fixedMs = 1_765_328_400_000;

    try {
      const ext = new WebhookExtension({
        name: 'ops-hook',
        mode: 'replicate',
        url: `${receiver.baseUrl}/events`,
        secret_env: 'TEST_WEBHOOK_KEY',
        env: { TEST_WEBHOOK_KEY: hmacKey },
        headers: { 'X-Custom-Source': 'unit-test' },
        allow_http: true,
        now: () => fixedMs,
      });

      const env = makeEnvelope({ body: 'hello receiver' });
      await ext.onEvent({ seq: 1, kind: 'post', envelope: env, targets: ['agent-b'] });
      await ext.onEvent({
        seq: 2,
        kind: 'create',
        room: { name: 'ops-room', purpose: 'incident sync', subject: 'PROJ-1', refs: ['https://example.com/runbook'] },
      });
      await ext.onEvent({ seq: 3, kind: 'archive', name: 'ops-room', at: '2026-12-10T01:05:00Z' });

      assert.equal(receiver.deliveries.length, 3);
      assert.equal(ext.deliveredCount, 3);

      const expectedKinds = ['post', 'create', 'archive'];
      for (let i = 0; i < expectedKinds.length; i++) {
        const d = receiver.deliveries[i];
        assert.equal(d.headers['x-agent-bus-event'], expectedKinds[i]);
        assert.equal(d.headers['x-custom-source'], 'unit-test');
        assert.equal(d.headers['x-agent-bus-timestamp'], String(Math.floor(fixedMs / 1000)));
        assert.ok(d.headers['x-agent-bus-delivery']);
        assert.equal(d.json.delivery_id, d.headers['x-agent-bus-delivery']);
        assert.equal(d.json.event.kind, expectedKinds[i]);

        // Independent HMAC-SHA-256 check
        const expectedMac = 'sha256=' + crypto
          .createHmac('sha256', hmacKey)
          .update(`${d.headers['x-agent-bus-timestamp']}.${d.rawBody}`)
          .digest('hex');
        assert.equal(d.headers['x-agent-bus-signature-256'], expectedMac);

        // Built-in verifier helper
        assert.equal(
          verifyWebhookSignature({
            body: d.rawBody,
            timestamp: d.headers['x-agent-bus-timestamp'],
            signature: d.headers['x-agent-bus-signature-256'],
            key: hmacKey,
            nowSeconds: Math.floor(fixedMs / 1000) + 10,
          }),
          true,
        );
      }

      // Tampered body, wrong key, and stale timestamp must fail verification
      const first = receiver.deliveries[0];
      assert.equal(
        verifyWebhookSignature({
          body: `${first.rawBody} `,
          timestamp: first.headers['x-agent-bus-timestamp'],
          signature: first.headers['x-agent-bus-signature-256'],
          key: hmacKey,
          nowSeconds: Math.floor(fixedMs / 1000),
        }),
        false,
      );
      assert.equal(
        verifyWebhookSignature({
          body: first.rawBody,
          timestamp: first.headers['x-agent-bus-timestamp'],
          signature: first.headers['x-agent-bus-signature-256'],
          key: 'different-signing-key-value',
          nowSeconds: Math.floor(fixedMs / 1000),
        }),
        false,
      );
      assert.equal(
        verifyWebhookSignature({
          body: first.rawBody,
          timestamp: first.headers['x-agent-bus-timestamp'],
          signature: first.headers['x-agent-bus-signature-256'],
          key: hmacKey,
          maxSkewSeconds: 60,
          nowSeconds: Math.floor(fixedMs / 1000) + 600,
        }),
        false,
      );
    } finally {
      unregisterSecret(hmacKey);
      await receiver.close();
    }
  });

  it('scrubs registered secrets, signing keys, and token-shaped strings before serializing', async () => {
    const receiver = await startWebhookReceiver();
    const hmacKey = 'webhook-own-key-9911223344';
    const runtimeVal = 'webhook-runtime-val-44556677';
    const tokenLike = ['gh', 'p_', 'WebhookTestToken0123456789012345678'].join('');
    registerSecret(runtimeVal);

    try {
      const ext = new WebhookExtension({
        name: 'scrub-hook',
        mode: 'tap',
        url: `${receiver.baseUrl}/tap`,
        secret_env: 'HOOK_KEY',
        env: { HOOK_KEY: hmacKey },
        allow_http: true,
      });

      await ext.onEvent({
        seq: 1,
        kind: 'post',
        envelope: makeEnvelope({ body: `leak ${runtimeVal} and ${hmacKey} and ${tokenLike}` }),
      });
      await ext.onEvent({
        seq: 2,
        kind: 'create',
        room: { name: 'sec-room', purpose: `uses ${runtimeVal}`, subject: 'PROJ-1', refs: [`https://example.com/${runtimeVal}`] },
      });

      assert.equal(receiver.deliveries.length, 2);
      const serialized = receiver.deliveries.map((d) => d.rawBody).join('\n');
      assert.equal(serialized.includes(runtimeVal), false);
      assert.equal(serialized.includes(hmacKey), false);
      assert.equal(serialized.includes(tokenLike), false);
      assert.match(serialized, /\[redacted/);
    } finally {
      unregisterSecret(runtimeVal);
      unregisterSecret(hmacKey);
      await receiver.close();
    }
  });

  it('supports onBatch chunking and include_kinds filtering', async () => {
    const receiver = await startWebhookReceiver();
    try {
      const ext = new WebhookExtension({
        name: 'batch-hook',
        mode: 'replicate',
        url: `${receiver.baseUrl}/batch`,
        include_kinds: ['post', 'archive'],
        batch_size: 2,
        allow_http: true,
      });

      const res = await ext.onBatch([
        { seq: 1, kind: 'post', envelope: makeEnvelope({ body: 'one' }) },
        { seq: 2, kind: 'create', room: { name: 'ignored-room' } },
        { seq: 3, kind: 'post', envelope: makeEnvelope({ body: 'two' }) },
        { seq: 4, kind: 'archive', name: 'done-room', at: '2026-12-10T01:00:00Z' },
      ]);

      assert.equal(res.delivered, 3);
      assert.equal(receiver.deliveries.length, 2);
      assert.equal(receiver.deliveries[0].headers['x-agent-bus-event'], 'batch');
      assert.equal(receiver.deliveries[0].json.count, 2);
      assert.equal(receiver.deliveries[1].json.count, 1);
      assert.equal(receiver.deliveries[1].json.events[0].kind, 'archive');
    } finally {
      await receiver.close();
    }
  });

  it('propagates non-2xx responses as webhook_delivery_failed without advancing ExtensionHost checkpoint', async () => {
    const receiver = await startWebhookReceiver((_req, res) => {
      res.writeHead(403, { 'Content-Type': 'text/plain' });
      res.end('forbidden');
    });

    try {
      const ext = new WebhookExtension({
        name: 'failing-hook',
        mode: 'replicate',
        url: `${receiver.baseUrl}/reject`,
        allow_http: true,
        max_retries: 0,
      });

      await assert.rejects(
        () => ext.onEvent({ seq: 1, kind: 'post', envelope: makeEnvelope() }),
        (err) => err instanceof BusError && err.code === 'webhook_delivery_failed' && err.details?.status === 403,
      );

      const events = [];
      const host = new ExtensionHost({
        extensions: [ext],
        eventSource: {
          name: 'nats',
          async readAfter(seq = 0) {
            return events.filter((e) => e.seq > seq);
          },
          async health() {
            return { ok: true };
          },
          async close() {},
        },
        store: new MemoryExtensionStore(),
        pollMs: 0,
      });

      await host.start();
      try {
        events.push({ seq: 1, cursor: '0000000000000001', kind: 'post', ts: new Date().toISOString(), envelope: makeEnvelope() });
        await host.syncOnce();
        const st = await host.status();
        assert.equal(st.extensions['failing-hook'].healthy, false);
        assert.equal(st.extensions['failing-hook'].checkpoint.seq, 0);
        assert.equal(st.extensions['failing-hook'].stats.errors, 1);
      } finally {
        await host.close();
      }
    } finally {
      await receiver.close();
    }
  });

  it('verifies secret_env presence and optional health_url probe in health()', async () => {
    let healthStatus = 200;
    const receiver = await startWebhookReceiver((req, res) => {
      if (req.url === '/healthz') {
        res.writeHead(healthStatus);
        res.end(healthStatus === 200 ? 'ok' : 'down');
        return;
      }
      res.writeHead(200);
      res.end('{}');
    });

    try {
      const missingKeyExt = new WebhookExtension({
        name: 'missing-key',
        mode: 'replicate',
        url: `${receiver.baseUrl}/events`,
        secret_env: 'ABSENT_WEBHOOK_KEY',
        env: {},
        allow_http: true,
      });
      const h1 = await missingKeyExt.health();
      assert.equal(h1.ok, false);
      assert.equal(h1.code, 'credential_missing');

      const probedExt = new WebhookExtension({
        name: 'probed-hook',
        mode: 'replicate',
        url: `${receiver.baseUrl}/events`,
        health_url: `${receiver.baseUrl}/healthz`,
        allow_http: true,
      });
      const h2 = await probedExt.health();
      assert.equal(h2.ok, true);
      assert.equal(h2.status, 200);

      healthStatus = 503;
      const h3 = await probedExt.health();
      assert.equal(h3.ok, false);
      assert.equal(h3.status, 503);
    } finally {
      await receiver.close();
    }
  });
});

extensionConformance(async () => {
  const receiver = await startWebhookReceiver();
  const extension = new WebhookExtension({
    name: 'webhook-conf',
    mode: 'replicate',
    url: `${receiver.baseUrl}/events`,
    allow_http: true,
  });
  return {
    extension,
    readDelivered: async () => receiver.deliveries.map((d) => d.json.event),
    cleanup: async () => receiver.close(),
  };
}, { label: 'WebhookExtension' });
