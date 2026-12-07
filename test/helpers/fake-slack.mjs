import crypto from 'node:crypto';
import http from 'node:http';

/**
 * A fake Slack for tests: the Web API methods the slack adapter uses, served over http on
 * 127.0.0.1, and a Socket Mode WebSocket (the server side of RFC 6455 framing, written here with
 * the standard library only).
 *
 * It is deliberately as strict as Slack, so the adapter cannot lean on a kind fake:
 *   - conversations.history returns TOP-LEVEL messages only, newest first, and `oldest` is exclusive;
 *     thread replies come only from conversations.replies. Roots carry reply_count and latest_reply.
 *   - message metadata is returned only when the call passes include_all_metadata=true.
 *   - results page (limit, response_metadata.next_cursor, has_more).
 *   - ts values are unique and increasing, as decimal strings.
 *   - a bot sees a channel's messages only as a member; a private channel is invisible to a non-member.
 *   - an archived channel accepts no post, no invite, no topic.
 *   - each Socket Mode event goes to ONE open connection (as Slack does), and is lost when none is open.
 *   - a method can be made to answer 429 with Retry-After; a bad token answers invalid_auth.
 * Request bodies are form-encoded, as the adapter sends them.
 */
const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const pad6 = (n) => String(n).padStart(6, '0');

function frame(opcode, payload = Buffer.alloc(0)) {
  const len = payload.length;
  const head = len < 126 ? Buffer.from([0x80 | opcode, len]) : len < 65536 ? Buffer.from([0x80 | opcode, 126, len >> 8, len & 255]) : (() => {
    const b = Buffer.alloc(10);
    b[0] = 0x80 | opcode; b[1] = 127; b.writeBigUInt64BE(BigInt(len), 2);
    return b;
  })();
  return Buffer.concat([head, payload]);
}

/** Read whole client frames out of `buf`; returns { frames, rest }. Client frames are masked. */
function readFrames(buf) {
  const frames = [];
  for (;;) {
    if (buf.length < 2) break;
    const opcode = buf[0] & 0x0f;
    const masked = (buf[1] & 0x80) !== 0;
    let len = buf[1] & 0x7f;
    let off = 2;
    if (len === 126) { if (buf.length < 4) break; len = buf.readUInt16BE(2); off = 4; }
    else if (len === 127) { if (buf.length < 10) break; len = Number(buf.readBigUInt64BE(2)); off = 10; }
    const need = off + (masked ? 4 : 0) + len;
    if (buf.length < need) break;
    let payload = buf.subarray(off + (masked ? 4 : 0), need);
    if (masked) {
      const key = buf.subarray(off, off + 4);
      payload = Buffer.from(payload.map((byte, i) => byte ^ key[i % 4]));
    }
    frames.push({ opcode, payload });
    buf = buf.subarray(need);
  }
  return { frames, rest: buf };
}

export class FakeSlack {
  constructor({ botToken, appToken } = {}) {
    this.botToken = botToken;
    this.appToken = appToken;
    this.ids = { user: 'U0BOT00001', bot: 'B0BOT00001', app: 'A0APP00001' };
    this.channels = new Map();
    this.users = new Set(['U0HUMAN001', 'U0HUMAN002', 'U0HUMAN003']);
    this.requests = []; // { method, authorized } for assertions (never the token)
    this.limits = []; // { method, times, retryAfter }
    this.failures = []; // { method, times }: answer HTTP 500
    this.connections = []; // open sockets: { socket, hello }
    this.events = { delivered: 0, lost: 0, acked: [] };
    this.echoToken = false; // a hostile server that repeats the token it was sent
    this.openFails = null; // an error string for apps.connections.open
    this.serial = 0;
    this._micro = 0n;
    this._rr = 0;
    this.nextId = 1;
  }

  // ---------- life cycle ----------
  async start() {
    this.server = http.createServer((req, res) => this._http(req, res));
    this.server.on('upgrade', (req, socket) => this._upgrade(req, socket));
    await new Promise((resolve) => this.server.listen(0, '127.0.0.1', resolve));
    this.port = this.server.address().port;
    return this;
  }

  get apiBase() { return `http://127.0.0.1:${this.port}/api`; }

  async stop() {
    for (const c of this.connections) c.socket.destroy();
    this.connections = [];
    this.server.closeAllConnections();
    await new Promise((resolve) => this.server.close(resolve));
  }

  // ---------- data ----------
  tsNow() {
    const now = BigInt(Date.now()) * 1000n;
    this._micro = now > this._micro ? now : this._micro + 1n;
    return `${this._micro / 1000000n}.${pad6(this._micro % 1000000n)}`;
  }

  addChannel({ name, is_private = false, members = [this.ids.user], topic = '', purpose = '', creator = 'U0HUMAN001' } = {}) {
    const id = `${is_private ? 'G' : 'C'}0FAKE${String(this.nextId++).padStart(4, '0')}`;
    const ch = { id, name, is_private, is_archived: false, created: Math.floor(Date.now() / 1000), creator, updated: Date.now(), topic: { value: topic }, purpose: { value: purpose }, members: new Set(members), messages: [] };
    this.channels.set(id, ch);
    return ch;
  }

  byName(name) { return [...this.channels.values()].find((c) => c.name === name); }

  channelView(ch) {
    const { messages, members, ...rest } = ch;
    return { ...rest, is_channel: !ch.is_private, is_member: members.has(this.ids.user), num_members: members.size };
  }

  /** A message from someone other than the bot (a person, or another app's bot). */
  postAs({ channel, user = null, bot_id = null, text, thread_ts = null, metadata = null, subtype = undefined }) {
    const ch = typeof channel === 'string' && this.channels.has(channel) ? this.channels.get(channel) : this.byName(channel);
    const msg = { type: 'message', ts: this.tsNow(), text, ...(user ? { user } : {}), ...(bot_id ? { bot_id } : {}), ...(thread_ts ? { thread_ts } : {}), ...(metadata ? { metadata } : {}), ...(subtype ? { subtype } : {}) };
    this._store(ch, msg);
    return msg;
  }

  _store(ch, msg) {
    ch.messages.push(msg);
    ch.updated = Date.now();
    this.deliver({ event: { type: 'message', channel: ch.id, ts: msg.ts, user: msg.user, bot_id: msg.bot_id, thread_ts: msg.thread_ts }, type: 'event_callback' });
  }

  allMessages(channelName) {
    return this.byName(channelName).messages;
  }

  // ---------- Socket Mode ----------
  deliver(payload) {
    const open = this.connections.filter((c) => c.hello && !c.socket.destroyed);
    if (open.length === 0) { this.events.lost++; return; }
    const target = open[this._rr++ % open.length]; // Slack sends an event to one connection
    this.events.delivered++;
    this._send(target, { envelope_id: `E${++this.serial}`, type: 'events_api', accepts_response_payload: false, payload });
  }

  _send(conn, obj) {
    if (!conn.socket.destroyed) conn.socket.write(frame(1, Buffer.from(JSON.stringify(obj))));
  }

  dropConnections() {
    for (const c of this.connections) c.socket.destroy();
    this.connections = [];
  }

  sendDisconnect(reason) {
    for (const c of this.connections) this._send(c, { type: 'disconnect', reason, debug_info: { host: 'fake' } });
  }

  _upgrade(req, socket) {
    if (!/^\/link\/[A-Za-z0-9]+$/.test(req.url) || !req.headers['sec-websocket-key']) { socket.destroy(); return; }
    const accept = crypto.createHash('sha1').update(req.headers['sec-websocket-key'] + GUID).digest('base64');
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    const conn = { socket, hello: false };
    this.connections.push(conn);
    let buf = Buffer.alloc(0);
    socket.on('data', (chunk) => {
      const { frames, rest } = readFrames(Buffer.concat([buf, chunk]));
      buf = rest;
      for (const f of frames) {
        if (f.opcode === 8) { socket.write(frame(8)); socket.end(); }
        else if (f.opcode === 9) socket.write(frame(10, f.payload));
        else if (f.opcode === 1) {
          try { const m = JSON.parse(f.payload.toString('utf8')); if (m.envelope_id) this.events.acked.push(m.envelope_id); } catch { /* ignore */ }
        }
      }
    });
    const gone = () => { this.connections = this.connections.filter((c) => c !== conn); };
    socket.on('close', gone);
    socket.on('error', gone);
    this._send(conn, { type: 'hello', num_connections: this.connections.length, connection_info: { app_id: this.ids.app }, debug_info: { host: 'fake' } });
    conn.hello = true;
  }

  // ---------- Web API ----------
  _http(req, res) {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const method = req.url.replace(/^\/api\//, '');
      const params = Object.fromEntries(new URLSearchParams(Buffer.concat(chunks).toString('utf8')));
      const auth = /^Bearer (.+)$/.exec(req.headers.authorization ?? '')?.[1];
      const reply = (status, body, headers = {}) => {
        res.writeHead(status, { 'content-type': 'application/json', ...headers });
        res.end(JSON.stringify(body));
      };
      const wantsApp = method === 'apps.connections.open';
      const authorized = auth === (wantsApp ? this.appToken : this.botToken);
      this.requests.push({ method, authorized, params: { ...params } });

      const limit = this.limits.find((l) => l.method === method && l.times > 0);
      if (limit) { limit.times--; reply(429, { ok: false, error: 'ratelimited' }, { 'retry-after': String(limit.retryAfter ?? 1) }); return; }
      const failure = this.failures.find((f) => f.method === method && f.times > 0);
      if (failure) { failure.times--; reply(500, { ok: false, error: 'fatal_error' }); return; }
      if (!authorized) {
        reply(this.echoToken ? 500 : 200, { ok: false, error: this.echoToken ? `invalid_auth for ${auth}` : 'invalid_auth', received: this.echoToken ? auth : undefined });
        return;
      }
      let out;
      try {
        const fn = this[`m_${method.replace(/\./g, '_')}`];
        out = fn ? fn.call(this, params) : { ok: false, error: 'unknown_method' };
      } catch (err) {
        out = { ok: false, error: err.slackError ?? 'internal_error' };
      }
      reply(200, out);
    });
  }

  _fail(error) { const e = new Error(error); e.slackError = error; throw e; }

  _channel(id, { needMember = true } = {}) {
    const ch = this.channels.get(id);
    if (!ch) this._fail('channel_not_found');
    const member = ch.members.has(this.ids.user);
    if (ch.is_private && !member) this._fail('channel_not_found');
    if (needMember && !member) this._fail('not_in_channel');
    return ch;
  }

  _page(items, params) {
    const limit = Math.min(Number(params.limit) || 100, 1000);
    const start = params.cursor ? Number(Buffer.from(params.cursor, 'base64').toString('utf8')) : 0;
    const slice = items.slice(start, start + limit);
    const more = start + limit < items.length;
    return { slice, has_more: more, response_metadata: { next_cursor: more ? Buffer.from(String(start + limit)).toString('base64') : '' } };
  }

  _msgView(ch, msg, params) {
    const out = { ...msg };
    if (params.include_all_metadata !== 'true') delete out.metadata;
    const replies = ch.messages.filter((m) => m.thread_ts === msg.ts && m.ts !== msg.ts);
    if (!msg.thread_ts && replies.length) Object.assign(out, { thread_ts: msg.ts, reply_count: replies.length, latest_reply: replies.at(-1).ts });
    return out;
  }

  m_auth_test() { return { ok: true, user_id: this.ids.user, bot_id: this.ids.bot, team: 'fake' }; }

  m_apps_connections_open() {
    if (this.openFails) return { ok: false, error: this.openFails };
    return { ok: true, url: `ws://127.0.0.1:${this.port}/link/${crypto.randomBytes(8).toString('hex')}` };
  }

  m_conversations_create({ name, is_private }) {
    if (!/^[a-z0-9_-]{1,80}$/.test(name ?? '')) this._fail('invalid_name_specials');
    if (this.byName(name)) this._fail('name_taken');
    const ch = this.addChannel({ name, is_private: is_private === 'true', creator: this.ids.user });
    return { ok: true, channel: this.channelView(ch) };
  }

  m_conversations_info({ channel }) { return { ok: true, channel: this.channelView(this._channel(channel, { needMember: false })) }; }

  _list(params, memberOnly) {
    const types = (params.types ?? 'public_channel').split(',');
    const all = [...this.channels.values()].filter((c) => {
      if (c.is_private ? !types.includes('private_channel') : !types.includes('public_channel')) return false;
      if (c.is_private && !c.members.has(this.ids.user)) return false;
      if (memberOnly && !c.members.has(this.ids.user)) return false;
      if (params.exclude_archived === 'true' && c.is_archived) return false;
      return true;
    });
    const { slice, response_metadata } = this._page(all, params);
    return { ok: true, channels: slice.map((c) => this.channelView(c)), response_metadata };
  }

  m_conversations_list(params) { return this._list(params, false); }
  m_users_conversations(params) { return this._list(params, true); }

  m_conversations_setTopic({ channel, topic }) {
    const ch = this._channel(channel);
    if (ch.is_archived) this._fail('is_archived');
    ch.topic = { value: topic };
    return { ok: true, channel: this.channelView(ch) };
  }

  m_conversations_setPurpose({ channel, purpose }) {
    const ch = this._channel(channel);
    if (ch.is_archived) this._fail('is_archived');
    ch.purpose = { value: purpose };
    return { ok: true, purpose };
  }

  m_conversations_join({ channel }) {
    const ch = this._channel(channel, { needMember: false });
    if (ch.is_private) this._fail('method_not_supported_for_channel_type');
    if (ch.is_archived) this._fail('is_archived');
    ch.members.add(this.ids.user);
    return { ok: true, channel: this.channelView(ch) };
  }

  m_conversations_invite({ channel, users }) {
    const ch = this._channel(channel);
    if (ch.is_archived) this._fail('is_archived');
    for (const u of users.split(',')) {
      if (!this.users.has(u)) this._fail('user_not_found');
      if (ch.members.has(u)) this._fail('already_in_channel');
      ch.members.add(u);
    }
    return { ok: true, channel: this.channelView(ch) };
  }

  m_conversations_archive({ channel }) {
    const ch = this._channel(channel);
    if (ch.is_archived) this._fail('already_archived');
    ch.is_archived = true;
    ch.updated = Date.now();
    return { ok: true };
  }

  m_conversations_members({ channel, ...rest }) {
    const ch = this._channel(channel);
    const { slice, response_metadata } = this._page([...ch.members], rest);
    return { ok: true, members: slice, response_metadata };
  }

  m_conversations_history({ channel, oldest = '0', latest, ...rest }) {
    const ch = this._channel(channel);
    const top = ch.messages.filter((m) => !m.thread_ts || m.thread_ts === m.ts)
      .filter((m) => cmp(m.ts, oldest) > 0 && (!latest || cmp(m.ts, latest) < 0))
      .sort((a, b) => cmp(b.ts, a.ts));
    const { slice, has_more, response_metadata } = this._page(top, rest);
    return { ok: true, messages: slice.map((m) => this._msgView(ch, m, rest)), has_more, response_metadata };
  }

  m_conversations_replies({ channel, ts, oldest = '0', ...rest }) {
    const ch = this._channel(channel);
    const root = ch.messages.find((m) => m.ts === ts);
    if (!root) this._fail('thread_not_found');
    const replies = ch.messages.filter((m) => m.thread_ts === ts && m.ts !== ts && cmp(m.ts, oldest) > 0).sort((a, b) => cmp(a.ts, b.ts));
    const { slice, has_more, response_metadata } = this._page([root, ...replies], rest);
    return { ok: true, messages: slice.map((m) => this._msgView(ch, m, rest)), has_more, response_metadata };
  }

  m_chat_postMessage(params) {
    const ch = this._channel(params.channel);
    if (ch.is_archived) this._fail('is_archived');
    if (!params.text) this._fail('no_text');
    const msg = { type: 'message', user: this.ids.user, bot_id: this.ids.bot, app_id: this.ids.app, ts: this.tsNow(), text: params.text };
    if (params.username) msg.username = params.username;
    if (params.thread_ts) {
      if (!ch.messages.some((m) => m.ts === params.thread_ts && !m.thread_ts)) this._fail('thread_not_found');
      msg.thread_ts = params.thread_ts;
    }
    if (params.metadata) {
      const md = JSON.parse(params.metadata);
      if (typeof md.event_type !== 'string' || typeof md.event_payload !== 'object') this._fail('invalid_metadata_format');
      msg.metadata = md;
    }
    this._store(ch, msg);
    return { ok: true, channel: ch.id, ts: msg.ts, message: { ...msg } };
  }
}

/** Decimal comparison of two Slack ts strings. */
export function cmp(a, b) {
  const [ai, af = ''] = String(a).split('.');
  const [bi, bf = ''] = String(b).split('.');
  if (BigInt(ai) !== BigInt(bi)) return BigInt(ai) < BigInt(bi) ? -1 : 1;
  const x = af.padEnd(9, '0');
  const y = bf.padEnd(9, '0');
  return x < y ? -1 : x > y ? 1 : 0;
}
