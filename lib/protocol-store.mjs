import { BusError } from './errors.mjs';

/**
 * The storage contract behind the signed protocol registry (protocol-registry.mjs).
 *
 * The registry owns every rule about signing, chain checks, rollback and receipts. A store
 * only keeps opaque JSON records under keys and offers two atomic operations, so each backend
 * stays small. A store is untrusted: the registry verifies every record it reads.
 *
 * Keys (PROTOCOL_KEY):
 *   versions.<12 digits>                 one signed activation per sequence
 *   stages.<12 digits>[-<attempt>]       one staged activation per sequence (and supersede attempts)
 *   aborts.<12 digits>[-<attempt>]       signed abort record superseding a stuck stage
 *   receipts.<64 hex>.<12 digits>        the receipts one session wrote for one sequence
 *
 * Methods:
 *   read(key)                  -> the stored value, or null when the key is absent. For a
 *                                 receipts key, the newest generation.
 *   create(key, value)         -> true when it stored `value`; false when the key already
 *                                 existed. Atomic: of several concurrent creates, one wins.
 *                                 This is how two publishers cannot both replace a revision.
 *   receipt(key, value, keep)  -> appends a new generation of a receipts key unless
 *                                 keep(newest, value) is true, and returns what is now newest.
 *                                 Retries on a concurrent change and throws 'protocol_busy'
 *                                 when it cannot settle.
 *   receiptKeys()              -> every receipts key present.
 *   subscribe(wake)            -> a function that stops it. Calls wake() after a new
 *                                 version is written. A wake is a hint: the reader re-reads.
 *   close()                    -> release connections. Optional; the base class does nothing.
 *
 * Every method rejects a key outside PROTOCOL_KEY with 'protocol_invalid' and a value over
 * PROTOCOL_RECORD_LIMIT bytes with 'protocol_too_large'.
 */

export const PROTOCOL_KEY = /^(?:(?:versions|stages|aborts)\.\d{12}(?:-\d{1,4})?|receipts\.[a-f0-9]{64}\.\d{12})$/;
export const PROTOCOL_RECORD_LIMIT = 960 * 1024;
export const STORE_METHODS = Object.freeze(['read', 'create', 'receipt', 'receiptKeys', 'subscribe']);

export function checkProtocolKey(key) {
  if (typeof key !== 'string' || !PROTOCOL_KEY.test(key)) {
    throw new BusError('protocol_invalid', 'Invalid protocol storage key');
  }
  return key;
}

/** Serializes a record, refusing one over the size limit. */
export function protocolRecordBytes(value) {
  const bytes = Buffer.from(JSON.stringify(value));
  if (bytes.length > PROTOCOL_RECORD_LIMIT) {
    throw new BusError('protocol_too_large', 'Signed protocol record exceeds the registry limit');
  }
  return bytes;
}

export class ProtocolStore {
  /** The name this backend has in `protocol.registry.type`. */
  get type() {
    throw new BusError('bad_store', this.constructor.name + ' does not name its type');
  }
  async read() {
    return this.#missing('read');
  }
  async create() {
    return this.#missing('create');
  }
  async receipt() {
    return this.#missing('receipt');
  }
  async receiptKeys() {
    return this.#missing('receiptKeys');
  }
  async subscribe() {
    return this.#missing('subscribe');
  }
  async close() {}
  #missing(method) {
    throw new BusError('bad_store', this.constructor.name + ' does not implement ' + method);
  }
}

/** Throws BusError 'bad_store' unless the store itself (not the base class) implements the contract. Returns it. */
export function checkProtocolStore(store) {
  const who = store?.constructor?.name ?? 'store';
  if (!(store instanceof ProtocolStore)) {
    throw new BusError('bad_store', who + ' does not extend ProtocolStore');
  }
  const missing = STORE_METHODS.filter((m) => typeof store[m] !== 'function' || store[m] === ProtocolStore.prototype[m]);
  if (missing.length) {
    throw new BusError('bad_store', who + ' does not implement ' + missing.join(', '));
  }
  try {
    if (typeof store.type !== 'string' || !store.type) throw 0;
  } catch {
    throw new BusError('bad_store', who + ' does not name its type');
  }
  return store;
}
