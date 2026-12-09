/**
 * A small Socket Mode client: one outbound WebSocket to Slack that keeps itself connected.
 *
 * It does not carry data the adapter relies on. Slack sends each event to ONE of an app's open
 * connections, so with several agent processes on one app a given process sees only some events.
 * The adapter therefore treats an event as a nudge ("something changed") and reads the channel
 * history for the truth. What this client owns is the connection:
 *
 *   - `openUrl()` returns a fresh wss URL (apps.connections.open, called by the adapter).
 *   - Every envelope that carries an `envelope_id` is acknowledged at once.
 *   - `disconnect` messages are honoured: `warning` and `refresh_requested` open the replacement
 *     BEFORE the old socket closes, and the old one is closed once the new one says hello.
 *   - An unexpected close reconnects with exponential backoff and jitter.
 *   - A fatal error from `openUrl` (it sets `err.fatal`) stops the client and reports `failed`.
 *
 * State changes go to `onState(name, info)`: connected ({reconnect}), retry ({attempt, delayMs}),
 * failed ({error}), stopped. `onEvent(payload, type)` gets each acknowledged event.
 * Nothing here ever sees, logs or stores a token; the URL is passed straight to WebSocket.
 */
export class SocketModeClient {
  constructor({
    openUrl,
    WebSocketImpl = globalThis.WebSocket,
    onEvent = () => {},
    onState = () => {},
    minDelayMs = 500,
    maxDelayMs = 30000,
    random = Math.random,
    debug = () => {},
  } = {}) {
    this.openUrl = openUrl;
    this.WS = WebSocketImpl;
    this.onEvent = onEvent;
    this.onState = onState;
    this.minDelayMs = minDelayMs;
    this.maxDelayMs = maxDelayMs;
    this.random = random;
    this.debug = debug;
    this.running = false;
    this.recs = new Set(); // every socket we hold: { ws, hello }
    this.current = null; // the socket that said hello most recently
    this.attempt = 0;
    this.connections = 0;
    this.timer = null;
    this.opening = false;
  }

  get connected() { return !!this.current; }

  start() {
    if (this.running) return;
    if (typeof this.WS !== 'function') {
      this.onState('failed', { error: 'this Node has no global WebSocket (needs Node 22 or later)' });
      return;
    }
    this.running = true;
    void this._open();
  }

  stop() {
    this.running = false;
    this.opening = false;
    clearTimeout(this.timer);
    this.timer = null;
    for (const rec of this.recs) this._close(rec);
    this.recs.clear();
    this.current = null;
    this.onState('stopped', {});
  }

  _close(rec) {
    try { rec.ws.close(1000); } catch { /* already closed */ }
  }

  async _open() {
    if (!this.running || this.opening) return;
    if ([...this.recs].some((r) => !r.hello)) return;
    this.opening = true;
    let url;
    try {
      url = await this.openUrl();
    } catch (err) {
      this.opening = false;
      if (!this.running) return;
      if (err?.fatal) {
        this.running = false;
        this.onState('failed', { error: err.message });
        return;
      }
      this._retry(err);
      return;
    }
    this.opening = false;
    if (!this.running) return;
    let ws;
    try {
      ws = new this.WS(url);
    } catch (err) {
      this._retry(new Error('could not open the WebSocket'));
      return;
    }
    const rec = { ws, hello: false };
    this.recs.add(rec);
    ws.addEventListener('message', (ev) => this._message(rec, ev.data));
    ws.addEventListener('close', () => this._closed(rec));
    ws.addEventListener('error', () => { /* a close event follows */ });
  }

  _message(rec, data) {
    if (!this.running) return;
    let msg;
    try { msg = JSON.parse(typeof data === 'string' ? data : Buffer.from(data).toString('utf8')); } catch { return; }
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'hello') {
      rec.hello = true;
      this.attempt = 0;
      const old = this.current;
      this.current = rec;
      if (old && old !== rec) { this.recs.delete(old); this._close(old); }
      this.onState('connected', { reconnect: this.connections++ > 0 });
      return;
    }
    if (msg.type === 'disconnect') {
      this.debug(`slack asked to disconnect (${String(msg.reason).slice(0, 40)})`);
      if (msg.reason === 'warning' || msg.reason === 'refresh_requested') void this._open(); // replacement first
      else this._close(rec);
      return;
    }
    if (typeof msg.envelope_id === 'string') {
      try { rec.ws.send(JSON.stringify({ envelope_id: msg.envelope_id })); } catch { /* the close event handles it */ }
    }
    if (msg.payload !== undefined) {
      try { this.onEvent(msg.payload, msg.type); } catch (err) { this.debug(`event handler failed: ${err?.message}`); }
    }
  }

  _closed(rec) {
    this.recs.delete(rec);
    if (this.current === rec) this.current = null;
    if (!this.running) return;
    const waiting = [...this.recs].some((r) => !r.hello); // a replacement is still connecting
    if (!this.current && !waiting) this._retry(new Error('socket closed'));
  }

  _retry(err) {
    if (!this.running || this.timer) return;
    this.attempt++;
    const base = Math.min(this.maxDelayMs, this.minDelayMs * 2 ** (this.attempt - 1));
    const delayMs = Math.round(base * (0.5 + this.random() / 2));
    this.onState('retry', { attempt: this.attempt, delayMs, error: err?.message });
    this.timer = setTimeout(() => {
      this.timer = null;
      if (this.running) void this._open();
    }, delayMs);
    this.timer.unref?.();
  }
}
