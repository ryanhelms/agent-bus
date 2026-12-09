import { ProtocolStore, checkProtocolKey, protocolRecordBytes } from './protocol-store.mjs';

/** A protocol store held in memory, for tests. Instances sharing `state` see the same records. */
export class MemoryProtocolStore extends ProtocolStore {
  constructor({ state = { records: new Map(), generations: new Map(), wakers: new Set() } } = {}) {
    super();
    this.state = state;
  }

  get type() {
    return 'memory';
  }

  async read(key) {
    checkProtocolKey(key);
    if (key.startsWith('receipts.')) {
      return structuredClone(this.state.generations.get(key)?.at(-1) ?? null);
    }
    return structuredClone(this.state.records.get(key) ?? null);
  }

  async create(key, value) {
    checkProtocolKey(key);
    protocolRecordBytes(value);
    if (this.state.records.has(key)) return false;
    this.state.records.set(key, structuredClone(value));
    if (key.startsWith('versions.')) {
      for (const wake of this.state.wakers) queueMicrotask(wake);
    }
    return true;
  }

  async receipt(key, value, keep) {
    checkProtocolKey(key);
    protocolRecordBytes(value);
    const list = this.state.generations.get(key) ?? [];
    const old = list.at(-1);
    if (old && keep(structuredClone(old), value)) return structuredClone(old);
    this.state.generations.set(key, [...list, structuredClone(value)]);
    return value;
  }

  async receiptKeys() {
    return [...this.state.generations.keys()];
  }

  async subscribe(wake) {
    this.state.wakers.add(wake);
    return () => this.state.wakers.delete(wake);
  }
}
