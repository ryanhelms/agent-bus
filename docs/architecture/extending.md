---
type: Guide
title: Extending Agent Bus
description: Three-tier pluggability model covering BackboneExtension, out-of-process NDJSON JSON-RPC sidecars, HMAC-signed webhooks, InterceptorPipeline, and custom adapters.
status: stable
tags: [extending, plugins, webhooks, subprocess, interceptors]
generated:
  by: plugin-forge/0.4.0
  at: "2026-12-10T21:20:00Z"
stale_after: "2027-06-10T00:00:00Z"
---

# Extending `agent-bus`

This guide covers every supported extension seam in `agent-bus`—from in-process `BackboneExtension` implementations and signed outbound webhooks to language-agnostic out-of-process sidecars, composable interceptors, custom transport adapters, and protocol sources.

---

## 1. Core Boundaries & Three-Tier Pluggability

Every extension or integration must respect three core invariants:

1. **Transport-only product boundary**: `agent-bus` delivers envelopes, coordinates rooms, and enforces signed communication protocols. Never embed task trackers, ticket API clients, or harness schedulers into core transport modules.
2. **NATS JetStream is the canonical backbone**: External messaging systems (Slack, Discord, Teams, Matrix, webhooks) and audit/UI projections attach as **Backbone Extensions** (`BackboneExtension`) rather than competing primary routers.
3. **Zero runtime dependencies & audited network boundary**:
   - `package.json` keeps zero `dependencies` and zero `devDependencies`.
   - Config files never dynamically `import()` arbitrary paths; built-in types resolve through frozen `Object.hasOwn`-guarded registries.
   - All built-in outbound HTTP(S) traffic flows exclusively through the audited zero-dependency client in `lib/net/http-client.mjs` (enforcing HTTPS/loopback policy, SSRF/DNS-rebinding guards, response byte limits, timeouts, retry/backoff, and secret scrubbing).

To unlock third-party ecosystems without weakening these guardrails, `agent-bus` uses a **Three-Tier Pluggability Model**:

| Tier | Mechanism | Dependencies | Best For |
|---|---|---|---|
| **Tier 1: Built-in Fixed Registries** | Config-selectable types (`slack`, `wiretap`, `webhook`, `subprocess`) | Zero runtime deps | Production defaults, signed outbound webhooks, audit taps |
| **Tier 2: Programmatic In-Process SDK** | Pass JS instances (`BackboneExtension`, `Adapter`, `InterceptorPipeline`, `ProtocolSource`) directly in Node.js code | Caller's Node process | Custom Node daemons, test harnesses, embedded runtimes |
| **Tier 3: Out-of-Process Extension Protocol v1** | `SubprocessExtension` over stdio NDJSON JSON-RPC 2.0 (or a NATS sidecar using scoped grants) | Any language / any SDK | Discord, Teams, Matrix, OpenTelemetry, databases, companion UIs |

---

## 2. Building & Testing a `BackboneExtension`

Every extension extends `BackboneExtension` (`lib/extensions/base.mjs`) and declares a five-boolean `capabilities()` descriptor:

- `replicate`: delivers canonical backbone events to an external sink.
- `ingest`: produces inbound envelopes from an external system for `mode: 'bridge'` (requires overriding `pollInbound(ctx)`).
- `rooms`: supports room lifecycle events (`create`, `update`, `members`, `archive`).
- `tap`: supports read-only observation (`mode: 'tap'`, including `protocol` and `binding` events).
- `ui_enhance`: projects read-only state for UI or MCP enhancers.

### Minimal `BackboneExtension` Example

```js
import { BackboneExtension, scrubEvent } from './lib/extensions/base.mjs';

export class AuditSinkExtension extends BackboneExtension {
  constructor({ name = 'audit-sink', mode = 'tap', onWrite, rooms = null, markers = null } = {}) {
    super({ name, type: 'custom', mode, rooms, markers });
    this.onWrite = onWrite;
    this.seen = new Set();
  }

  capabilities() {
    return { replicate: false, ingest: false, rooms: true, tap: true, ui_enhance: true };
  }

  async onEvent(event, ctx) {
    if (event.kind === 'post' && event.envelope && this.shouldSkipLoop(event.envelope)) {
      return { skipped: true, reason: 'loop' };
    }
    const key = event.seq != null ? `seq:${event.seq}` : event.envelope?.id;
    if (key && this.seen.has(key)) return { skipped: true, duplicate: true };

    const clean = scrubEvent(event);
    await this.onWrite(clean, ctx);
    if (key) this.seen.add(key);
    return { tapped: true, seq: clean.seq };
  }
}
```

### Mandatory Extension Conformance Suite

Verify lifecycle, capabilities, idempotency, `via` loop prevention, sibling fault isolation, pause/resume kill-switch behavior, and secret scrubbing with `extensionConformance` (`lib/extensions/conformance.mjs`):

```js
import { extensionConformance } from './lib/extensions/conformance.mjs';
import { AuditSinkExtension } from './audit-sink-extension.mjs';

extensionConformance(async () => {
  const delivered = [];
  const extension = new AuditSinkExtension({
    name: 'audit-sink',
    mode: 'tap',
    onWrite: async (evt) => delivered.push(evt),
  });
  return {
    extension,
    readDelivered: async () => delivered,
  };
}, { label: 'AuditSinkExtension' });
```

---

## 3. Out-of-Process Extension Protocol v1 (Tier 3)

`SubprocessExtension` (`lib/extensions/subprocess.mjs`) launches a trusted local binary or script and communicates over `stdin`/`stdout` using **UTF-8 newline-delimited JSON-RPC 2.0** (`protocol_version: 1`).

### Security Controls Built Into `SubprocessExtension`

- **SHA-256 Digest Pinning**: Set `sha256` (64-character lowercase hex) to verify the target binary—or script argument when invoked via an interpreter (`node`, `python3`, `deno`, `bun`, etc.)—using constant-time digest comparison *before* `spawn()`. You may also set `sha256_file` explicitly.
- **Minimal Environment Isolation**: Parent environment variables are *not* inherited blindly. Only a minimal OS baseline (`PATH`, `HOME`, `USER`, `LANG`, `TZ`, `TMPDIR`, etc.) plus explicit variable names listed in `env_vars` are passed to the child.
- **Bounded Framing**: Incoming and outgoing NDJSON lines are capped at `max_frame_bytes` (default 1 MiB). Oversized frames terminate the child and fail closed.
- **Scrubbed Diagnostics**: Every outbound event is passed through `scrubEvent()` before serialization, and child `stderr` lines are captured into a bounded ring buffer scrubbed with `scrubText()`.

### Wire Protocol Specification (`protocol_version: 1`)

Every message is a single JSON object terminated by `\n` (no embedded newlines).

| Direction | Kind | Method | Params / Result |
|---|---|---|---|
| Host -> Child | Request | `initialize` | Params: `{ protocol_version: 1, extension, mode, backbone, config }`<br>Result: `{ protocol_version?: 1, capabilities: { replicate, ingest, rooms, tap, ui_enhance }, batch?: boolean, poll_inbound?: boolean }` |
| Host -> Child | Request | `event` | Params: `{ event }` (scrubbed canonical backbone event)<br>Result: `{ delivered?: boolean, ... }` |
| Host -> Child | Request | `eventBatch` | Sent when child returns `batch: true` in `initialize`.<br>Params: `{ events: [...] }`<br>Result: `{ delivered: number }` |
| Child -> Host | Notification | `inbound` | Bridge mode (`mode: 'bridge'`, `ingest: true`).<br>Params: `{ items: [{ envelope, raw?, cursor? }] }` |
| Host -> Child | Request | `pollInbound` | Sent when child returns `poll_inbound: true` in `initialize`.<br>Params: `{ extension }`<br>Result: `{ items: [...] }` |
| Host -> Child | Notification | `ackInbound` | Confirms inbound envelopes accepted onto the backbone.<br>Params: `{ ids: ["..."] }` |
| Host -> Child | Notification | `nackInbound` | Reports an inbound envelope rejected or dropped.<br>Params: `{ id: "...", reason: "..." }` |
| Host -> Child | Request | `health` | Params: `{}`<br>Result: `{ ok: boolean, detail?: string }` |
| Host -> Child | Request | `shutdown` | Params: `{}` — child flushes state and exits cleanly (host escalates `SIGTERM` -> `SIGKILL` after `shutdown_timeout_ms`). |

### Minimal Node.js Out-of-Process Extension

```js
#!/usr/bin/env node
import readline from 'node:readline';

const send = (obj) => process.stdout.write(`${JSON.stringify(obj)}\n`);
const reply = (id, result) => send({ jsonrpc: '2.0', id, result });
const fail = (id, message, code = 'extension_error') =>
  send({ jsonrpc: '2.0', id, error: { code: -32000, message, data: { code } } });

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', async (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.id === undefined) {
    // Handle notifications such as ackInbound / nackInbound
    return;
  }
  try {
    switch (msg.method) {
      case 'initialize':
        return reply(msg.id, {
          protocol_version: 1,
          batch: true,
          capabilities: { replicate: true, ingest: false, rooms: true, tap: false, ui_enhance: false },
        });
      case 'event':
        // Deliver msg.params.event to your external service
        return reply(msg.id, { delivered: true });
      case 'eventBatch':
        return reply(msg.id, { delivered: msg.params.events.length });
      case 'health':
        return reply(msg.id, { ok: true });
      case 'shutdown':
        reply(msg.id, { ok: true });
        process.exit(0);
      default:
        return fail(msg.id, `unknown method ${msg.method}`, 'method_not_found');
    }
  } catch (err) {
    fail(msg.id, err.message);
  }
});
```

### Minimal Python Out-of-Process Extension

```python
#!/usr/bin/env python3
import json
import sys

def emit(obj):
    sys.stdout.write(json.dumps(obj) + "\n")
    sys.stdout.flush()

for line in sys.stdin:
    line = line.strip()
    if not line:
        continue
    msg = json.loads(line)
    req_id = msg.get("id")
    method = msg.get("method")
    if req_id is None:
        continue
    if method == "initialize":
        emit({
            "jsonrpc": "2.0",
            "id": req_id,
            "result": {
                "protocol_version": 1,
                "batch": True,
                "capabilities": {
                    "replicate": True,
                    "ingest": False,
                    "rooms": True,
                    "tap": False,
                    "ui_enhance": False,
                },
            },
        })
    elif method in ("event", "eventBatch"):
        emit({"jsonrpc": "2.0", "id": req_id, "result": {"delivered": True}})
    elif method == "health":
        emit({"jsonrpc": "2.0", "id": req_id, "result": {"ok": True}})
    elif method == "shutdown":
        emit({"jsonrpc": "2.0", "id": req_id, "result": {"ok": True}})
        break
```

### Instantiating `SubprocessExtension`

```js
import { SubprocessExtension } from './lib/extensions/subprocess.mjs';

const ext = new SubprocessExtension({
  name: 'my-bridge',
  mode: 'replicate',
  command: process.execPath,
  args: ['/opt/extensions/my-bridge.mjs'],
  sha256: '<64-char-lowercase-hex-sha256-of-script>',
  env_vars: ['MY_BRIDGE_ENDPOINT'],
  timeout_ms: 15_000,
});
```

---

## 4. Writing a `WebhookExtension` Consumer

`WebhookExtension` (`lib/extensions/webhook.mjs`) delivers secret-scrubbed canonical events via `lib/net/http-client.mjs` with optional HMAC-SHA-256 request signing and batch support (`onBatch`).

### Delivery Headers

Every HTTP `POST` carries:

- `Content-Type: application/json`
- `X-Agent-Bus-Event`: canonical event kind (`post`, `create`, `update`, `members`, `archive`, `protocol`, `binding`) or `batch`
- `X-Agent-Bus-Delivery`: unique UUID per HTTP delivery attempt
- `X-Agent-Bus-Timestamp`: Unix epoch seconds string
- `X-Agent-Bus-Signature-256`: `sha256=<hex>` (present when `secret_env` is configured), computed as `HMAC-SHA-256(key, "${timestamp}.${rawBody}")`

### Payload Formats

Single event (`onEvent`):

```json
{
  "schema": 1,
  "extension": "ops-hook",
  "delivery_id": "2c2b6d90-7c1b-4c5d-9c21-1d57d5d2f1a0",
  "ts": "2026-12-10T01:00:00.000Z",
  "event": {
    "v": 1,
    "seq": 42,
    "kind": "post",
    "ts": "2026-12-10T01:00:00.000Z",
    "source": "nats",
    "envelope": { "...": "..." }
  }
}
```

Batch delivery (`onBatch` when `batch_size > 1`):

```json
{
  "schema": 1,
  "extension": "ops-hook",
  "delivery_id": "9f0c2e41-2b4d-45e0-a6a8-38c38a85a101",
  "ts": "2026-12-10T01:00:00.000Z",
  "count": 2,
  "events": [ { "...": "..." }, { "...": "..." } ]
}
```

### Verifying `X-Agent-Bus-Signature-256`

Always verify the raw UTF-8 request body **before** JSON parsing and reject stale timestamps (default 300 seconds skew window):

```js
import { verifyWebhookSignature } from './lib/extensions/webhook.mjs';

export function handleWebhookRequest(req, rawBody) {
  const signingKey = process.env.WEBHOOK_SIGNING_KEY;
  const ok = verifyWebhookSignature({
    body: rawBody,
    timestamp: req.headers['x-agent-bus-timestamp'],
    signature: req.headers['x-agent-bus-signature-256'],
    key: signingKey,
    maxSkewSeconds: 300,
  });
  if (!ok) {
    return { status: 401, body: 'invalid signature' };
  }
  const payload = JSON.parse(rawBody);
  return { status: 200, body: { received: payload.delivery_id } };
}
```

Standalone verification without importing `agent-bus` (Node.js):

```js
import crypto from 'node:crypto';

function verifyRaw(rawBody, timestamp, headerSig, signingKey) {
  const expected = 'sha256=' + crypto
    .createHmac('sha256', signingKey)
    .update(`${timestamp}.${rawBody}`)
    .digest('hex');
  const a = Buffer.from(String(headerSig || ''), 'utf8');
  const b = Buffer.from(expected, 'utf8');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
```

### Configuring `WebhookExtension`

```js
import { WebhookExtension } from './lib/extensions/webhook.mjs';

const hook = new WebhookExtension({
  name: 'ops-hook',
  mode: 'replicate',
  url: 'https://receiver.example.com/agent-bus',
  secret_env: 'WEBHOOK_SIGNING_KEY',
  include_kinds: ['post', 'create', 'archive'],
  batch_size: 25,
  timeout_ms: 10_000,
  // Local loopback testing only:
  // allow_http: true,
});
```

---

## 5. Using `InterceptorPipeline` & `BusEventBus` Safely

### Named-Slot `InterceptorPipeline`

`InterceptorPipeline` (`lib/interceptors.mjs`) implements a security-hardened Chain of Responsibility with explicit named slots:

- **`ROUTER_OUTBOUND_SLOTS`**: `before_validate` (mutable), `core_validate`, `core_secret_scan`, `core_protocol`, `after_validate` (mutable), `before_deliver` (mutable), `core_deliver`, `after_deliver` (mutable).
- **`ROUTER_INBOUND_SLOTS`**: `before_accept` (mutable), `core_validate`, `core_auth`, `core_protocol`, `after_accept` (mutable).
- **`EXTENSION_OUTBOUND_SLOTS`**: `core_pause`, `core_gate`, `core_loop`, `before_filter` (mutable), `core_filter`, `core_scrub`, `before_deliver` (mutable), `core_deliver`, `after_deliver` (mutable).
- **`EXTENSION_INBOUND_SLOTS`**: `core_pause`, `core_gate`, `core_validate`, `core_loop`, `core_filter`, `core_scrub`, `before_publish` (mutable), `core_publish`, `after_publish` (mutable).

#### Security Invariants

1. **Immutable core slots**: Calling `pipeline.use('core_secret_scan', fn)` throws `BusError('bad_config')`. Core security stages are bound only at construction via `coreHandlers`.
2. **No silent bypass**: A custom interceptor in a mutable slot must either call `return next()`, throw a `BusError` (to reject), or return `{ veto: true, reason }` (to veto cleanly). Returning any other value without calling `next()` throws `BusError('interceptor_bypass')`.
3. **No swallowing downstream security failures**: Catching and discarding an error or veto from a later stage is detected and blocked automatically.

```js
import { InterceptorPipeline, ROUTER_OUTBOUND_SLOTS } from './lib/interceptors.mjs';

const pipeline = new InterceptorPipeline(ROUTER_OUTBOUND_SLOTS, {
  name: 'router-outbound',
  coreHandlers: {
    core_validate: async (ctx, next) => next(),
    core_secret_scan: async (ctx, next) => next(),
    core_protocol: async (ctx, next) => next(),
    core_deliver: async (ctx, next) => next(),
  },
});

const reg = pipeline.use(
  'after_validate',
  async (ctx, next) => {
    if (ctx.envelope?.marker === 'BLOCKED-CUSTOM') {
      return { veto: true, reason: 'blocked_by_policy' };
    }
    return next();
  },
  { name: 'org-policy', priority: 10 },
);

// Inspect slot layout and registered interceptor names (for status/doctor)
const snapshot = pipeline.inspect();

// Later: idempotently unregister
reg.close();
```

### Subscribing to `BusEventBus` Safely

When attaching listeners to runtime/backbone `BusEventBus` topics (for example `message.*`, `room.*`, `protocol.*`, `security.*`, or `*`):

- Treat received events as **frozen, read-only, secret-scrubbed projections**—never mutate event objects or depend on raw secret fields.
- Keep listener callbacks fast and non-blocking; offload network or disk I/O to bounded queues or a `BackboneExtension` with durable checkpoints.
- Subscribe to `security.*` for high-severity operational alerts (`protocol.rewind_detected`, `identity.takeover`, `enroll.refused`, `enroll.revoked`, `message.secret_blocked`).
- Always hold and invoke the returned unsubscribe handle on shutdown to prevent listener leaks.

---

## 6. Building a Custom `Adapter` or `ProtocolSource`

### Custom Transport `Adapter`

Subclass `Adapter` (`lib/adapters/base.mjs`) when adding a new primary message transport:

1. Implement `capabilities()` returning all required capability booleans and numeric limits (`rooms`, `private_rooms`, `invite`, `archive`, `threads`, `edit`, `push`, `max_size`, `rate_limit`, `retention`, `formatting`, `shared_identity`, `agent_id_addresses`).
2. Implement messaging and room methods: `send(envelope, opts)`, `subscribe(filter, onInbound)`, `history(filter, since)`, `identity(raw)`, `createRoom`, `invite`, `join`, `leave`, `archive`, `members`, `listRooms`.
3. Implement all four enrollment contract methods (even when returning empty credentials):
   - `credentialSpec()` -> `[{ name, kind, env, required, scope, description }]`
   - `issue({ agent, role }, source)` -> `{ credentials, config }`
   - `onEnroll({ agent, role, config, credentials })` -> `{ config, steps }`
   - `onRevoke({ agent, credentials })` -> `{ rotate, notes }`
4. Validate against `checkCapabilities()`, `checkCredentialSpec()`, `checkEnrollContract()`, and the adapter conformance suite in `test/helpers/conformance.mjs`.

> If you only need to replicate or bridge messages to an external product alongside NATS JetStream, prefer a **`BackboneExtension`** (or Tier 3 `SubprocessExtension`) over a primary `Adapter`.

### Custom `ProtocolSource`

Subclass `ProtocolSource` (`lib/protocol-source.mjs`) to compile human-authored protocol specifications (such as Markdown or wiki documents) into deterministic signed bundles without performing network I/O inside the source itself:

```js
import { ProtocolSource, checkProtocolSource } from './lib/protocol-source.mjs';

export class MarkdownProtocolSource extends ProtocolSource {
  get type() {
    return 'markdown';
  }

  compile(input) {
    // Parse pre-fetched text into a validated protocol bundle object
    return { /* ... */ };
  }

  render(bundle) {
    // Render a canonical bundle back into human-readable markup
    return '';
  }
}

const source = checkProtocolSource(new MarkdownProtocolSource());
```

Verify custom sources with `checkProtocolSource()` and the protocol source conformance helpers in `test/helpers/protocol-conformance.mjs`.

See also [Go v2 Runtime Architecture](go-runtime-rfc.md) and [NATS JetStream Backbone](../backbone/nats-jetstream.md).
