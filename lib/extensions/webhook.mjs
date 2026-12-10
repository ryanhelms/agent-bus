import crypto from 'node:crypto';
import { BusError } from '../errors.mjs';
import { HttpClient, validateEndpointUrl } from '../net/http-client.mjs';
import { redactDeep, registerSecret, scanFields, scrubText } from '../secrets.mjs';
import { isPlainObject } from '../util.mjs';
import { BackboneExtension, scrubEvent } from './base.mjs';

export const WEBHOOK_KINDS = Object.freeze([
  'post',
  'create',
  'update',
  'members',
  'archive',
  'protocol',
  'binding',
]);

const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const RESERVED_HEADERS = new Set([
  'host',
  'content-type',
  'content-length',
  'x-agent-bus-event',
  'x-agent-bus-delivery',
  'x-agent-bus-timestamp',
  'x-agent-bus-signature-256',
]);
const MAX_SEEN = 4096;

function projectWebhookEvent(event) {
  const clean = scrubEvent(event);
  const record = {
    v: 1,
    seq: clean.seq ?? null,
    cursor: clean.cursor ?? null,
    kind: clean.kind,
    ts: clean.ts ?? new Date().toISOString(),
    source: clean.source ?? 'nats',
  };
  if (clean.kind === 'post' && clean.envelope) {
    record.envelope = redactDeep(clean.envelope);
    if (Array.isArray(clean.targets)) record.targets = [...clean.targets];
  } else if (clean.kind === 'create' && clean.room) {
    record.room = redactDeep(clean.room);
  } else if (clean.kind === 'update') {
    record.name = clean.name;
    record.changes = redactDeep(clean.changes ?? {});
  } else if (clean.kind === 'members') {
    record.name = clean.name;
    record.changes = clean.changes ? redactDeep(clean.changes) : [];
  } else if (clean.kind === 'archive') {
    record.name = clean.name;
    record.at = clean.at ?? record.ts;
  } else if (clean.kind === 'protocol') {
    record.previous = clean.previous;
    record.ref = redactDeep(clean.ref);
  } else if (clean.kind === 'binding') {
    record.endpoint = clean.endpoint;
    record.principal = clean.principal;
  } else {
    record.data = redactDeep(clean);
  }
  return record;
}

function eventDedupeKey(event) {
  if (event?.seq !== undefined && event?.seq !== null) return `seq:${event.seq}`;
  if (event?.kind === 'post' && event?.envelope?.id) return `post:${event.envelope.id}`;
  return null;
}

function computeSignature(signingKey, timestamp, rawBody) {
  const digest = crypto.createHmac('sha256', signingKey).update(`${timestamp}.${rawBody}`).digest('hex');
  return `sha256=${digest}`;
}

/**
 * Verify an `X-Agent-Bus-Signature-256` webhook signature using constant-time comparison.
 *
 * Returns `true` when the HMAC-SHA256 signature matches `${timestamp}.${body}` and
 * (when `maxSkewSeconds` is not null) `timestamp` is within `maxSkewSeconds` of `nowSeconds`.
 */
export function verifyWebhookSignature({
  body,
  timestamp,
  signature,
  key,
  maxSkewSeconds = 300,
  nowSeconds = Math.floor(Date.now() / 1000),
} = {}) {
  if (typeof key !== 'string' || !key) return false;
  if (typeof signature !== 'string' || !signature.startsWith('sha256=')) return false;
  const tsStr = String(timestamp ?? '').trim();
  if (!/^\d+$/.test(tsStr)) return false;
  if (maxSkewSeconds !== null && maxSkewSeconds !== undefined) {
    const skew = Math.abs(nowSeconds - Number(tsStr));
    if (!Number.isFinite(skew) || skew > maxSkewSeconds) return false;
  }
  const rawBody = Buffer.isBuffer(body) ? body.toString('utf8') : (typeof body === 'string' ? body : null);
  if (rawBody === null) return false;

  const expected = computeSignature(key, tsStr, rawBody);
  const actualBuf = Buffer.from(signature, 'utf8');
  const expectedBuf = Buffer.from(expected, 'utf8');
  if (actualBuf.length !== expectedBuf.length) return false;
  return crypto.timingSafeEqual(actualBuf, expectedBuf);
}

/**
 * WebhookExtension (EIP Channel Adapter / Wire Tap over Audited HTTP Client).
 *
 * Delivers secret-scrubbed canonical backbone events (single or batched) to an HTTPS
 * (or opted-in loopback HTTP) webhook endpoint with optional HMAC-SHA256 request signing
 * (`X-Agent-Bus-Signature-256`) via `lib/net/http-client.mjs` exclusively.
 */
export class WebhookExtension extends BackboneExtension {
  #env;
  #httpClient;
  #seen = new Set();
  #now;

  constructor({
    name = 'webhook',
    mode = 'replicate',
    url,
    health_url = null,
    healthUrl = null,
    health_method = 'GET',
    healthMethod = null,
    secret_env = null,
    secretEnv = null,
    env = process.env,
    include_kinds = null,
    includeKinds = null,
    headers = {},
    timeout_ms = 10_000,
    timeoutMs = null,
    max_retries = 2,
    maxRetries = null,
    batch_size = 50,
    batchSize = null,
    allow_http = false,
    allowHttp = null,
    allow_private = false,
    allowPrivate = null,
    rooms = null,
    markers = null,
    enabled = true,
    httpClient = null,
    now = () => Date.now(),
  } = {}) {
    if (!['replicate', 'tap'].includes(mode)) {
      throw new BusError('bad_config', `webhook extension "${name}" only supports mode "replicate" or "tap"`);
    }
    super({ name, type: 'webhook', mode, rooms, markers, enabled });

    const effAllowHttp = Boolean(allowHttp ?? allow_http);
    const effAllowPrivate = Boolean(allowPrivate ?? allow_private);
    const effTimeoutMs = timeoutMs ?? timeout_ms ?? 10_000;
    const effMaxRetries = maxRetries ?? max_retries ?? 2;
    const effBatchSize = batchSize ?? batch_size ?? 50;

    if (!Number.isInteger(effBatchSize) || effBatchSize <= 0) {
      throw new BusError('bad_config', `webhook extension "${name}" batch_size must be a positive integer`);
    }

    const validatedUrl = validateEndpointUrl(url, { allowHttp: effAllowHttp, allowPrivate: effAllowPrivate });
    const resolvedHealthUrl = healthUrl ?? health_url ?? null;
    if (resolvedHealthUrl !== null) {
      validateEndpointUrl(resolvedHealthUrl, { allowHttp: effAllowHttp, allowPrivate: effAllowPrivate });
    }

    const resolvedKeyEnv = secretEnv ?? secret_env ?? null;
    if (resolvedKeyEnv !== null) {
      if (typeof resolvedKeyEnv !== 'string' || !ENV_NAME_RE.test(resolvedKeyEnv)) {
        throw new BusError('bad_config', `webhook extension "${name}" secret_env must be a valid environment variable name`);
      }
    }

    const kinds = includeKinds ?? include_kinds;
    if (kinds !== null && kinds !== undefined) {
      if (!Array.isArray(kinds) || kinds.some((k) => !WEBHOOK_KINDS.includes(k))) {
        throw new BusError('bad_config', `webhook include_kinds must be a subset of ${WEBHOOK_KINDS.join(', ')}`);
      }
      this.includeKinds = [...kinds];
    } else {
      this.includeKinds = null;
    }

    if (!isPlainObject(headers)) {
      throw new BusError('bad_config', `webhook extension "${name}" headers must be a plain object`);
    }
    const cleanHeaders = {};
    for (const [k, v] of Object.entries(headers)) {
      if (typeof k !== 'string' || !k.trim() || typeof v !== 'string') {
        throw new BusError('bad_config', `webhook extension "${name}" headers must map string names to string values`);
      }
      if (RESERVED_HEADERS.has(k.toLowerCase())) {
        throw new BusError('bad_config', `webhook extension "${name}" cannot override reserved header "${k}"`);
      }
      cleanHeaders[k] = v;
    }
    const headerHits = scanFields(cleanHeaders);
    if (headerHits.length > 0) {
      throw new BusError(
        'secret_detected',
        `webhook extension "${name}" static headers appear to contain a secret (${[...new Set(headerHits.map((h) => h.rule))].join(', ')})`,
      );
    }

    this.url = validatedUrl.toString();
    this.healthUrl = resolvedHealthUrl;
    this.healthMethod = String(healthMethod ?? health_method ?? 'GET').toUpperCase();
    this.secretEnv = resolvedKeyEnv;
    this.headers = Object.freeze(cleanHeaders);
    this.timeoutMs = effTimeoutMs;
    this.batchSize = effBatchSize;
    this.allowHttp = effAllowHttp;
    this.allowPrivate = effAllowPrivate;
    this.deliveredCount = 0;
    this.#env = env;
    this.#now = now;
    this.#httpClient = httpClient ?? new HttpClient({
      timeoutMs: effTimeoutMs,
      maxRetries: effMaxRetries,
      allowHttp: effAllowHttp,
      allowPrivate: effAllowPrivate,
    });

    const initialKey = this.#signingKey();
    if (initialKey) registerSecret(initialKey);
  }

  capabilities() {
    return {
      replicate: true,
      ingest: false,
      rooms: true,
      tap: true,
      ui_enhance: false,
    };
  }

  #signingKey() {
    if (!this.secretEnv) return null;
    const val = this.#env?.[this.secretEnv];
    return typeof val === 'string' && val.length > 0 ? val : null;
  }

  #requireSigningKey() {
    if (!this.secretEnv) return null;
    const key = this.#signingKey();
    if (!key) {
      throw new BusError(
        'credential_missing',
        `webhook extension "${this.name}" requires environment variable ${this.secretEnv}`,
      );
    }
    registerSecret(key);
    return key;
  }

  #remember(key) {
    if (!key) return;
    this.#seen.add(key);
    if (this.#seen.size > MAX_SEEN) {
      this.#seen.delete(this.#seen.values().next().value);
    }
  }

  async #deliverPayload(eventHeader, payload) {
    const signingKey = this.#requireSigningKey();
    const deliveryId = payload.delivery_id;
    const tsSeconds = String(Math.floor(this.#now() / 1000));
    const rawBody = JSON.stringify(payload);

    const reqHeaders = {
      ...this.headers,
      'Content-Type': 'application/json',
      Accept: 'application/json',
      'X-Agent-Bus-Event': eventHeader,
      'X-Agent-Bus-Delivery': deliveryId,
      'X-Agent-Bus-Timestamp': tsSeconds,
    };
    if (signingKey) {
      reqHeaders['X-Agent-Bus-Signature-256'] = computeSignature(signingKey, tsSeconds, rawBody);
    }

    const res = await this.#httpClient.request(this.url, {
      method: 'POST',
      headers: reqHeaders,
      body: rawBody,
      timeoutMs: this.timeoutMs,
      allowHttp: this.allowHttp,
      allowPrivate: this.allowPrivate,
    });

    if (res.status < 200 || res.status >= 300) {
      throw new BusError(
        'webhook_delivery_failed',
        scrubText(`webhook "${this.name}" returned HTTP ${res.status}`),
        { status: res.status, delivery_id: deliveryId },
      );
    }
    return { status: res.status, delivery_id: deliveryId };
  }

  async onEvent(event, _ctx = {}) {
    if (!event || typeof event !== 'object') {
      throw new BusError('bad_extension', 'webhook event must be an object');
    }
    if (event.kind === 'post' && event.envelope && this.shouldSkipLoop(event.envelope)) {
      return { skipped: true, reason: 'loop' };
    }
    if (this.includeKinds && !this.includeKinds.includes(event.kind)) {
      return { skipped: true, reason: 'kind_filtered' };
    }
    const key = eventDedupeKey(event);
    if (key && this.#seen.has(key)) {
      return { skipped: true, duplicate: true };
    }

    const projected = projectWebhookEvent(event);
    const deliveryId = crypto.randomUUID();
    const payload = {
      schema: 1,
      extension: this.name,
      delivery_id: deliveryId,
      ts: new Date(this.#now()).toISOString(),
      event: projected,
    };

    const receipt = await this.#deliverPayload(String(projected.kind ?? 'event'), payload);
    this.#remember(key);
    this.deliveredCount++;
    return { delivered: true, ...receipt, seq: projected.seq, kind: projected.kind };
  }

  async onBatch(events, _ctx = {}) {
    if (!Array.isArray(events)) {
      throw new BusError('bad_extension', 'onBatch events must be an array');
    }

    const eligible = [];
    for (const event of events) {
      if (!event || typeof event !== 'object') continue;
      if (event.kind === 'post' && event.envelope && this.shouldSkipLoop(event.envelope)) continue;
      if (this.includeKinds && !this.includeKinds.includes(event.kind)) continue;
      const key = eventDedupeKey(event);
      if (key && this.#seen.has(key)) continue;
      eligible.push({ key, projected: projectWebhookEvent(event) });
    }

    if (eligible.length === 0) return { delivered: 0, deliveries: [] };

    const deliveries = [];
    for (let i = 0; i < eligible.length; i += this.batchSize) {
      const chunk = eligible.slice(i, i + this.batchSize);
      const deliveryId = crypto.randomUUID();
      let receipt;
      if (this.batchSize === 1 && chunk.length === 1) {
        const single = chunk[0].projected;
        receipt = await this.#deliverPayload(String(single.kind ?? 'event'), {
          schema: 1,
          extension: this.name,
          delivery_id: deliveryId,
          ts: new Date(this.#now()).toISOString(),
          event: single,
        });
      } else {
        receipt = await this.#deliverPayload('batch', {
          schema: 1,
          extension: this.name,
          delivery_id: deliveryId,
          ts: new Date(this.#now()).toISOString(),
          count: chunk.length,
          events: chunk.map((c) => c.projected),
        });
      }
      for (const item of chunk) this.#remember(item.key);
      this.deliveredCount += chunk.length;
      deliveries.push({ ...receipt, count: chunk.length });
    }

    return { delivered: eligible.length, deliveries };
  }

  async health() {
    const base = await super.health();
    try {
      validateEndpointUrl(this.url, { allowHttp: this.allowHttp, allowPrivate: this.allowPrivate });
    } catch (err) {
      return {
        ...base,
        ok: false,
        code: err?.code ?? 'invalid_url',
        detail: scrubText(err?.message ?? 'invalid webhook URL'),
        delivered: this.deliveredCount,
      };
    }

    if (this.secretEnv && !this.#signingKey()) {
      return {
        ...base,
        ok: false,
        code: 'credential_missing',
        detail: `missing environment variable ${this.secretEnv}`,
        delivered: this.deliveredCount,
      };
    }

    if (this.healthUrl) {
      const started = Date.now();
      try {
        const res = await this.#httpClient.request(this.healthUrl, {
          method: this.healthMethod,
          timeoutMs: Math.min(this.timeoutMs, 5_000),
          maxRetries: 0,
          allowHttp: this.allowHttp,
          allowPrivate: this.allowPrivate,
        });
        return {
          ...base,
          ok: res.ok,
          status: res.status,
          ms: Date.now() - started,
          delivered: this.deliveredCount,
          ...(res.ok ? {} : { code: 'health_probe_failed', detail: `health endpoint returned HTTP ${res.status}` }),
        };
      } catch (err) {
        return {
          ...base,
          ok: false,
          ms: Date.now() - started,
          code: err?.code ?? 'health_probe_failed',
          detail: scrubText(err?.message ?? 'webhook health probe failed'),
          delivered: this.deliveredCount,
        };
      }
    }

    return {
      ...base,
      ok: true,
      delivered: this.deliveredCount,
      signed: Boolean(this.secretEnv),
    };
  }
}
