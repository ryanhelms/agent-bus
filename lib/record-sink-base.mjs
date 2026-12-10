import { BusError } from './errors.mjs';

/**
 * RecordSinkBase (GoF Strategy / EIP Claim Check Queue SPI).
 *
 * Unifies filesystem (`RecordSink`) and JetStream KV (`KVRecordSink`) record queues
 * behind a single async-compatible contract. Implementations may return values
 * synchronously or as Promises; callers always `await` results.
 */

export const RECORD_SINK_METHODS = Object.freeze([
  'target',
  'write',
  'list',
  'get',
  'claim',
  'next',
  'done',
  'skip',
  'fail',
]);

export const RECORD_SINK_OPTIONAL_METHODS = Object.freeze([
  'unresolvedIds',
  'health',
  'close',
]);

export class RecordSinkBase {
  #missing(method) {
    throw new BusError('bad_store', `${this.constructor.name} does not implement ${method}`);
  }

  target(_env) {
    return this.#missing('target');
  }

  async write(_env) {
    return this.#missing('write');
  }

  async list(_state) {
    return this.#missing('list');
  }

  async get(_id) {
    return this.#missing('get');
  }

  async claim(_opts) {
    return this.#missing('claim');
  }

  async next() {
    return this.#missing('next');
  }

  async done(_id, _opts) {
    return this.#missing('done');
  }

  async skip(_id, _reason, _lease) {
    return this.#missing('skip');
  }

  async fail(_id, _reason, _lease) {
    return this.#missing('fail');
  }

  async health() {
    return { ok: true };
  }

  async close() {}
}

/**
 * Validate that `sink` implements the RecordSink SPI contract.
 * Accepts both `RecordSinkBase` subclasses and duck-typed implementations
 * (such as `RecordSink` and `KVRecordSink`), while rejecting unoverridden base stubs.
 */
export function checkRecordSink(sink, { requireSubclass = false } = {}) {
  const who = sink?.constructor?.name ?? 'record sink';
  if (!sink || typeof sink !== 'object' || Array.isArray(sink)) {
    throw new BusError('bad_store', 'record sink must be an object');
  }
  if (requireSubclass && !(sink instanceof RecordSinkBase)) {
    throw new BusError('bad_store', `${who} does not extend RecordSinkBase`);
  }
  const missing = RECORD_SINK_METHODS.filter(
    (m) => typeof sink[m] !== 'function' || sink[m] === RecordSinkBase.prototype[m],
  );
  if (missing.length) {
    throw new BusError('bad_store', `${who} does not implement ${missing.join(', ')}`);
  }
  const invalidOptional = RECORD_SINK_OPTIONAL_METHODS.filter(
    (m) => sink[m] !== undefined && typeof sink[m] !== 'function',
  );
  if (invalidOptional.length) {
    throw new BusError('bad_store', `${who} has non-function optional members: ${invalidOptional.join(', ')}`);
  }
  return sink;
}
