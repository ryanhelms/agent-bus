// The JSON/revision contract isolates mailbox logic from the NATS transport. Each
// mutation of a logical item advances exactly one server-checked revision.
import crypto from 'node:crypto';
import { BusError } from './errors.mjs';
import { sleep } from './util.mjs';

export const digest = value => crypto.createHash('sha256').update(value).digest('hex');
const race = err => [err?.code, err?.api_error?.err_code, err?.cause?.api_error?.err_code, err?.err_code]
  .some(code => Number(code) === 10071 || Number(code) === 10164) || /wrong last (?:sequence|revision)/i.test(err?.message ?? '');

// Inspect only the named bucket. KV.keys() needs permission to create a push
// consumer; runtime mailbox principals do not need consumer administration.
export async function* bucketKeys(client, bucket, prefix) {
  const base = '$KV.' + bucket + '.', filter = base + prefix + '.>';
  for (let offset = 0; ; ) {
    const reply = await client.nc.request('$JS.API.STREAM.INFO.KV_' + bucket,
      Buffer.from(JSON.stringify({subjects_filter: filter, offset})), {timeout: 5000});
    const info = reply.json();
    if (info.error) throw new BusError('mailbox_list', 'could not read mailbox key inventory');
    const subjects = Object.keys(info.state?.subjects ?? {});
    for (const subject of subjects) if (subject.startsWith(base + prefix + '.')) yield subject.slice(base.length);
    offset += subjects.length;
    if (!subjects.length || offset >= (info.total ?? subjects.length)) return;
  }
}

export class KVRows {
  constructor(open, readOnly = false, keys, prefix='') { this.open = open; this.readOnly = readOnly; this.keys = keys; this.prefix = prefix; }

  async row(key) {
    const entry = await (await this.open()).get(this.prefix+key);
    if (!entry || entry.operation === 'DEL' || entry.operation === 'PURGE') return {rev: 0, value: null};
    return {rev: entry.revision, value: JSON.parse(Buffer.from(entry.value).toString('utf8'))};
  }

  async cas(key, rev, value) {
    if (this.readOnly) throw new BusError('read_only', 'mailbox storage is open for reading only');
    const kv = await this.open(), bytes = Buffer.from(JSON.stringify(value));
    try {
      return rev ? await kv.update(this.prefix+key, bytes, rev) : await kv.create(this.prefix+key, bytes);
    } catch (err) { if (race(err)) return null; throw err; }
  }

  async change(key, decide) {
    for (let attempt = 0; attempt < 64; attempt++) {
      const row = await this.row(key), next = decide(row.value);
      if (!Object.hasOwn(next, 'value') || await this.cas(key, row.rev, next.value)) return next.result;
    }
    throw new BusError('busy', 'mailbox item changed too often; retry');
  }

  async list(prefix) {
    const rows = [];
    prefix=this.prefix+prefix;
    const keys = this.keys ? await this.keys(prefix) : await (await this.open()).keys(prefix + '.>');
    for await (const key of keys) {
      const {value} = await this.row(key.slice(this.prefix.length));
      if (value !== null) rows.push(value);
    }
    return rows;
  }

  value(key) { return this.row(key).then(row => row.value); }
  set(key, value) { return this.change(key, () => ({value})); }
  once(key, value) { return this.change(key, old => old === null ? {value, result: true} : {result: false}); }

  // Fence the journal and lock in the same key. A crashed owner leaves its durable
  // journal; after expiry a replacement can claim it. A stale owner cannot save.
  async leased(key, fn) {
    const owner = crypto.randomUUID(), ttl = 30000, deadline = Date.now() + 60000;
    let rev, data;
    while (true) {
      const row = await this.row(key);
      if (!row.value?.owner || row.value.until <= Date.now()) {
        data = row.value?.data ?? null;
        rev = await this.cas(key, row.rev, {owner, until: Date.now() + ttl, data});
        if (rev) break;
      }
      if (Date.now() >= deadline) throw new BusError('busy', 'another mailbox worker holds this item');
      await sleep(35 + Math.random() * 50);
    }
    let writes = Promise.resolve();
    const persist = (renew, value) => {
      writes = writes.then(async () => {
        if (value !== undefined) data = value;
        const active = renew ? {owner, until: Date.now() + ttl, data} : {data};
        const next = await this.cas(key, rev, active);
        if (next === null) throw new BusError('stale_lease', 'another mailbox worker took this item');
        rev = next;
      });
      return writes;
    };
    const heartbeat = setInterval(() => { persist(true).catch(() => {}); }, ttl / 3);
    heartbeat.unref();
    try {
      return await fn(structuredClone(data), value => persist(true, structuredClone(value)));
    } finally {
      clearInterval(heartbeat);
      await persist(false);
    }
  }
}
