import fs from 'node:fs';

/**
 * EIP Wire Tap + Idempotent Receiver:
 * Incrementally ingests an optional NDJSON wiretap file when AGENT_BUS_UI_WIRETAP
 * is configured. Tracks sequence watermarks and deduplicates by envelope id.
 */

export interface WiretapPostEvent {
  readonly kind: 'post';
  readonly seq: number;
  readonly ts: string;
  readonly envelope: Record<string, unknown>;
}

export interface WiretapRoomCreateEvent {
  readonly kind: 'create';
  readonly seq: number;
  readonly ts: string;
  readonly room: Record<string, unknown>;
  readonly actor: string | null;
}

export interface WiretapRoomMembersEvent {
  readonly kind: 'members';
  readonly seq: number;
  readonly ts: string;
  readonly roomName: string;
  readonly changes: readonly { address: string; status: string }[];
}

export interface WiretapRoomArchiveEvent {
  readonly kind: 'archive';
  readonly seq: number;
  readonly ts: string;
  readonly roomName: string;
  readonly at: string;
}

export interface WiretapProtocolEvent {
  readonly kind: 'protocol';
  readonly seq: number;
  readonly ts: string;
  readonly sequence: number;
  readonly revision: string;
}

export type WiretapEvent =
  | WiretapPostEvent
  | WiretapRoomCreateEvent
  | WiretapRoomMembersEvent
  | WiretapRoomArchiveEvent
  | WiretapProtocolEvent;

export class WiretapTailer {
  private readonly filePath: string;
  private lastSeq = 0;
  private lastByteOffset = 0;
  private lastInode = -1;
  private remainder = '';

  constructor(filePath: string) {
    this.filePath = filePath;
  }

  get watermark(): number {
    return this.lastSeq;
  }

  poll(): WiretapEvent[] {
    if (!fs.existsSync(this.filePath)) return [];
    let stat: fs.Stats;
    try {
      stat = fs.statSync(this.filePath);
    } catch {
      return [];
    }

    if (stat.ino !== this.lastInode || stat.size < this.lastByteOffset) {
      this.lastInode = stat.ino;
      this.lastByteOffset = 0;
      this.remainder = '';
    }

    if (stat.size === this.lastByteOffset) return [];

    let chunk = '';
    const fd = fs.openSync(this.filePath, 'r');
    try {
      const length = stat.size - this.lastByteOffset;
      const buf = Buffer.allocUnsafe(length);
      const read = fs.readSync(fd, buf, 0, length, this.lastByteOffset);
      this.lastByteOffset += read;
      chunk = buf.subarray(0, read).toString('utf8');
    } finally {
      fs.closeSync(fd);
    }

    const combined = this.remainder + chunk;
    const lines = combined.split('\n');
    this.remainder = lines.pop() ?? '';

    const events: WiretapEvent[] = [];
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const parsed = parseWiretapLine(trimmed, this.lastSeq);
      if (!parsed) continue;
      if (parsed.seq > this.lastSeq) {
        this.lastSeq = parsed.seq;
      }
      events.push(parsed);
    }
    return events;
  }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asString(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function parseWiretapLine(line: string, lastSeq: number): WiretapEvent | null {
  let row: Record<string, unknown> | null = null;
  try {
    row = asRecord(JSON.parse(line));
  } catch {
    return null;
  }
  if (!row) return null;

  const seq = Number(row['seq'] ?? 0) || 0;
  if (seq > 0 && seq <= lastSeq) return null;

  const payload = asRecord(row['payload']) ?? row;
  const kind = asString(payload['kind']) ?? asString(row['kind']);
  const ts = asString(row['ts']) ?? new Date().toISOString();

  if (kind === 'post') {
    const env = asRecord(payload['envelope']);
    if (!env) return null;
    return { kind: 'post', seq, ts, envelope: env };
  }

  if (kind === 'create') {
    const rawRoom = payload['room'];
    const room =
      typeof rawRoom === 'string'
        ? { name: rawRoom }
        : asRecord(rawRoom);
    if (!room) return null;
    return { kind: 'create', seq, ts, room, actor: asString(payload['actor']) };
  }

  if (kind === 'members') {
    const rawRoom = payload['room'];
    const roomName =
      asString(payload['name']) ??
      asString(rawRoom) ??
      asString(asRecord(rawRoom)?.['name']);
    if (!roomName) return null;
    const rawChanges = Array.isArray(payload['changes']) ? payload['changes'] : [];
    const changes: { address: string; status: string }[] = [];
    for (const item of rawChanges) {
      if (Array.isArray(item) && typeof item[0] === 'string' && typeof item[1] === 'string') {
        changes.push({ address: item[0], status: item[1] });
      } else {
        const rec = asRecord(item);
        const addr = asString(rec?.['address']);
        const status = asString(rec?.['status']);
        if (addr && status) changes.push({ address: addr, status });
      }
    }
    return { kind: 'members', seq, ts, roomName, changes };
  }

  if (kind === 'archive') {
    const rawRoom = payload['room'];
    const roomName =
      asString(payload['name']) ??
      asString(rawRoom) ??
      asString(asRecord(rawRoom)?.['name']);
    if (!roomName) return null;
    return { kind: 'archive', seq, ts, roomName, at: asString(payload['at']) ?? ts };
  }

  if (kind === 'protocol') {
    const ref = asRecord(payload['ref']);
    return {
      kind: 'protocol',
      seq,
      ts,
      sequence: Number(ref?.['sequence'] ?? payload['sequence'] ?? 0) || 0,
      revision: asString(ref?.['revision']) ?? asString(payload['revision']) ?? '',
    };
  }

  return null;
}
