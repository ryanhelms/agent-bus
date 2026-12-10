import fs from 'node:fs';
import path from 'node:path';
import { BusError } from '../errors.mjs';
import { redactDeep, scrubText } from '../secrets.mjs';
import { ensureDir } from '../util.mjs';
import { BackboneExtension, scrubEvent } from './base.mjs';

export const WIRETAP_KINDS = Object.freeze(['post', 'create', 'update', 'members', 'archive', 'protocol', 'binding', 'runtime']);

function projectEvent(event) {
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
  } else if (clean.kind === 'runtime') {
    record.id = clean.id ?? null;
    record.event_type = clean.event_type ?? clean.type ?? null;
    record.tier = clean.tier ?? 'runtime';
    record.actor = clean.actor ?? null;
    record.data = redactDeep(clean.data ?? {});
  } else {
    record.data = redactDeep(clean);
  }
  return record;
}

/**
 * WiretapExtension (EIP Wire Tap / GoF Observer).
 *
 * Read-only extension projecting secret-scrubbed canonical backbone events
 * (envelopes, room lifecycle, protocol barriers) to an NDJSON sink or callback
 * for companion UIs, audit trails, and enhancers without mutating backbone state.
 */
export class WiretapExtension extends BackboneExtension {
  #seen = new Set();

  constructor({
    name = 'wiretap',
    mode = 'tap',
    path: filePath = null,
    file = null,
    onRecord = null,
    onTap = null,
    include_kinds = null,
    includeKinds = null,
    max_events = 2000,
    maxEvents = null,
    rooms = null,
    markers = null,
    enabled = true,
  } = {}) {
    if (mode !== 'tap') {
      throw new BusError('bad_config', `wiretap extension "${name}" only supports mode "tap"`);
    }
    super({ name, type: 'wiretap', mode: 'tap', rooms, markers, enabled });
    this.sinkPath = filePath ?? file ?? null;
    this.onRecord = onRecord ?? onTap ?? null;
    const kinds = includeKinds ?? include_kinds;
    if (kinds !== null && kinds !== undefined) {
      if (!Array.isArray(kinds) || kinds.some((k) => !WIRETAP_KINDS.includes(k))) {
        throw new BusError('bad_config', `wiretap include_kinds must be a subset of ${WIRETAP_KINDS.join(', ')}`);
      }
      this.includeKinds = [...kinds];
    } else {
      this.includeKinds = null;
    }
    this.maxEvents = maxEvents ?? max_events ?? 2000;
    this.records = [];
    this.writtenCount = 0;
  }

  capabilities() {
    return {
      replicate: false,
      ingest: false,
      rooms: true,
      tap: true,
      ui_enhance: true,
    };
  }

  #dedupeKey(event) {
    if (event?.seq !== undefined && event?.seq !== null) return `seq:${event.seq}`;
    if (event?.kind === 'post' && event?.envelope?.id) return `post:${event.envelope.id}`;
    if (event?.kind === 'runtime' && event?.id) return `evt:${event.id}`;
    return null;
  }

  #remember(key) {
    if (!key) return;
    this.#seen.add(key);
    if (this.#seen.size > Math.max(4096, this.maxEvents * 2)) {
      this.#seen.delete(this.#seen.values().next().value);
    }
  }

  async start(ctx = {}) {
    if (this.sinkPath) {
      ensureDir(path.dirname(this.sinkPath), 0o700);
      if (fs.existsSync(this.sinkPath)) {
        const text = fs.readFileSync(this.sinkPath, 'utf8');
        for (const line of text.split('\n')) {
          if (!line.trim()) continue;
          try {
            const parsed = JSON.parse(line);
            const key = parsed?.seq !== undefined && parsed?.seq !== null
              ? `seq:${parsed.seq}`
              : parsed?.kind === 'post' && parsed?.envelope?.id
                ? `post:${parsed.envelope.id}`
                : parsed?.kind === 'runtime' && parsed?.id
                  ? `evt:${parsed.id}`
                  : null;
            this.#remember(key);
          } catch {
            /* ignore partial trailing line on recovery */
          }
        }
      }
    }
    await super.start(ctx);
  }

  async onEvent(event, ctx = {}) {
    if (!event || typeof event !== 'object') {
      throw new BusError('bad_extension', 'wiretap event must be an object');
    }
    if (event.kind === 'post' && event.envelope && this.shouldSkipLoop(event.envelope)) {
      return { skipped: true, reason: 'loop' };
    }
    if (this.includeKinds && !this.includeKinds.includes(event.kind)) {
      return { skipped: true, reason: 'kind_filtered' };
    }
    const key = this.#dedupeKey(event);
    if (key && this.#seen.has(key)) {
      return { skipped: true, duplicate: true };
    }
    const record = projectEvent(event);
    if (this.sinkPath) {
      ensureDir(path.dirname(this.sinkPath), 0o700);
      fs.appendFileSync(this.sinkPath, JSON.stringify(record) + '\n', { mode: 0o600 });
    }
    if (this.maxEvents > 0) {
      this.records.push(record);
      if (this.records.length > this.maxEvents) {
        this.records.splice(0, this.records.length - this.maxEvents);
      }
    }
    this.writtenCount++;
    this.#remember(key);
    if (this.onRecord) {
      await this.onRecord(record, ctx);
    }
    return { tapped: true, seq: record.seq, kind: record.kind };
  }

  readSink() {
    if (!this.sinkPath || !fs.existsSync(this.sinkPath)) return [...this.records];
    return fs.readFileSync(this.sinkPath, 'utf8')
      .split('\n')
      .filter((line) => line.trim())
      .map((line) => JSON.parse(line));
  }

  async health() {
    const base = await super.health();
    if (this.sinkPath) {
      try {
        const dir = path.dirname(this.sinkPath);
        if (fs.existsSync(dir)) fs.accessSync(dir, fs.constants.W_OK);
      } catch (err) {
        return {
          ...base,
          ok: false,
          code: 'sink_unavailable',
          detail: scrubText(err.message),
          written: this.writtenCount,
        };
      }
    }
    return { ...base, written: this.writtenCount, ...(this.sinkPath ? { path: this.sinkPath } : {}) };
  }
}
