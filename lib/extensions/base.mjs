import crypto from 'node:crypto';
import { ADAPTER_NAME_RE, AGENT_RE, LIMITS, createEnvelope } from '../envelope.mjs';
import { BusError, classifyError, isRetryableError } from '../errors.mjs';
import { redactDeep, scrubText } from '../secrets.mjs';
import { isPlainObject } from '../util.mjs';

export const EXTENSION_MODES = Object.freeze(['replicate', 'bridge', 'tap']);
export const EXTENSION_CAPABILITY_KEYS = Object.freeze(['replicate', 'ingest', 'rooms', 'tap', 'ui_enhance']);
export const EXTENSION_STORE_METHODS = Object.freeze([
  'getCheckpoint',
  'setCheckpoint',
  'isPaused',
  'setPaused',
  'hasInboundSeen',
  'markInboundSeen',
  'addDeadLetter',
  'listDeadLetters',
  'removeDeadLetter',
  'clearDeadLetters',
]);
export const EXTENSION_STORE_OPTIONAL_METHODS = Object.freeze([
  'health',
  'close',
]);

/**
 * Validate an extension capability object against the required BackboneExtension capability contract.
 */
export function checkExtensionCapabilities(caps, who = 'capabilities()') {
  if (!isPlainObject(caps)) {
    throw new BusError('bad_extension', `${who}: capabilities() must return an object`);
  }
  const missing = EXTENSION_CAPABILITY_KEYS.filter((k) => !(k in caps));
  if (missing.length) {
    throw new BusError('bad_extension', `${who}: capabilities() is missing: ${missing.join(', ')}`);
  }
  for (const key of EXTENSION_CAPABILITY_KEYS) {
    if (typeof caps[key] !== 'boolean') {
      throw new BusError('bad_extension', `${who}: capability "${key}" must be a boolean`);
    }
  }
  return caps;
}

/** Return true if `envelope.via` already includes `hop` (loop prevention). */
export function hasVia(envelope, hop) {
  return Boolean(Array.isArray(envelope?.via) && typeof hop === 'string' && envelope.via.includes(hop));
}

/**
 * Return a frozen copy of `envelope` with every valid non-duplicate `hop` appended to `via`.
 */
export function stampVia(envelope, ...hops) {
  if (!envelope || typeof envelope !== 'object') {
    throw new BusError('invalid_envelope', 'envelope must be an object');
  }
  const current = Array.isArray(envelope.via) ? [...envelope.via] : [];
  for (const hop of hops) {
    if (!hop) continue;
    if (typeof hop !== 'string' || !AGENT_RE.test(hop)) {
      throw new BusError('bad_extension', `invalid via hop "${String(hop)}"`);
    }
    if (!current.includes(hop)) current.push(hop);
  }
  if (current.length > LIMITS.via) {
    throw new BusError('loop_limit', `envelope via exceeds limit of ${LIMITS.via} hops`);
  }
  return createEnvelope({ ...envelope, via: current });
}

/**
 * Return a copy of `envelope` with every secret-shaped string or registered runtime secret redacted.
 * Optional `scrubber` (e.g. additive `SecretScrubber`) layers extra rules on top of baseline scrubbing.
 */
export function scrubEnvelope(envelope, scrubber = null) {
  if (!envelope || typeof envelope !== 'object') return envelope;
  const scrub = scrubber && typeof scrubber.scrubText === 'function'
    ? (v) => scrubber.scrubText(v)
    : scrubText;
  const redact = scrubber && typeof scrubber.redactDeep === 'function'
    ? (v) => scrubber.redactDeep(v)
    : redactDeep;
  const subject = scrub(envelope.subject ?? '').replace(/[\x00-\x1f\x7f]/g, ' ').slice(0, LIMITS.subject) || '[redacted]';
  const body = scrub(envelope.body ?? '').replace(/\u0000/g, '');
  const thread = scrub(envelope.thread ?? '').replace(/\s+/g, '-').slice(0, 128) || 'general';
  const refs = Array.isArray(envelope.refs)
    ? envelope.refs.map((r) => scrub(r).replace(/\s+/g, '').slice(0, 2048)).filter(Boolean)
    : [];
  const protocol_fields = envelope.protocol_fields !== undefined ? redact(envelope.protocol_fields) : undefined;
  if (
    subject === envelope.subject
    && body === envelope.body
    && thread === envelope.thread
    && refs.length === (envelope.refs?.length ?? 0)
    && refs.every((r, i) => r === envelope.refs[i])
    && protocol_fields === undefined
  ) {
    return envelope;
  }
  return createEnvelope({
    ...envelope,
    subject,
    body,
    thread,
    refs,
    ...(protocol_fields !== undefined ? { protocol_fields } : {}),
  });
}

/**
 * Return a non-mutating copy of a canonical backbone event with all user-controlled fields scrubbed.
 * Optional `scrubber` (e.g. additive `SecretScrubber`) layers extra rules on top of baseline scrubbing.
 */
export function scrubEvent(event, scrubber = null) {
  if (!event || typeof event !== 'object') return event;
  const scrub = scrubber && typeof scrubber.scrubText === 'function'
    ? (v) => scrubber.scrubText(v)
    : scrubText;
  const redact = scrubber && typeof scrubber.redactDeep === 'function'
    ? (v) => scrubber.redactDeep(v)
    : redactDeep;
  if (event.kind === 'post' && event.envelope) {
    return {
      ...event,
      envelope: scrubEnvelope(event.envelope, scrubber),
      ...(Array.isArray(event.targets) ? { targets: [...event.targets] } : {}),
    };
  }
  if (event.kind === 'create' && event.room) {
    return {
      ...event,
      room: {
        ...event.room,
        ...(typeof event.room.purpose === 'string' ? { purpose: scrub(event.room.purpose) } : {}),
        ...(typeof event.room.subject === 'string' ? { subject: scrub(event.room.subject) } : {}),
        ...(Array.isArray(event.room.refs)
          ? { refs: event.room.refs.map((r) => (typeof r === 'string' ? scrub(r) : r)) }
          : {}),
      },
    };
  }
  if (event.kind === 'update' && isPlainObject(event.changes)) {
    return {
      ...event,
      changes: {
        ...redact(event.changes),
        ...(typeof event.changes.purpose === 'string' ? { purpose: scrub(event.changes.purpose) } : {}),
        ...(typeof event.changes.subject === 'string' ? { subject: scrub(event.changes.subject) } : {}),
        ...(Array.isArray(event.changes.refs)
          ? { refs: event.changes.refs.map((r) => (typeof r === 'string' ? scrub(r) : r)) }
          : {}),
      },
    };
  }
  return redact(event);
}

/**
 * BackboneExtension (GoF Strategy / EIP Channel Adapter / Wire Tap / Messaging Bridge).
 *
 * External messaging systems and UI/audit enhancers attach to the canonical NATS JetStream
 * backbone as extensions rather than competing primary routers. Subclasses declare their
 * capability flags and implement lifecycle + event replication/tap/bridge hooks.
 */
export class BackboneExtension {
  constructor({ name, type = 'custom', mode = 'replicate', rooms = null, markers = null, enabled = true } = {}) {
    if (typeof name !== 'string' || !ADAPTER_NAME_RE.test(name)) {
      throw new BusError('bad_extension', `extension name "${String(name)}" must match ${ADAPTER_NAME_RE}`);
    }
    if (!EXTENSION_MODES.includes(mode)) {
      throw new BusError('bad_extension', `extension "${name}" has invalid mode "${mode}" (expected: ${EXTENSION_MODES.join(', ')})`);
    }
    this.name = name;
    this.type = type;
    this.mode = mode;
    this.rooms = rooms ? [...rooms] : null;
    this.markers = markers ? markers.map((m) => String(m).toUpperCase()) : null;
    this.enabled = enabled !== false;
    this.started = false;
  }

  /**
   * Required capability descriptor: { replicate, ingest, rooms, tap, ui_enhance }.
   */
  capabilities() {
    throw new BusError('bad_extension', `${this.constructor.name} must implement capabilities()`);
  }

  /** Initialize resources when attached to ExtensionHost. */
  async start(_ctx = {}) {
    this.started = true;
  }

  /**
   * Handle one canonical backbone event (`post`, `create`, `update`, `members`, `archive`, `protocol`, `binding`, `runtime`).
   */
  async onEvent(_event, _ctx = {}) {
    throw new BusError('bad_extension', `${this.constructor.name} must implement onEvent(event, ctx)`);
  }

  /**
   * Optional batch delivery hook. Subclasses that override `onBatch` receive contiguous
   * prepared events in a single call from `ExtensionHost` when multiple deliverable events arrive.
   */
  async onBatch(events, ctx = {}) {
    if (!Array.isArray(events)) {
      throw new BusError('bad_extension', `${this.constructor.name}.onBatch expects an array of events`);
    }
    let delivered = 0;
    for (const event of events) {
      await this.onEvent(event, ctx);
      delivered++;
    }
    return { delivered };
  }

  /**
   * Optional inbound polling hook for `bridge` extensions (`capabilities().ingest === true`).
   * May return either an array of `{ envelope, raw?, cursor?, cursorKey?, sender_kind? }` items
   * or a transactional batch `{ items, cursor?, cursorKey?, cursors? }` whose cursor(s) are
   * committed by `ExtensionHost` only after all items succeed.
   */
  async pollInbound(_ctx = {}) {
    return [];
  }

  /**
   * Optional two-phase inbound commit hook invoked after `ExtensionHost` successfully
   * publishes/handles polled or pushed inbound items.
   */
  async ackInbound(_items, _ctx = {}) {}

  /**
   * Optional inbound negative-acknowledgement hook invoked when an inbound item is rejected
   * or fails to publish onto the backbone.
   */
  async nackInbound(_item, _err, _ctx = {}) {}

  /** Optional lifecycle hook invoked when `ExtensionHost.pause()` pauses this extension. */
  async onPause(_ctx = {}) {}

  /** Optional lifecycle hook invoked when `ExtensionHost.resume()` resumes this extension. */
  async onResume(_ctx = {}) {}

  /** Release sockets, timers, and file handles cleanly. */
  async stop() {
    this.started = false;
  }

  /** Lightweight liveness probe for `extension status` and `ExtensionHost.health()`. */
  async health() {
    return { ok: true, mode: this.mode, capabilities: checkExtensionCapabilities(this.capabilities(), this.name) };
  }

  /** Loop-prevention check: true when this extension already processed the envelope. */
  shouldSkipLoop(envelope) {
    return hasVia(envelope, this.name);
  }

  /** Stamp this extension's name into `envelope.via` (non-mutating, frozen). */
  stampEnvelope(envelope) {
    return stampVia(envelope, this.name);
  }
}

/**
 * Verify that `ext` is a well-formed BackboneExtension implementing required contract methods.
 */
export function checkExtension(ext) {
  const who = ext?.name ?? ext?.constructor?.name ?? 'extension';
  if (!(ext instanceof BackboneExtension)) {
    throw new BusError('bad_extension', `${who} must extend BackboneExtension`);
  }
  const caps = checkExtensionCapabilities(ext.capabilities(), who);
  if (typeof ext.onEvent !== 'function' || ext.onEvent === BackboneExtension.prototype.onEvent) {
    throw new BusError('bad_extension', `${who} must implement onEvent(event, ctx)`);
  }
  if (ext.mode === 'tap' && !caps.tap) {
    throw new BusError('bad_extension', `${who} is in tap mode but capabilities().tap is false`);
  }
  if (ext.mode === 'replicate' && !caps.replicate) {
    throw new BusError('bad_extension', `${who} is in replicate mode but capabilities().replicate is false`);
  }
  if (ext.mode === 'bridge' && (!caps.replicate || !caps.ingest)) {
    throw new BusError('bad_extension', `${who} is in bridge mode and must support replicate and ingest`);
  }
  if (caps.ingest && ext.pollInbound === BackboneExtension.prototype.pollInbound) {
    throw new BusError('bad_extension', `${who} advertises ingest capability and must implement pollInbound(ctx)`);
  }
  return ext;
}

/** Return true if `ext` overrides `BackboneExtension.prototype.onBatch`. */
export function hasCustomBatch(ext) {
  return Boolean(
    ext
    && typeof ext.onBatch === 'function'
    && ext.onBatch !== BackboneExtension.prototype.onBatch,
  );
}

/**
 * ExtensionStore SPI (GoF Strategy / Command-Memento State Persistence).
 *
 * Persists per-extension durable sequence checkpoints, pause kill-switch flags,
 * inbound deduplication IDs, and per-extension Dead Letter Queue (DLQ) entries.
 */
export class ExtensionStore {
  #missing(method) {
    throw new BusError('bad_store', `${this.constructor.name} does not implement ${method}`);
  }

  async getCheckpoint(_name) {
    return this.#missing('getCheckpoint');
  }

  async setCheckpoint(_name, _patch = {}) {
    return this.#missing('setCheckpoint');
  }

  async isPaused(_name) {
    return this.#missing('isPaused');
  }

  async setPaused(_name, _on) {
    return this.#missing('setPaused');
  }

  async hasInboundSeen(_name, _id) {
    return this.#missing('hasInboundSeen');
  }

  async markInboundSeen(_name, _id) {
    return this.#missing('markInboundSeen');
  }

  async addDeadLetter(_name, _entry) {
    return this.#missing('addDeadLetter');
  }

  async listDeadLetters(_name, _opts = {}) {
    return this.#missing('listDeadLetters');
  }

  async removeDeadLetter(_name, _idOrSeq) {
    return this.#missing('removeDeadLetter');
  }

  async clearDeadLetters(_name) {
    return this.#missing('clearDeadLetters');
  }

  async health() {
    return { ok: true };
  }

  async close() {}
}

/**
 * Normalize and secret-scrub a Dead Letter Queue (DLQ) entry for durable storage.
 */
export function normalizeDeadLetter(name, entry = {}, scrubber = null) {
  if (typeof name !== 'string' || !ADAPTER_NAME_RE.test(name)) {
    throw new BusError('bad_extension', `bad extension name "${String(name)}"`);
  }
  const scrub = scrubber && typeof scrubber.scrubText === 'function'
    ? (v) => scrubber.scrubText(v)
    : scrubText;
  const redact = scrubber && typeof scrubber.redactDeep === 'function'
    ? (v) => scrubber.redactDeep(v)
    : redactDeep;
  const rawEvent = entry?.event ?? null;
  const cleanEvent = rawEvent && typeof rawEvent === 'object' ? scrubEvent(rawEvent, scrubber) : null;
  const seqCandidate = entry?.seq ?? cleanEvent?.seq ?? null;
  const seq = Number.isSafeInteger(seqCandidate) && seqCandidate >= 0 ? seqCandidate : null;
  const id = typeof entry?.id === 'string' && entry.id.trim()
    ? entry.id.trim()
    : (seq !== null ? `seq-${seq}` : `dlq-${crypto.randomUUID()}`);
  const err = entry?.error;
  const info = err && typeof err === 'object' ? classifyError(err) : classifyError(null);
  const cleanError = {
    code: typeof err?.code === 'string' && err.code ? err.code : info.code,
    category: typeof err?.category === 'string' && err.category ? err.category : info.category,
    retryable: typeof err?.retryable === 'boolean' ? err.retryable : isRetryableError(err),
    message: scrub(err?.message ?? (typeof err === 'string' ? err : 'extension error')),
  };
  const attempts = Number.isInteger(entry?.attempts) && entry.attempts > 0 ? entry.attempts : 1;
  const at = typeof entry?.at === 'string' && entry.at ? entry.at : new Date().toISOString();
  return redact({
    id,
    extension: name,
    seq,
    event: cleanEvent,
    error: cleanError,
    at,
    attempts,
  });
}

/** Return true when a stored DLQ record matches `idOrSeq` (by id string or seq number). */
export function matchesDeadLetterKey(record, idOrSeq) {
  if (!record || idOrSeq === undefined || idOrSeq === null) return false;
  if (record.id === String(idOrSeq)) return true;
  if (record.seq !== null && record.seq !== undefined && String(record.seq) === String(idOrSeq)) return true;
  return false;
}

/**
 * Validate that `store` implements the required ExtensionStore SPI contract.
 */
export function checkExtensionStore(store, { requireSubclass = false } = {}) {
  const who = store?.constructor?.name ?? 'extension store';
  if (!store || typeof store !== 'object' || Array.isArray(store)) {
    throw new BusError('bad_store', 'extension store must be an object');
  }
  if (requireSubclass && !(store instanceof ExtensionStore)) {
    throw new BusError('bad_store', `${who} does not extend ExtensionStore`);
  }
  const missing = EXTENSION_STORE_METHODS.filter(
    (m) => typeof store[m] !== 'function' || store[m] === ExtensionStore.prototype[m],
  );
  if (missing.length) {
    throw new BusError('bad_store', `${who} does not implement ${missing.join(', ')}`);
  }
  const invalidOptional = EXTENSION_STORE_OPTIONAL_METHODS.filter(
    (m) => store[m] !== undefined && typeof store[m] !== 'function',
  );
  if (invalidOptional.length) {
    throw new BusError('bad_store', `${who} has non-function optional members: ${invalidOptional.join(', ')}`);
  }
  return store;
}
