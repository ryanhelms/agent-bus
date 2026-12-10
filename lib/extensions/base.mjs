import { ADAPTER_NAME_RE, AGENT_RE, LIMITS, createEnvelope } from '../envelope.mjs';
import { BusError } from '../errors.mjs';
import { redactDeep, scrubText } from '../secrets.mjs';
import { isPlainObject } from '../util.mjs';

export const EXTENSION_MODES = Object.freeze(['replicate', 'bridge', 'tap']);
export const EXTENSION_CAPABILITY_KEYS = Object.freeze(['replicate', 'ingest', 'rooms', 'tap', 'ui_enhance']);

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
 */
export function scrubEnvelope(envelope) {
  if (!envelope || typeof envelope !== 'object') return envelope;
  const subject = scrubText(envelope.subject ?? '').replace(/[\x00-\x1f\x7f]/g, ' ').slice(0, LIMITS.subject) || '[redacted]';
  const body = scrubText(envelope.body ?? '').replace(/\u0000/g, '');
  const thread = scrubText(envelope.thread ?? '').replace(/\s+/g, '-').slice(0, 128) || 'general';
  const refs = Array.isArray(envelope.refs)
    ? envelope.refs.map((r) => scrubText(r).replace(/\s+/g, '').slice(0, 2048)).filter(Boolean)
    : [];
  const protocol_fields = envelope.protocol_fields !== undefined ? redactDeep(envelope.protocol_fields) : undefined;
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
 */
export function scrubEvent(event) {
  if (!event || typeof event !== 'object') return event;
  if (event.kind === 'post' && event.envelope) {
    return {
      ...event,
      envelope: scrubEnvelope(event.envelope),
      ...(Array.isArray(event.targets) ? { targets: [...event.targets] } : {}),
    };
  }
  if (event.kind === 'create' && event.room) {
    return {
      ...event,
      room: {
        ...event.room,
        ...(typeof event.room.purpose === 'string' ? { purpose: scrubText(event.room.purpose) } : {}),
        ...(typeof event.room.subject === 'string' ? { subject: scrubText(event.room.subject) } : {}),
        ...(Array.isArray(event.room.refs)
          ? { refs: event.room.refs.map((r) => (typeof r === 'string' ? scrubText(r) : r)) }
          : {}),
      },
    };
  }
  if (event.kind === 'update' && isPlainObject(event.changes)) {
    return {
      ...event,
      changes: {
        ...redactDeep(event.changes),
        ...(typeof event.changes.purpose === 'string' ? { purpose: scrubText(event.changes.purpose) } : {}),
        ...(typeof event.changes.subject === 'string' ? { subject: scrubText(event.changes.subject) } : {}),
        ...(Array.isArray(event.changes.refs)
          ? { refs: event.changes.refs.map((r) => (typeof r === 'string' ? scrubText(r) : r)) }
          : {}),
      },
    };
  }
  return redactDeep(event);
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
   * Handle one canonical backbone event (`post`, `create`, `members`, `archive`, `protocol`, `binding`).
   */
  async onEvent(_event, _ctx = {}) {
    throw new BusError('bad_extension', `${this.constructor.name} must implement onEvent(event, ctx)`);
  }

  /**
   * Optional inbound polling hook for `bridge` extensions (`capabilities().ingest === true`).
   * Returns an array of `{ envelope, raw?, cursor? }` items to ingest onto the backbone.
   */
  async pollInbound(_ctx = {}) {
    return [];
  }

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
