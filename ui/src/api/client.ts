import type {
  ConfigExplainRow,
  DoctorReport,
  ExtensionDetailPayload,
  ExtensionLogsPayload,
  NatsTopology,
  RoomRecord,
  UiSnapshot,
} from '../domain/types';

/**
 * The ONLY client file permitted to invoke fetch() or EventSource.
 * Implements EIP Channel Adapter + Idempotent Receiver (Last-Event-ID replay
 * and bounded exponential reconnect) behind a typed GoF Facade.
 */

export interface StreamHandlers {
  readonly onSnapshot: (snapshot: UiSnapshot) => void;
  readonly onStateChange: (state: 'connecting' | 'connected' | 'reconnecting' | 'disconnected', attempt: number, reason: string | null) => void;
}

export class BusApiClient {
  private readonly baseUrl: string;

  constructor(baseUrl = '.') {
    this.baseUrl = baseUrl.replace(/\/+$/, '');
  }

  private url(path: string): string {
    return `${this.baseUrl}${path}`;
  }

  async getSnapshot(): Promise<UiSnapshot> {
    const res = await fetch(this.url('/api/snapshot'), { cache: 'no-store' });
    if (!res.ok) {
      throw new Error(await this.extractError(res));
    }
    return (await res.json()) as UiSnapshot;
  }

  async getDoctor(offline = false): Promise<DoctorReport> {
    const suffix = offline ? '?offline=1' : '';
    const res = await fetch(this.url(`/api/doctor${suffix}`), { cache: 'no-store' });
    if (!res.ok) throw new Error(await this.extractError(res));
    return (await res.json()) as DoctorReport;
  }

  async getConfigExplain(): Promise<readonly ConfigExplainRow[]> {
    const res = await fetch(this.url('/api/config'), { cache: 'no-store' });
    if (!res.ok) throw new Error(await this.extractError(res));
    const data = (await res.json()) as { rows: ConfigExplainRow[] };
    return data.rows;
  }

  async getNatsTopology(): Promise<NatsTopology> {
    const res = await fetch(this.url('/api/grants'), { cache: 'no-store' });
    if (!res.ok) throw new Error(await this.extractError(res));
    return (await res.json()) as NatsTopology;
  }

  async getArchivedRooms(): Promise<readonly RoomRecord[]> {
    const res = await fetch(this.url('/api/rooms/archived'), { cache: 'no-store' });
    if (!res.ok) throw new Error(await this.extractError(res));
    const data = (await res.json()) as { rooms: RoomRecord[] };
    return data.rooms;
  }

  async getExtensionDetail(name: string): Promise<ExtensionDetailPayload> {
    const res = await fetch(this.url(`/api/extensions/${encodeURIComponent(name)}/detail`), { cache: 'no-store' });
    if (!res.ok) throw new Error(await this.extractError(res));
    return (await res.json()) as ExtensionDetailPayload;
  }

  async getExtensionLogs(name: string): Promise<ExtensionLogsPayload> {
    const res = await fetch(this.url(`/api/extensions/${encodeURIComponent(name)}/logs`), { cache: 'no-store' });
    if (!res.ok) throw new Error(await this.extractError(res));
    return (await res.json()) as ExtensionLogsPayload;
  }

  async executeAction<TResult = unknown>(
    action: string,
    payload: Readonly<Record<string, unknown>> = {},
    keepalive = false,
  ): Promise<TResult> {
    const res = await fetch(this.url(`/api/actions/${encodeURIComponent(action)}`), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      keepalive,
    });
    const parsed = (await res.json().catch(() => ({}))) as { ok?: boolean; error?: string; result?: TResult };
    if (!res.ok || parsed.ok === false) {
      throw new Error(parsed.error ?? `Request failed (${res.status})`);
    }
    return parsed.result as TResult;
  }

  connectStream(handlers: StreamHandlers): () => void {
    let closed = false;
    let source: EventSource | null = null;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    let watchdogTimer: ReturnType<typeof setInterval> | null = null;
    let attempt = 0;
    let lastEventId = 0;
    let lastSeenAt = Date.now();

    const cleanup = (): void => {
      if (source) {
        source.close();
        source = null;
      }
      if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
    };

    const scheduleReconnect = (reason: string): void => {
      if (closed) return;
      cleanup();
      attempt += 1;
      handlers.onStateChange('reconnecting', attempt, reason);
      const delay = Math.min(8000, 600 * Math.pow(1.6, Math.min(attempt - 1, 5)));
      reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        open();
      }, delay);
    };

    const open = (): void => {
      if (closed) return;
      cleanup();
      if (attempt === 0) {
        handlers.onStateChange('connecting', 0, null);
      }
      const query = lastEventId > 0 ? `?lastEventId=${lastEventId}` : '';
      const es = new EventSource(this.url(`/api/events${query}`));
      source = es;

      es.addEventListener('open', () => {
        attempt = 0;
        lastSeenAt = Date.now();
        handlers.onStateChange('connected', 0, null);
      });

      es.addEventListener('heartbeat', (evt) => {
        lastSeenAt = Date.now();
        const me = evt as MessageEvent<string>;
        try {
          const parsed = JSON.parse(me.data) as { seq?: number };
          if (typeof parsed.seq === 'number' && parsed.seq > lastEventId) {
            lastEventId = parsed.seq;
          }
        } catch {
          // ignore malformed heartbeat
        }
      });

      es.addEventListener('snapshot', (evt) => {
        lastSeenAt = Date.now();
        const me = evt as MessageEvent<string>;
        if (me.lastEventId) {
          const idNum = Number(me.lastEventId);
          if (Number.isFinite(idNum) && idNum > lastEventId) lastEventId = idNum;
        }
        try {
          const snap = JSON.parse(me.data) as UiSnapshot;
          attempt = 0;
          handlers.onStateChange('connected', 0, null);
          handlers.onSnapshot(snap);
        } catch {
          // ignore unparseable frame
        }
      });

      es.addEventListener('error', () => {
        scheduleReconnect('stream interrupted');
      });
    };

    watchdogTimer = setInterval(() => {
      if (closed) return;
      if (Date.now() - lastSeenAt > 12000 && source) {
        scheduleReconnect('heartbeat timeout');
      }
    }, 3000);

    open();

    return () => {
      closed = true;
      cleanup();
      if (watchdogTimer) clearInterval(watchdogTimer);
      handlers.onStateChange('disconnected', 0, 'closed');
    };
  }

  private async extractError(res: Response): Promise<string> {
    try {
      const data = (await res.json()) as { error?: string };
      if (data.error) return data.error;
    } catch {
      // non-JSON response
    }
    return `HTTP ${res.status}`;
  }
}

export const busApi = new BusApiClient('.');
