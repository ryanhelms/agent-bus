/**
 * GoF Observer + EIP Event-Driven Consumer:
 * Monotonic SSE hub with bounded history ring buffer for Last-Event-ID replay
 * and periodic heartbeats. Decoupled from node:http via the SseSink interface.
 */

export interface SseSink {
  write(chunk: string): boolean;
}

export interface SseEnvelope<TPayload = unknown> {
  readonly id: number;
  readonly event: string;
  readonly ts: string;
  readonly data: TPayload;
}

export class SseEventHub {
  private readonly maxHistory: number;
  private seqValue = 0;
  private readonly history: SseEnvelope[] = [];
  private readonly clients = new Set<SseSink>();

  constructor(maxHistory = 1000) {
    this.maxHistory = maxHistory;
  }

  get seq(): number {
    return this.seqValue;
  }

  get clientCount(): number {
    return this.clients.size;
  }

  emit<TPayload>(event: string, data: TPayload): SseEnvelope<TPayload> {
    const id = ++this.seqValue;
    const entry: SseEnvelope<TPayload> = {
      id,
      event,
      ts: new Date().toISOString(),
      data,
    };
    this.history.push(entry);
    if (this.history.length > this.maxHistory) {
      this.history.splice(0, this.history.length - this.maxHistory);
    }
    const frame = formatSseFrame(entry);
    for (const sink of this.clients) {
      try {
        sink.write(frame);
      } catch {
        this.clients.delete(sink);
      }
    }
    return entry;
  }

  subscribe(sink: SseSink, lastEventId = 0): () => void {
    this.clients.add(sink);
    if (lastEventId > 0) {
      for (const entry of this.history) {
        if (entry.id > lastEventId) {
          try {
            sink.write(formatSseFrame(entry));
          } catch {
            this.clients.delete(sink);
            break;
          }
        }
      }
    }
    return () => {
      this.clients.delete(sink);
    };
  }

  heartbeat(): void {
    const frame = `event: heartbeat\ndata: ${JSON.stringify({ ts: new Date().toISOString(), seq: this.seqValue })}\n\n`;
    for (const sink of this.clients) {
      try {
        sink.write(frame);
      } catch {
        this.clients.delete(sink);
      }
    }
  }
}

function formatSseFrame(entry: SseEnvelope): string {
  return `id: ${entry.id}\nevent: ${entry.event}\ndata: ${JSON.stringify(entry.data)}\n\n`;
}
