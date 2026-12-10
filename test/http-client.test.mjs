import assert from 'node:assert/strict';
import http from 'node:http';
import { describe, it } from 'node:test';
import { BusError } from '../lib/errors.mjs';
import { HttpClient, isPrivateIp, validateEndpointUrl } from '../lib/net/http-client.mjs';
import { registerSecret, unregisterSecret } from '../lib/secrets.mjs';

async function startServer(handler) {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  return {
    server,
    baseUrl: `http://127.0.0.1:${addr.port}`,
    async close() {
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

describe('lib/net/http-client URL & IP validation', () => {
  it('classifies private, link-local, loopback, ULA, and IPv4-mapped IPv6 addresses', () => {
    const privateIps = [
      '0.0.0.0',
      '10.0.0.1',
      '10.255.255.254',
      '100.64.0.1',
      '127.0.0.1',
      '127.1.2.3',
      '169.254.169.254',
      '172.16.0.1',
      '172.31.255.254',
      '192.168.0.1',
      '192.168.100.42',
      '224.0.0.1',
      '255.255.255.255',
      '::',
      '::1',
      'fc00::1',
      'fd12:3456:789a::1',
      'fe80::1',
      'fe80::1%en0',
      'ff02::1',
      '::ffff:127.0.0.1',
      '::ffff:169.254.169.254',
      '::ffff:10.0.0.1',
      '::ffff:7f00:1',
      '::ffff:a9fe:a9fe',
      '[::ffff:192.168.1.5]',
    ];
    for (const ip of privateIps) {
      assert.equal(isPrivateIp(ip), true, `expected ${ip} to be private`);
    }

    const publicIps = [
      '1.1.1.1',
      '8.8.8.8',
      '93.184.216.34',
      '172.15.255.255',
      '172.32.0.1',
      '192.167.1.1',
      '2606:4700:4700::1111',
      '::ffff:8.8.8.8',
      '::ffff:808:808',
    ];
    for (const ip of publicIps) {
      assert.equal(isPrivateIp(ip), false, `expected ${ip} to be public`);
    }
  });

  it('validates HTTPS, loopback HTTP opt-in, embedded credentials, and SSRF literals', () => {
    const okHttps = validateEndpointUrl('https://hooks.example.com/events');
    assert.equal(okHttps.hostname, 'hooks.example.com');

    // Plain HTTP requires allowHttp and loopback (unless allowPrivate)
    assert.throws(
      () => validateEndpointUrl('http://127.0.0.1:8080/hook'),
      (err) => err instanceof BusError && err.code === 'invalid_url',
    );
    assert.throws(
      () => validateEndpointUrl('http://hooks.example.com/hook', { allowHttp: true }),
      (err) => err instanceof BusError && err.code === 'invalid_url',
    );
    assert.equal(validateEndpointUrl('http://127.0.0.1:8080/hook', { allowHttp: true }).hostname, '127.0.0.1');
    assert.equal(validateEndpointUrl('http://localhost:8080/hook', { allowHttp: true }).hostname, 'localhost');
    assert.equal(validateEndpointUrl('http://[::1]:8080/hook', { allowHttp: true }).hostname, '[::1]');

    // Embedded credentials rejected without echoing them
    const credUrl = ['https://', 'alice', ':', 'my-pw-9999', '@hooks.example.com/events'].join('');
    assert.throws(
      () => validateEndpointUrl(credUrl),
      (err) => err instanceof BusError && err.code === 'invalid_url' && !err.message.includes('my-pw-9999'),
    );

    // Non-HTTP(S) schemes rejected
    assert.throws(
      () => validateEndpointUrl('file:///etc/hosts'),
      (err) => err instanceof BusError && err.code === 'invalid_url',
    );

    // Private/link-local/metadata/loopback literals blocked unless allowPrivate
    for (const blocked of [
      'https://169.254.169.254/latest/meta-data',
      'https://10.0.0.5/hook',
      'https://172.16.10.2/hook',
      'https://192.168.1.10/hook',
      'https://0.0.0.0/hook',
      'https://127.0.0.1/hook',
      'https://localhost/hook',
      'https://[fc00::1]/hook',
      'https://[fe80::1]/hook',
      'https://[::ffff:169.254.169.254]/hook',
      'http://169.254.169.254/latest/meta-data',
    ]) {
      assert.throws(
        () => validateEndpointUrl(blocked, { allowHttp: true, allowPrivate: false }),
        (err) => err instanceof BusError && ['ssrf_blocked', 'invalid_url'].includes(err.code),
        `expected ${blocked} to be blocked`,
      );
    }

    // Opting into allowPrivate permits private targets (e.g. internal services / tests)
    assert.equal(validateEndpointUrl('https://10.0.0.5/hook', { allowPrivate: true }).hostname, '10.0.0.5');
    assert.equal(
      validateEndpointUrl('http://192.168.1.10:9000/hook', { allowHttp: true, allowPrivate: true }).hostname,
      '192.168.1.10',
    );
  });

  it('defends against DNS rebinding SSRF via custom lookup guard', async () => {
    const client = new HttpClient({
      allowHttp: false,
      allowPrivate: false,
      maxRetries: 0,
      lookup: (_host, _opts, cb) => cb(null, [{ address: '169.254.169.254', family: 4 }]),
    });

    await assert.rejects(
      () => client.request('https://rebind.example.com/hook'),
      (err) => err instanceof BusError && err.code === 'ssrf_blocked',
    );
  });
});

describe('HttpClient over local loopback server', () => {
  it('handles 200 JSON responses and postJson()', async () => {
    const received = [];
    const srv = await startServer((req, res) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        received.push({
          method: req.method,
          url: req.url,
          contentType: req.headers['content-type'],
          userAgent: req.headers['user-agent'],
          body: JSON.parse(Buffer.concat(chunks).toString('utf8')),
        });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, echo: 'received' }));
      });
    });

    try {
      const client = new HttpClient({ allowHttp: true, userAgent: 'agent-bus-test/1' });
      const res = await client.postJson(`${srv.baseUrl}/ingest`, { hello: 'world' });
      assert.equal(res.status, 200);
      assert.equal(res.ok, true);
      assert.deepEqual(res.json(), { ok: true, echo: 'received' });
      assert.equal(received.length, 1);
      assert.equal(received[0].method, 'POST');
      assert.equal(received[0].contentType, 'application/json');
      assert.equal(received[0].userAgent, 'agent-bus-test/1');
      assert.deepEqual(received[0].body, { hello: 'world' });
    } finally {
      await srv.close();
    }
  });

  it('retries 429 (honoring Retry-After) and 5xx with exponential backoff', async () => {
    let attempts = 0;
    const srv = await startServer((_req, res) => {
      attempts++;
      if (attempts === 1) {
        res.writeHead(429, { 'Retry-After': '1' });
        res.end('slow down');
        return;
      }
      if (attempts === 2) {
        res.writeHead(503);
        res.end('temporarily unavailable');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ attempt: attempts }));
    });

    const delays = [];
    try {
      const client = new HttpClient({
        allowHttp: true,
        maxRetries: 3,
        baseBackoffMs: 50,
        sleepFn: async (ms) => {
          delays.push(ms);
        },
      });
      const res = await client.request(`${srv.baseUrl}/flaky`);
      assert.equal(res.status, 200);
      assert.deepEqual(res.json(), { attempt: 3 });
      assert.equal(attempts, 3);
      assert.deepEqual(delays, [1000, 100]);
    } finally {
      await srv.close();
    }
  });

  it('enforces timeoutMs and AbortSignal cancellation', async () => {
    const srv = await startServer((_req, res) => {
      const t = setTimeout(() => {
        res.writeHead(200);
        res.end('too late');
      }, 2000);
      t.unref?.();
    });

    try {
      const client = new HttpClient({ allowHttp: true, maxRetries: 0, timeoutMs: 80 });
      await assert.rejects(
        () => client.request(`${srv.baseUrl}/slow`),
        (err) => err instanceof BusError && err.code === 'timeout',
      );

      const ac = new AbortController();
      setTimeout(() => ac.abort(), 30).unref?.();
      await assert.rejects(
        () => client.request(`${srv.baseUrl}/slow`, { timeoutMs: 5000, signal: ac.signal }),
        (err) => err instanceof BusError && err.code === 'aborted',
      );
    } finally {
      await srv.close();
    }
  });

  it('enforces maxResponseBytes for both Content-Length and chunked responses', async () => {
    const srv = await startServer((req, res) => {
      if (req.url === '/sized') {
        const body = 'x'.repeat(2048);
        res.writeHead(200, { 'Content-Length': String(body.length) });
        res.end(body);
        return;
      }
      res.writeHead(200, { 'Transfer-Encoding': 'chunked' });
      res.write('y'.repeat(600));
      res.write('y'.repeat(600));
      res.end();
    });

    try {
      const client = new HttpClient({ allowHttp: true, maxRetries: 0, maxResponseBytes: 1024 });
      await assert.rejects(
        () => client.request(`${srv.baseUrl}/sized`),
        (err) => err instanceof BusError && err.code === 'response_too_large',
      );
      await assert.rejects(
        () => client.request(`${srv.baseUrl}/chunked`),
        (err) => err instanceof BusError && err.code === 'response_too_large',
      );
    } finally {
      await srv.close();
    }
  });

  it('scrubs registered secrets from thrown BusError messages', async () => {
    const runtimeVal = 'super-sensitive-http-val-887766';
    registerSecret(runtimeVal);
    try {
      const client = new HttpClient({
        allowHttp: true,
        maxRetries: 0,
        lookup: (_host, _opts, cb) => cb(new Error(`lookup failure carrying ${runtimeVal}`)),
      });
      await assert.rejects(
        () => client.request('http://localhost:9/fail'),
        (err) => err instanceof BusError
          && err.code === 'http_error'
          && !err.message.includes(runtimeVal)
          && err.message.includes('[redacted]'),
      );
    } finally {
      unregisterSecret(runtimeVal);
    }
  });
});
