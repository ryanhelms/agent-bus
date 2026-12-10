import crypto from 'node:crypto';
import { BusError } from './errors.mjs';
import { redactDeep } from './secrets.mjs';
import { dropUnsafeKeys, globMatch, isPlainObject } from './util.mjs';

export const EVENT_SCHEMA = 1;

export const EVENT_TIERS = Object.freeze({
  BACKBONE: 'backbone',
  RUNTIME: 'runtime',
});

export const SECURITY_EVENT_TYPES = Object.freeze(
  new Set([
    'protocol.rewind_detected',
    'identity.takeover',
    'enroll.refused',
    'enroll.revoked',
    'message.secret_blocked',
    'message.rejected',
  ]),
);

const EVENT_TYPE_RE = /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/;
const ISO_TS_RE = /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2}))?$/;
const VALID_TIERS = new Set(Object.values(EVENT_TIERS));
const TRUSTED_EVENTS = new WeakSet();

function fail(message) {
  throw new BusError('bad_event', message);
}

function cloneSafe(value, seen = new WeakSet()) {
  if (value === null || typeof value !== 'object') return value;
  if (seen.has(value)) return '[circular]';
  seen.add(value);
  if (Array.isArray(value)) return value.map((item) => cloneSafe(item, seen));
  if (value instanceof Date) return value.toISOString();
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    out[k] = cloneSafe(v, seen);
  }
  return out;
}

function deepFreeze(value, seen = new WeakSet()) {
  if (value === null || typeof value !== 'object' || seen.has(value)) return value;
  seen.add(value);
  if (Array.isArray(value)) {
    for (const item of value) deepFreeze(item, seen);
  } else {
    for (const v of Object.values(value)) deepFreeze(v, seen);
  }
  return Object.freeze(value);
}

function validateCoreFields({ type, tier, source, actor, seq, id, ts }) {
  if (typeof type !== 'string' || !EVENT_TYPE_RE.test(type)) {
    fail(`Event type "${String(type)}" must match ${EVENT_TYPE_RE}`);
  }
  if (typeof tier !== 'string' || !VALID_TIERS.has(tier)) {
    fail(`Event tier "${String(tier)}" must be "backbone" or "runtime"`);
  }
  if (typeof source !== 'string' || !source.trim()) {
    fail('Event source must be a non-empty string');
  }
  if (actor !== null && actor !== undefined && (typeof actor !== 'string' || !actor.trim())) {
    fail('Event actor must be null or a non-empty string');
  }
  if (seq !== null && seq !== undefined && (!Number.isSafeInteger(seq) || seq < 0)) {
    fail('Event seq must be null or a non-negative safe integer');
  }
  if (id !== undefined && (typeof id !== 'string' || !id.trim())) {
    fail('Event id must be a non-empty string');
  }
  if (ts !== undefined && (typeof ts !== 'string' || !ISO_TS_RE.test(ts) || !Number.isFinite(Date.parse(ts)))) {
    fail('Event ts must be a valid ISO timestamp string');
  }
}

/**
 * Create a deeply frozen, schema-validated, secret-scrubbed canonical BusEvent.
 */
export function createBusEvent({
  type,
  tier = EVENT_TIERS.RUNTIME,
  source,
  actor = null,
  seq = null,
  data = {},
  id,
  ts,
  scrub = true,
} = {}) {
  validateCoreFields({ type, tier, source, actor, seq, id, ts });
  if (data !== undefined && !isPlainObject(data)) {
    fail('Event data must be a plain object');
  }
  const cleanData = data ? dropUnsafeKeys(scrub ? redactDeep(data) : cloneSafe(data)) : {};
  const event = deepFreeze({
    schema: EVENT_SCHEMA,
    id: id ?? `evt-${crypto.randomUUID()}`,
    type,
    tier,
    ts: ts ?? new Date().toISOString(),
    source,
    actor: actor ?? null,
    seq: seq ?? null,
    data: cleanData,
  });
  TRUSTED_EVENTS.add(event);
  return event;
}

/**
 * Match a subscription pattern against a BusEvent or event type string.
 * Supports exact matches, `*` globs, and the virtual `security.*` alias.
 */
export function matchesEventPattern(pattern, event) {
  const type = typeof event === 'string' ? event : event?.type;
  if (typeof pattern !== 'string' || !pattern || typeof type !== 'string') return false;
  if (pattern === 'security.*' && SECURITY_EVENT_TYPES.has(type)) return true;
  return globMatch(pattern, type);
}

function isFrozenCanonicalEvent(candidate) {
  if (!candidate || typeof candidate !== 'object' || !Object.isFrozen(candidate)) return false;
  if (candidate.schema !== EVENT_SCHEMA) return false;
  if (TRUSTED_EVENTS.has(candidate)) return true;
  validateCoreFields(candidate);
  if (typeof candidate.id !== 'string' || !candidate.id.trim()) {
    fail('Frozen BusEvent must include a non-empty id');
  }
  if (typeof candidate.ts !== 'string' || !Number.isFinite(Date.parse(candidate.ts))) {
    fail('Frozen BusEvent must include a valid ts');
  }
  if (!isPlainObject(candidate.data)) {
    fail('Frozen BusEvent data must be a plain object');
  }
  return true;
}

/**
 * Canonical in-process Event Channel (GoF Observer + EIP Event Channel).
 * Delivers deeply frozen, secret-scrubbed BusEvents with glob and `security.*` routing,
 * strict listener fault isolation, and optional bounded ring-buffer history.
 */
export class BusEventBus {
  #listeners = [];
  #history = [];
  #maxHistory;
  #onError;

  constructor({ maxHistory = 0, onError = null } = {}) {
    if (!Number.isSafeInteger(maxHistory) || maxHistory < 0) {
      fail('maxHistory must be a non-negative integer');
    }
    if (onError !== null && onError !== undefined && typeof onError !== 'function') {
      fail('onError must be a function');
    }
    this.#maxHistory = maxHistory;
    this.#onError = onError ?? null;
  }

  #add(pattern, handler, once) {
    if (typeof pattern !== 'string' || !pattern.trim()) {
      fail('Subscription pattern must be a non-empty string');
    }
    if (typeof handler !== 'function') {
      fail('Subscription handler must be a function');
    }
    const entry = { pattern, handler, once, closed: false };
    this.#listeners.push(entry);
    return {
      close: () => {
        if (entry.closed) return;
        entry.closed = true;
        const idx = this.#listeners.indexOf(entry);
        if (idx >= 0) this.#listeners.splice(idx, 1);
      },
    };
  }

  #removeEntry(entry) {
    if (entry.closed) return;
    entry.closed = true;
    const idx = this.#listeners.indexOf(entry);
    if (idx >= 0) this.#listeners.splice(idx, 1);
  }

  #resolveEvent(eventOrSpec) {
    if (isFrozenCanonicalEvent(eventOrSpec)) return eventOrSpec;
    return createBusEvent(eventOrSpec);
  }

  #record(event) {
    if (this.#maxHistory <= 0) return;
    this.#history.push(event);
    if (this.#history.length > this.#maxHistory) {
      this.#history.splice(0, this.#history.length - this.#maxHistory);
    }
  }

  #reportError(info) {
    if (!this.#onError) return;
    try {
      this.#onError(info);
    } catch {
      // Never let an error observer break event dispatch or sibling listeners.
    }
  }

  /** Subscribe to events matching `pattern` (exact, `*` glob, or `security.*`). */
  on(pattern, handler) {
    return this.#add(pattern, handler, false);
  }

  /** Subscribe once to the first event matching `pattern`. */
  once(pattern, handler) {
    return this.#add(pattern, handler, true);
  }

  /** Unsubscribe matching `(pattern, handler)` listener(s). */
  off(pattern, handler) {
    for (let i = this.#listeners.length - 1; i >= 0; i--) {
      const entry = this.#listeners[i];
      if (entry.pattern === pattern && entry.handler === handler) {
        entry.closed = true;
        this.#listeners.splice(i, 1);
      }
    }
  }

  /** Synchronously dispatch an event with fault isolation across listeners. */
  emit(eventOrSpec) {
    const event = this.#resolveEvent(eventOrSpec);
    this.#record(event);
    const snapshot = this.#listeners.filter((entry) => matchesEventPattern(entry.pattern, event));
    for (const entry of snapshot) {
      if (entry.closed) continue;
      if (entry.once) this.#removeEntry(entry);
      try {
        const result = entry.handler(event);
        if (result && typeof result.then === 'function') {
          result.catch((error) => this.#reportError({ event, error, pattern: entry.pattern }));
        }
      } catch (error) {
        this.#reportError({ event, error, pattern: entry.pattern });
      }
    }
    return event;
  }

  /** Dispatch an event and await all matching listeners via Promise.allSettled. */
  async emitAsync(eventOrSpec) {
    const event = this.#resolveEvent(eventOrSpec);
    this.#record(event);
    const snapshot = this.#listeners.filter((entry) => matchesEventPattern(entry.pattern, event));
    const pending = [];
    for (const entry of snapshot) {
      if (entry.closed) continue;
      if (entry.once) this.#removeEntry(entry);
      const promise = (async () => entry.handler(event))();
      pending.push({ entry, promise });
    }
    const settled = await Promise.allSettled(pending.map((item) => item.promise));
    for (let i = 0; i < settled.length; i++) {
      if (settled[i].status === 'rejected') {
        this.#reportError({
          event,
          error: settled[i].reason,
          pattern: pending[i].entry.pattern,
        });
      }
    }
    return event;
  }

  /** Read buffered events (chronological order, filtered by optional pattern, since, limit). */
  history({ pattern, since, limit } = {}) {
    let items = this.#history.slice();
    if (since !== undefined && since !== null) {
      if (since instanceof Date) {
        const cutoff = since.getTime();
        items = items.filter((evt) => Date.parse(evt.ts) >= cutoff);
      } else if (typeof since === 'number') {
        items = items.filter((evt) => Date.parse(evt.ts) >= since);
      } else if (typeof since === 'string') {
        if (ISO_TS_RE.test(since) && Number.isFinite(Date.parse(since))) {
          const parsed = Date.parse(since);
          items = items.filter((evt) => Date.parse(evt.ts) >= parsed);
        } else {
          const idx = items.findIndex((evt) => evt.id === since);
          items = idx >= 0 ? items.slice(idx + 1) : [];
        }
      }
    }
    if (pattern) {
      items = items.filter((evt) => matchesEventPattern(pattern, evt));
    }
    if (limit !== undefined) {
      if (!Number.isSafeInteger(limit) || limit < 0) {
        fail('history limit must be a non-negative integer');
      }
      items = limit === 0 ? [] : items.slice(-limit);
    }
    return items;
  }

  /** Return count of active listeners (all, or registered for `pattern`). */
  listenerCount(pattern) {
    if (pattern === undefined) return this.#listeners.length;
    return this.#listeners.filter((entry) => entry.pattern === pattern).length;
  }

  /** Remove all listeners and clear buffered history. */
  clear() {
    for (const entry of this.#listeners) entry.closed = true;
    this.#listeners.length = 0;
    this.#history.length = 0;
  }
}
