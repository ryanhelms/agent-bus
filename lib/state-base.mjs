import { BusError } from './errors.mjs';
export {
  RECORD_SINK_METHODS,
  RECORD_SINK_OPTIONAL_METHODS,
  RecordSinkBase,
  checkRecordSink,
} from './record-sink-base.mjs';

/**
 * StateStore (GoF Strategy / EIP Idempotent Receiver & Memento State SPI).
 *
 * Unifies filesystem (`FileState`) and JetStream KV (`KVState`) mailbox state
 * backends behind one async-compatible contract. Implementations may return values
 * synchronously or as Promises; callers always `await` results.
 */

export const STATE_STORE_METHODS = Object.freeze([
  'floor',
  'setFloor',
  'advanceFloor',
  'rejection',
  'isHandled',
  'markHandled',
  'handledHow',
  'isAnnounced',
  'markAnnounced',
  'claimAnnouncements',
  'isReceipted',
  'markReceipted',
  'isTimedOut',
  'markTimedOut',
  'notificationLock',
  'once',
  'isPaused',
  'setPaused',
  'pausedList',
  'getRoom',
  'putRoom',
  'mergeRoom',
  'listRooms',
  'touchRoom',
  'lastActivity',
  'outbox',
  'queueAck',
  'pendingAcks',
  'removeAck',
  'hasEnrollPending',
]);

export const STATE_STORE_OPTIONAL_METHODS = Object.freeze([
  'compact',
  'health',
  'close',
]);

export class StateStore {
  #missing(method) {
    throw new BusError('bad_store', `${this.constructor.name} does not implement ${method}`);
  }

  async floor(_agent, _adapter) {
    return this.#missing('floor');
  }

  async setFloor(_agent, _adapter, _cursor) {
    return this.#missing('setFloor');
  }

  async advanceFloor(_agent, _adapter, _expected, _cursor) {
    return this.#missing('advanceFloor');
  }

  async rejection(_agent, _adapter, _cursor, _reason) {
    return this.#missing('rejection');
  }

  async isHandled(_agent, _id) {
    return this.#missing('isHandled');
  }

  async markHandled(_agent, _id, _how) {
    return this.#missing('markHandled');
  }

  async handledHow(_agent, _id) {
    return this.#missing('handledHow');
  }

  async isAnnounced(_agent, _id) {
    return this.#missing('isAnnounced');
  }

  async markAnnounced(_agent, _id) {
    return this.#missing('markAnnounced');
  }

  async claimAnnouncements(_agent, _candidates, _limit) {
    return this.#missing('claimAnnouncements');
  }

  async isReceipted(_agent, _id) {
    return this.#missing('isReceipted');
  }

  async markReceipted(_agent, _id) {
    return this.#missing('markReceipted');
  }

  async isTimedOut(_agent, _id) {
    return this.#missing('isTimedOut');
  }

  async markTimedOut(_agent, _id) {
    return this.#missing('markTimedOut');
  }

  async notificationLock(_agent, _kind, _id, _fn) {
    return this.#missing('notificationLock');
  }

  async once(_key) {
    return this.#missing('once');
  }

  async isPaused(_adapter) {
    return this.#missing('isPaused');
  }

  async setPaused(_adapter, _on) {
    return this.#missing('setPaused');
  }

  async pausedList() {
    return this.#missing('pausedList');
  }

  async getRoom(_name) {
    return this.#missing('getRoom');
  }

  async putRoom(_room) {
    return this.#missing('putRoom');
  }

  async mergeRoom(_room) {
    return this.#missing('mergeRoom');
  }

  async listRooms(_opts) {
    return this.#missing('listRooms');
  }

  async touchRoom(_name, _iso) {
    return this.#missing('touchRoom');
  }

  async lastActivity(_name) {
    return this.#missing('lastActivity');
  }

  outbox(_agent) {
    return this.#missing('outbox');
  }

  async queueAck(_agent, _id, _input) {
    return this.#missing('queueAck');
  }

  async pendingAcks(_agent) {
    return this.#missing('pendingAcks');
  }

  async removeAck(_agent, _id) {
    return this.#missing('removeAck');
  }

  async hasEnrollPending(_agent) {
    return this.#missing('hasEnrollPending');
  }

  async health() {
    return { ok: true };
  }

  async close() {}
}

/**
 * Validate that `store` implements the StateStore SPI contract.
 * Accepts both `StateStore` subclasses and duck-typed implementations
 * (such as `FileState` and `KVState`), while rejecting unoverridden base stubs.
 */
export function checkStateStore(store, { requireSubclass = false } = {}) {
  const who = store?.constructor?.name ?? 'state store';
  if (!store || typeof store !== 'object' || Array.isArray(store)) {
    throw new BusError('bad_store', 'state store must be an object');
  }
  if (requireSubclass && !(store instanceof StateStore)) {
    throw new BusError('bad_store', `${who} does not extend StateStore`);
  }
  const missing = STATE_STORE_METHODS.filter(
    (m) => typeof store[m] !== 'function' || store[m] === StateStore.prototype[m],
  );
  if (missing.length) {
    throw new BusError('bad_store', `${who} does not implement ${missing.join(', ')}`);
  }
  const invalidOptional = STATE_STORE_OPTIONAL_METHODS.filter(
    (m) => store[m] !== undefined && typeof store[m] !== 'function',
  );
  if (invalidOptional.length) {
    throw new BusError('bad_store', `${who} has non-function optional members: ${invalidOptional.join(', ')}`);
  }
  return store;
}
