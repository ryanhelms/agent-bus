import { Adapter } from './base.mjs';
import { SocketModeClient } from './slack-socket.mjs';
import { BusError } from '../errors.mjs';
import { AGENT_RE, FIELDS, OPTIONAL_FIELDS, ID_RE, LIMITS, REF_RE, ROOM_RE, bodyBytes, createEnvelope, parseText, problems, toText, validate, validateRefs } from '../envelope.mjs';
import { DEFAULT_MARKERS } from '../markers.mjs';
import { PERSON_MARKERS, parsePersonText } from '../person.mjs';
import { registerSecret, scrubText, unregisterSecret } from '../secrets.mjs';
import { sleep } from '../util.mjs';
import { issueShared } from './credentials.mjs';

/**
 * The `slack` adapter. One Slack app, one bot, every agent posting through it.
 *
 * CREDENTIALS. Two environment variables, read when first needed and never from a file:
 *   SLACK_BOT_TOKEN   the bot token, for the Web API
 *   SLACK_APP_TOKEN   the app-level token (scope connections:write), for Socket Mode only
 * Neither value is logged, stored in a public field or put in an error. Every string that leaves
 * this class (an error, a debug line) passes through `#redact`, which also knows the one-time
 * WebSocket URL. The API base URL may only be Slack's own host or a loopback address, so a
 * config file cannot send the bot token somewhere else.
 *
 * WHAT LIVES WHERE
 *   message        one envelope. Metadata (event_type agent_bus_envelope) carries the whole envelope
 *                  as a JSON string beside `recipients`. The visible text is the marker line then the
 *                  body, escaped so Slack shows it literally (no @channel, no links, no formatting).
 *   thread         the envelope `thread` maps to a Slack thread: the first message with that key in a
 *                  channel is the root, later ones reply with thread_ts. The root is found again by
 *                  scanning the channel, so any agent (or a restart) joins the same thread.
 *   room           a channel. Its topic says "agent-bus room; owner=<agent>; subject=<key>", which is how
 *                  a bus room is told from any other channel. Purpose is the channel purpose.
 *   membership     ONE BOT POSTS FOR EVERY AGENT, so Slack cannot say which agent is in a channel.
 *                  Agent membership is a ledger of small messages (event_type agent_bus_member) in the
 *                  room channel, replayed by members(). A Slack user (a person) is a real channel member:
 *                  invite() calls conversations.invite and members() reads conversations.members. An
 *                  address is an agent id, a key of config `users`, or a Slack user id.
 *   identity       a message the bot posted is authenticated as the envelope's `from` (a shared login:
 *                  the router refuses gate markers over it). A message from a person is accepted only
 *                  when config `users` maps their Slack user id to an id. A marker line must name that
 *                  person as sender; plain text becomes an ASK or a command marker (lib/person.mjs).
 *                  Only this path sets raw.person, which senderKind() reports as 'person'. Anyone else
 *                  is dropped, so a stranger in the channel cannot inject a message. Inbox filtering
 *                  is NOT privacy: every agent can read every channel the bot is in.
 *   resume cursor  the Slack message `ts`, compared as a decimal.
 *   delivery       Socket Mode is a wake-up, not the delivery path: Slack sends each event to one of
 *                  an app's connections, so a process may miss events meant for its agent. A subscription
 *                  reads history when an event arrives, when the socket (re)connects, and on a timer.
 *
 * Not built: editing a message, reactions, splitting a long body (it is refused, like `local`).
 */
export const SLACK_API = 'https://slack.com/api';
export const ENV_BOT = 'SLACK_BOT_TOKEN';
export const ENV_APP = 'SLACK_APP_TOKEN';
export const EVT_ENVELOPE = 'agent_bus_envelope';
export const EVT_MEMBER = 'agent_bus_member';
export const EVT_ROOM_META = 'agent_bus_room_meta';
export const TOPIC_TAG = 'agent-bus room';

const SLACK_ID_RE = /^[UW][A-Z0-9]{8,12}$/;
const TS_RE = /^\d{1,12}(?:\.\d{1,9})?$/;
const PERSON_THREAD_RE = /^s-(\d{1,12}\.\d{1,9})$/;
const FATAL_SOCKET = new Set(['invalid_auth', 'not_authed', 'account_inactive', 'token_revoked', 'token_expired', 'not_allowed_token_type', 'missing_scope', 'no_permission', 'invalid_arguments']);
const DAY = 86400;
// Only these mean "this channel or thread cannot be read, and retrying will not help". Anything else
// (a 5xx, a timeout, a network error, a missing scope) must make a read FAIL, never return a short answer:
// the router moves its floor and a subscription moves its cursor past whatever a read returned.
const PERMANENT = new Set(['channel_not_found', 'not_in_channel', 'thread_not_found']);
const MAX_RETRY_AFTER_MS = 60_000;
const IDEMPOTENT_METHODS = new Set([
  'auth.test',
  'apps.connections.open',
  'conversations.history',
  'conversations.replies',
  'conversations.info',
  'conversations.list',
  'conversations.members',
  'users.conversations',
]);

// ---------- small pure helpers (exported for tests) ----------
export const escapeText = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** Undo Slack's own text encoding: <url|label>, <@U1>, <#C1|name>, <!here> and the three entities. */
export function unescapeText(s) {
  return s
    .replace(/<(https?:\/\/[^|>\s]+)(?:\|[^>]*)?>/g, '$1')
    .replace(/<mailto:([^|>\s]+)(?:\|[^>]*)?>/g, '$1')
    .replace(/<@([A-Z0-9]+)(?:\|[^>]*)?>/g, '@$1')
    .replace(/<#[A-Z0-9]+\|([^>]*)>/g, '#$1')
    .replace(/<!([a-z]+)(?:\|[^>]*)?>/g, '@$1')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
}

/** Compare two Slack ts values as decimals (-1, 0, 1). */
export function cmpTs(a, b) {
  const [ai, af = ''] = String(a).split('.');
  const [bi, bf = ''] = String(b).split('.');
  const x = BigInt(ai || '0');
  const y = BigInt(bi || '0');
  if (x !== y) return x < y ? -1 : 1;
  const fa = af.padEnd(9, '0');
  const fb = bf.padEnd(9, '0');
  return fa < fb ? -1 : fa > fb ? 1 : 0;
}

export function tsMinus(ts, seconds) {
  const [i, f = '0'] = String(ts).split('.');
  const v = BigInt(i) - BigInt(Math.floor(seconds));
  return `${v < 0n ? 0n : v}.${f}`;
}

export const tsToIso = (ts) => new Date(Number(String(ts).split('.')[0]) * 1000 + Number(`0.${String(ts).split('.')[1] ?? 0}`) * 1000).toISOString();

export function parseTopic(topic) {
  const m = /^agent-bus room(?:; owner=(\S+?))?(?:; subject=(\S+))?$/.exec(String(topic ?? '').trim());
  return m ? { owner: m[1] ?? null, subject: m[2] ?? null } : null;
}

export const makeTopic = ({ owner, subject }) => `${TOPIC_TAG}; owner=${owner}${subject ? `; subject=${subject}` : ''}`;

/** The API base: Slack's own host, or a loopback address (tests). Anything else would receive the bot token. */
export function checkApiBase(url) {
  let u;
  try { u = new URL(url); } catch { throw new BusError('bad_config', 'slack api_base is not a URL'); }
  const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname);
  const ok = (u.protocol === 'https:' && u.hostname === 'slack.com') || (u.protocol === 'http:' && loopback);
  if (!ok) throw new BusError('bad_config', 'slack api_base must be https://slack.com/api (or a loopback address, for tests)');
  return url.replace(/\/+$/, '');
}

const isLoopback = (url) => ['127.0.0.1', 'localhost', '[::1]'].includes(new URL(url).hostname);

export class SlackAdapter extends Adapter {
  #env;
  #secrets = new Set();
  #lastSocketUrl = null;
  #fetch;
  #sleep;
  #random;
  #WS;
  #socket = null;
  #subs = new Set();
  #opts;
  #relistTimer = null;
  #dirtyRoots = new Map();

  constructor({
    agent, name = 'slack', env = process.env, admins = [], markers = DEFAULT_MARKERS,
    channel = null, users = {}, displayNames = {}, iconEmoji = null, humanTo = null, agentIds = null,
    maxSize = 3000, pollMs = 15000, minIntervalMs = 1100, lookbackHours = 168,
    stateTtlMs = 5000, readCacheMs = 8000, listTtlMs = 30000, maxRetries = 5,
    apiBase = SLACK_API, fetchImpl, sleepImpl, randomImpl, WebSocketImpl, debug,
    reconnectMinMs = 500, reconnectMaxMs = 30000, timeoutMs = 20000,
  } = {}) {
    super({ agent, pollMs });
    if (agent !== undefined && !AGENT_RE.test(agent)) throw new BusError('bad_config', `bad agent id ${agent}`);
    if (!AGENT_RE.test(name)) throw new BusError('bad_config', `bad adapter name ${name}`);
    this.name = name;
    this.admins = admins;
    this.markers = [...new Set([...markers, ...PERSON_MARKERS])]; // a person's text becomes one of these whatever the list says
    this.agentIds = agentIds ? new Set(agentIds) : null; // registry agents a person may address with @agent (null: any valid id)
    this.channelName = channel;
    this.humanTo = humanTo;
    this.iconEmoji = iconEmoji;
    this.maxSize = maxSize;
    this.minIntervalMs = minIntervalMs;
    this.lookbackSeconds = lookbackHours * 3600;
    this.stateTtlMs = stateTtlMs;
    this.readCacheMs = readCacheMs;
    this.listTtlMs = listTtlMs;
    this.maxRetries = maxRetries;
    this.timeoutMs = timeoutMs;
    this.reconnect = { minMs: reconnectMinMs, maxMs: reconnectMaxMs };
    this.base = checkApiBase(apiBase);
    this.users = new Map(Object.entries(users ?? {}));
    this.byUser = new Map();
    for (const [id, u] of this.users) {
      if (!AGENT_RE.test(id) || !SLACK_ID_RE.test(String(u))) throw new BusError('bad_config', `slack users: "${id}" must map an agent id to a Slack user id`);
      this.byUser.set(u, id);
    }
    this.displayNames = displayNames ?? {};
    this.#env = env;
    for (const varName of [ENV_BOT, ENV_APP]) {
      const value = env?.[varName];
      if (typeof value === 'string' && value !== '') {
        this.#secrets.add(value);
        registerSecret(value);
      }
    }
    this.#fetch = fetchImpl ?? globalThis.fetch;
    this.#sleep = sleepImpl ?? sleep;
    this.#random = randomImpl ?? Math.random;
    this.#WS = WebSocketImpl;
    this.debugFn = debug;
    this.#opts = { agent, name, env, admins, markers, channel, users, displayNames, iconEmoji, humanTo, agentIds, maxSize, pollMs, minIntervalMs, lookbackHours, stateTtlMs, readCacheMs, listTtlMs, maxRetries, apiBase, fetchImpl, sleepImpl, randomImpl, WebSocketImpl, debug, reconnectMinMs, reconnectMaxMs, timeoutMs };

    this.dropped = {}; // reason -> count: messages seen but not accepted
    this.reconnects = 0;
    this.socketState = 'idle';
    this._me = null;
    this._chanIds = new Map(); // name -> channel id
    this._roomCache = new Map(); // room name -> { ch, at }
    this._ledgers = new Map(); // channel id -> { last, map, at }
    this._roots = new Map(); // channel id -> Map(root ts -> last activity ms)
    this._scanned = new Set(); // channels read once in this process
    this._threadRoots = new Map(); // `${channel}|${thread}` -> root ts
    this._rootEnv = new Map(); // `${channel}|${ts}` -> envelope | null
    this._sent = new Map(); // envelope id -> { channel, ts }
    this._chain = new Map(); // channel id -> promise (posts are sequential per channel)
    this._lastPost = new Map();
    this._reads = new Map();
    this._lastRelist = 0;
    this._roomList = null; // { at, list }: the channels the bot is in (users.conversations is a low-rate method)
    this._gen = 0;
  }

  // keep tokens out of any dump of the object
  toJSON() { return { adapter: this.name, agent: this.agent }; }

  reopen() { return new SlackAdapter(this.#opts); }

  capabilities() {
    return {
      rooms: true, private_rooms: true, invite: true, archive: true, threads: true, edit: false,
      push: !!this.#env[ENV_APP], max_size: this.maxSize, rate_limit: 'about 1 message per second per channel',
      retention: null, formatting: 'plain', shared_identity: true, agent_id_addresses: true,
      network: true, local_compaction: false,
    };
  }

  // ---------- enrollment contract (see base.mjs) ----------
  // One Slack app has one bot token and one app token, so both are SHARED: every Slack-connected agent
  // holds the same pair. A grant protects them on the way; it cannot make them per-agent.
  credentialSpec() {
    return [
      { name: ENV_BOT, kind: 'token', env: ENV_BOT, required: true, scope: 'shared', description: 'the Slack app bot token, for the Web API (post, read history, manage channels)' },
      { name: ENV_APP, kind: 'token', env: ENV_APP, required: false, scope: 'shared', description: 'the Slack app-level token (connections:write), for Socket Mode; without it the adapter polls' },
    ];
  }

  async issue(_who, source) {
    const config = {};
    if (this.channelName) config.channel = this.channelName;
    if (this.users.size) config.users = Object.fromEntries(this.users);
    if (Object.keys(this.displayNames).length) config.display_names = { ...this.displayNames };
    if (this.iconEmoji) config.icon_emoji = this.iconEmoji;
    if (this.humanTo) config.human_to = this.humanTo;
    return { credentials: issueShared(this.name, this.credentialSpec(), source), config };
  }

  async onEnroll({ agent, config = {} }) {
    // The grant is untrusted input: keep only the keys this adapter knows, and check each. Never api_base.
    const out = {};
    if (config.channel !== undefined) {
      if (typeof config.channel !== 'string' || !/^[a-z0-9][a-z0-9._-]{0,79}$/.test(config.channel)) throw new BusError('grant_malformed', 'slack config: bad channel name');
      out.channel = config.channel;
    }
    for (const key of ['users', 'display_names']) {
      if (config[key] === undefined) continue;
      const m = config[key];
      if (!m || typeof m !== 'object' || Array.isArray(m)) throw new BusError('grant_malformed', `slack config: ${key} must be an object`);
      for (const [id, v] of Object.entries(m)) {
        if (!AGENT_RE.test(id) || typeof v !== 'string' || (key === 'users' ? !SLACK_ID_RE.test(v) : v.length > 80 || /[\x00-\x1f]/.test(v))) throw new BusError('grant_malformed', `slack config: bad entry in ${key}`);
      }
      out[key] = { ...m };
    }
    if (config.icon_emoji !== undefined) {
      if (typeof config.icon_emoji !== 'string' || !/^:[a-z0-9_+-]{1,40}:$/.test(config.icon_emoji)) throw new BusError('grant_malformed', 'slack config: bad icon_emoji');
      out.icon_emoji = config.icon_emoji;
    }
    if (config.human_to !== undefined) {
      if (typeof config.human_to !== 'string' || !AGENT_RE.test(config.human_to)) throw new BusError('grant_malformed', 'slack config: bad human_to');
      out.human_to = config.human_to;
    }
    const where = out.channel ? `#${out.channel}` : 'the shared channel';
    return {
      config: out,
      steps: [
        `Slack: the bot posts for ${agent}. If the bot is not a member of ${where} (a private channel), a person must invite it there.`,
        'Slack: connect with `agent-bus enroll exec -- <command>`, or export the two variables from your own wrapper.',
      ],
    };
  }

  async onRevoke({ agent }) {
    return {
      rotate: this.credentialSpec().filter((c) => c.scope === 'shared').map((c) => c.name),
      notes: [
        `Slack: the tokens are shared. ${agent} keeps working until the bot token (and the app token) are rotated in the Slack app settings and every remaining agent receives the new pair.`,
        `Slack: remove ${agent} from \`users\` and \`display_names\` in the config of each machine that lists it.`,
      ],
    };
  }

  // ---------- secrets ----------
  #redact(text) {
    let s = scrubText(String(text), [...this.#secrets]);
    for (const secret of this.#secrets) s = s.split(secret).join('[redacted]');
    return s.replace(/\b(?:xox[a-z]|xapp)-[A-Za-z0-9-]+/gi, '[redacted]').replace(/\bwss?:\/\/\S+/gi, '[url]');
  }

  #need(varName) {
    const value = this.#env[varName];
    if (typeof value !== 'string' || value === '') throw new BusError('no_credentials', `${varName} is not set in the environment (see the README, "Slack adapter")`);
    this.#secrets.add(value);
    registerSecret(value);
    return value;
  }

  _debug(msg) {
    if (this.debugFn) this.debugFn(this.#redact(msg));
  }

  /** One cheap call to Slack (auth.test), for `agent-bus doctor`: { ok, ms } or { ok: false, ms, code, detail }. Never includes a credential. */
  async health() {
    const t = Date.now();
    try {
      await this._api('auth.test');
      return { ok: true, ms: Date.now() - t };
    } catch (err) {
      return { ok: false, ms: Date.now() - t, code: err.code ?? 'error', detail: this.#redact(err.message ?? err).slice(0, 200) };
    }
  }

  /** What debug output may say about a credential: that it is there, never what it is. */
  credentialStatus() {
    const mask = (v) => (typeof v === 'string' && v ? 'set' : 'missing');
    return { [ENV_BOT]: mask(this.#env[ENV_BOT]), [ENV_APP]: mask(this.#env[ENV_APP]) };
  }

  // ---------- Web API ----------
  async _api(method, params = {}, { app = false } = {}) {
    const bearer = this.#need(app ? ENV_APP : ENV_BOT);
    const body = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) {
      if (v === undefined || v === null) continue;
      body.set(k, typeof v === 'string' ? v : typeof v === 'object' ? JSON.stringify(v) : String(v));
    }
    const canRetryTransient = IDEMPOTENT_METHODS.has(method);
    const maxTransient = Math.min(this.maxRetries, 2);
    for (let attempt = 0; ; attempt++) {
      let res;
      try {
        res = await this.#fetch(`${this.base}/${method}`, {
          method: 'POST',
          headers: { authorization: `Bearer ${bearer}`, 'content-type': 'application/x-www-form-urlencoded; charset=utf-8' },
          body: body.toString(),
          signal: AbortSignal.timeout(this.timeoutMs),
        });
      } catch (err) {
        if (canRetryTransient && attempt < maxTransient) {
          const waitMs = Math.round(Math.min(2000, 100 * 2 ** attempt) + this.#random() * 100);
          this._debug(`${method} network error; retrying in ${waitMs} ms`);
          await this.#sleep(waitMs);
          continue;
        }
        throw new BusError('network', this.#redact(`Slack ${method}: the request failed (${err?.cause?.code ?? err?.name ?? 'error'})`));
      }
      const limited = res.status === 429;
      let json = null;
      if (!limited) {
        try {
          json = await res.json();
        } catch {
          if (canRetryTransient && res.status >= 500 && attempt < maxTransient) {
            const waitMs = Math.round(Math.min(2000, 100 * 2 ** attempt) + this.#random() * 100);
            this._debug(`${method} HTTP ${res.status}; retrying in ${waitMs} ms`);
            await this.#sleep(waitMs);
            continue;
          }
          throw new BusError('bad_response', `Slack ${method}: HTTP ${res.status} with a body that is not JSON`);
        }
      }
      if (limited || json?.error === 'ratelimited') {
        if (attempt >= this.maxRetries) throw new BusError('rate_limited', `Slack ${method}: still rate limited after ${attempt + 1} tries`);
        const header = res.headers.get('retry-after');
        const retry = header === null || header === '' ? NaN : Number(header);
        const rawMs = Number.isFinite(retry) && retry >= 0 ? retry * 1000 : 1000;
        const cappedMs = Math.min(MAX_RETRY_AFTER_MS, rawMs);
        const jitter = cappedMs > 0 ? Math.round(this.#random() * Math.min(250, Math.max(50, cappedMs * 0.1))) : 0;
        const waitMs = cappedMs + jitter;
        this._debug(`${method} rate limited; waiting ${waitMs} ms`);
        await this.#sleep(waitMs);
        continue;
      }
      if (canRetryTransient && res.status >= 502 && res.status <= 504 && attempt < maxTransient) {
        const waitMs = Math.round(Math.min(2000, 100 * 2 ** attempt) + this.#random() * 100);
        this._debug(`${method} HTTP ${res.status}; retrying in ${waitMs} ms`);
        await this.#sleep(waitMs);
        continue;
      }
      if (!json?.ok) {
        const code = typeof json?.error === 'string' && /^[a-z0-9_]{1,60}$/.test(json.error) ? json.error : res.ok ? 'unknown_error' : `http_${res.status}`;
        throw new BusError('slack_error', `Slack ${method} failed: ${code}`, { slack: code, method });
      }
      return json;
    }
  }

  async _pages(method, params, key) {
    const out = [];
    const seen = new Set();
    let cursor;
    for (;;) {
      const r = await this._api(method, { ...params, limit: 200, cursor });
      out.push(...(r[key] ?? []));
      cursor = r.response_metadata?.next_cursor;
      if (!cursor) break;
      if (seen.has(cursor)) throw new BusError('pagination_stalled', `Slack ${method} repeated its continuation`);
      seen.add(cursor);
    }
    return out;
  }

  _slackCode(err) { return err?.details?.slack; }

  async _who() {
    if (!this._me) {
      this._me = this._api('auth.test').then((r) => ({ user_id: r.user_id, bot_id: r.bot_id }), (err) => { this._me = null; throw err; });
    }
    return this._me;
  }

  _touch() {
    this._gen++; // invalidates the read cache
    this._reads.clear();
  }

  _touchChannel(channelId, threadTs = null) {
    if (!channelId) {
      this._touch();
      return;
    }
    if (threadTs) {
      let set = this.#dirtyRoots.get(channelId);
      if (!set) this.#dirtyRoots.set(channelId, (set = new Set()));
      set.add(threadTs);
      this._noteRoot(channelId, threadTs);
    }
    for (const [key, entry] of this._reads) {
      if (!entry.channels || entry.channels.has(channelId)) this._reads.delete(key);
    }
  }

  // ---------- channels ----------
  async _info(id) {
    return (await this._api('conversations.info', { channel: id })).channel;
  }

  async _listChannels({ member = false } = {}) {
    return this._pages(member ? 'users.conversations' : 'conversations.list', { types: 'public_channel,private_channel', exclude_archived: false }, 'channels');
  }

  async _findByName(name) {
    const hit = (await this._listChannels()).find((c) => c.name === name);
    return hit ?? null;
  }

  /** The configured shared channel for messages that are not in a room. */
  async _defaultChannel() {
    if (!this.channelName) throw new BusError('bad_config', 'the slack adapter needs "channel" (the name of the shared channel) in its config for messages outside a room');
    let id = this._chanIds.get(`#${this.channelName}`);
    if (id) return id;
    const ch = await this._findByName(this.channelName);
    if (!ch) throw new BusError('no_channel', `no channel named ${this.channelName}: create it and add the bot (or make it public)`);
    if (!ch.is_member) {
      if (ch.is_private) throw new BusError('no_channel', `the bot is not a member of ${this.channelName}: invite it`);
      await this._api('conversations.join', { channel: ch.id });
    }
    id = ch.id;
    this._chanIds.set(`#${this.channelName}`, id);
    return id;
  }

  async _roomInfo(name, { fresh = true } = {}) {
    if (!ROOM_RE.test(name ?? '')) throw new BusError('bad_room_name', `bad room name ${name}`);
    const hit = this._roomCache.get(name);
    if (!fresh && hit && Date.now() - hit.at < this.stateTtlMs) return hit.ch;
    let ch = null;
    const id = this._chanIds.get(name);
    if (id) {
      try { ch = await this._info(id); } catch (err) { if (this._slackCode(err) !== 'channel_not_found') throw err; this._chanIds.delete(name); }
    }
    ch ??= await this._findByName(name);
    if (!ch || !parseTopic(ch.topic?.value)) throw new BusError('no_room', `no room ${name}`);
    this._chanIds.set(name, ch.id);
    this._roomCache.set(name, { ch, at: Date.now() });
    return ch;
  }

  _roomObject(ch, refs = []) {
    const tag = parseTopic(ch.topic?.value) ?? {};
    return {
      id: ch.name, name: ch.name, purpose: ch.purpose?.value ?? '', subject: tag.subject ?? null, private: !!ch.is_private,
      owner: tag.owner ?? null, state: ch.is_archived ? 'archived' : 'open',
      created_at: new Date((ch.created ?? 0) * 1000).toISOString(), archived_at: ch.is_archived ? new Date(ch.updated ?? Date.now()).toISOString() : null,
      address: `slack:${ch.id}`,
      refs: [...refs],
    };
  }

  // ---------- the membership ledger ----------
  async _ledger(channelId, { fresh = true } = {}) {
    const st = this._ledgers.get(channelId) ?? { last: '0', map: new Map(), refs: [], at: 0 };
    this._ledgers.set(channelId, st);
    if (!fresh && Date.now() - st.at < this.stateTtlMs) return st.map;
    const me = await this._who();
    const msgs = await this._pages('conversations.history', { channel: channelId, oldest: st.last, include_all_metadata: true }, 'messages');
    msgs.sort((a, b) => cmpTs(a.ts, b.ts));
    for (const m of msgs) {
      if (m.metadata?.event_type === EVT_MEMBER && this._isOurs(m, me)) {
        const p = m.metadata.event_payload ?? {};
        if (typeof p.address === 'string' && ['member', 'invited', 'left'].includes(p.status)) st.map.set(p.address, { status: p.status, by: p.by });
      } else if (m.metadata?.event_type === EVT_ROOM_META && this._isOurs(m, me)) {
        const p = m.metadata.event_payload ?? {};
        let rawRefs = p.refs;
        if (typeof rawRefs === 'string') { try { rawRefs = JSON.parse(rawRefs); } catch { rawRefs = null; } }
        if (Array.isArray(rawRefs)) {
          st.refs = rawRefs.filter((r) => typeof r === 'string' && REF_RE.test(r)).slice(0, LIMITS.refs);
        }
      }
      if (cmpTs(m.ts, st.last) > 0) st.last = m.ts;
    }
    st.at = Date.now();
    return st.map;
  }

  async _roomRefs(channelId, { fresh = false } = {}) {
    await this._ledger(channelId, { fresh });
    return [...(this._ledgers.get(channelId)?.refs ?? [])];
  }

  async _postRoomMeta(channelId, refs) {
    await this._post(channelId, {
      channel: channelId, text: escapeText('room metadata updated'), mrkdwn: false, parse: 'none',
      username: this._display(), metadata: { event_type: EVT_ROOM_META, event_payload: { v: 1, refs: JSON.stringify(refs) } },
    });
    const st = this._ledgers.get(channelId);
    if (st) st.refs = [...refs];
  }

  async _ledgerPost(channelId, address, status, verb) {
    await this._post(channelId, {
      channel: channelId, text: escapeText(`${address} ${verb}`), mrkdwn: false, parse: 'none',
      username: this._display(), metadata: { event_type: EVT_MEMBER, event_payload: { v: 1, address, status, by: this.agent } },
    });
    const st = this._ledgers.get(channelId);
    if (st) { st.map.set(address, { status, by: this.agent }); }
    this._touch();
  }

  async _status(channelId, address) {
    return (await this._ledger(channelId)).get(address)?.status ?? null;
  }

  async _realMembers(channelId) {
    const me = await this._who();
    const ids = await this._pages('conversations.members', { channel: channelId }, 'members');
    return ids.filter((u) => u !== me.user_id).map((u) => this.byUser.get(u) ?? u);
  }

  _slackIdFor(address) {
    return this.users.get(address) ?? (SLACK_ID_RE.test(address) ? address : null);
  }

  _display(agent = this.agent) {
    return this.displayNames[agent] ?? agent;
  }

  _isOurs(msg, me) {
    return !!((msg.bot_id && msg.bot_id === me.bot_id) || (msg.user && msg.user === me.user_id));
  }

  // ---------- posting ----------
  _post(channelId, params) {
    const prev = this._chain.get(channelId) ?? Promise.resolve();
    const run = prev.catch(() => {}).then(async () => {
      const wait = (this._lastPost.get(channelId) ?? 0) + this.minIntervalMs - Date.now();
      if (wait > 0) await this.#sleep(wait);
      try {
        return await this._api('chat.postMessage', { unfurl_links: false, unfurl_media: false, ...params });
      } finally {
        this._lastPost.set(channelId, Date.now());
      }
    });
    this._chain.set(channelId, run);
    return run;
  }

  _lookbackFloor() {
    return `${Math.max(0, Math.floor(Date.now() / 1000) - this.lookbackSeconds)}.000000`;
  }

  _payloadOf(msg) {
    const p = msg?.metadata?.event_payload;
    if (msg?.metadata?.event_type !== EVT_ENVELOPE || !p || typeof p.envelope !== 'string') return null;
    try {
      const parsed = JSON.parse(p.envelope);
      if (problems(parsed).length) return null;
      // Only the envelope's own fields survive: an extra key (kind, handled, adapter) is the sender's claim, not the product's.
      const envelope = Object.fromEntries([...FIELDS, ...OPTIONAL_FIELDS].filter(k => Object.hasOwn(parsed,k)).map(k => [k, parsed[k]]));
      return { envelope, recipients: Array.isArray(p.recipients) && p.recipients.every((r) => typeof r === 'string') ? p.recipients : null };
    } catch {
      return null;
    }
  }

  /** The root message of a thread in a channel, or null. The first message with that key wins. */
  async _threadTs(channelId, thread) {
    // A thread a person started: its key is `s-<ts of their message>`, so a reply lands under that message.
    const person = PERSON_THREAD_RE.exec(thread);
    if (person) return person[1];
    const key = `${channelId}|${thread}`;
    if (this._threadRoots.has(key)) return this._threadRoots.get(key);
    let found = null;
    try {
      const me = await this._who();
      const msgs = await this._pages('conversations.history', { channel: channelId, oldest: this._lookbackFloor(), include_all_metadata: true }, 'messages');
      for (const m of msgs) {
        if (m.thread_ts && m.thread_ts !== m.ts) continue;
        const p = this._isOurs(m, me) ? this._payloadOf(m) : null;
        if (p?.envelope.thread === thread && (found === null || cmpTs(m.ts, found) < 0)) found = m.ts;
      }
    } catch (err) {
      if (!PERMANENT.has(this._slackCode(err))) throw err; // a send that cannot find its thread fails and can be retried
      this._debug(`thread lookup: ${err.message}`);
    }
    if (found) this._threadRoots.set(key, found);
    return found;
  }

  _noteRoot(channelId, rootTs) {
    let roots = this._roots.get(channelId);
    if (!roots) this._roots.set(channelId, (roots = new Map()));
    roots.set(rootTs, Date.now());
    if (roots.size > 50) roots.delete([...roots].sort((a, b) => a[1] - b[1])[0][0]);
  }

  async _deliveryChannel(envelope, system) {
    let channelId;
    if (envelope.room) {
      const ch = await this._roomInfo(envelope.room, { fresh: false });
      if (!system) {
        if (ch.is_archived) throw new BusError('room_archived', `room ${envelope.room} is archived`);
        const status = (await this._ledger(ch.id, { fresh: false })).get(this.agent)?.status;
        if (status !== 'member') throw new BusError('not_member', `${this.agent} is not a member of ${envelope.room}`);
      }
      // Slack takes no post in an archived channel: a lifecycle notice goes to the shared channel instead.
      if (ch.is_archived) {
        if (!this.channelName) throw new BusError('room_archived', `room ${envelope.room} is archived and no shared channel is configured`);
        channelId = await this._defaultChannel();
      } else {
        channelId = ch.id;
      }
    } else {
      channelId = await this._defaultChannel();
    }

    return channelId;
  }

  async deliveryLocation(envelope, {system=false}={}) {
    const channelId = await this._deliveryChannel(envelope,system);
    return {channelId,threadTs:await this._threadTs(channelId,envelope.thread) ?? null};
  }

  async reconcileDelivery(envelope,{recipients,location}) {
    const channel = location?.channelId ?? (envelope.room
      ? (await this._roomInfo(envelope.room,{fresh:false})).id : await this._defaultChannel());
    const target = {id:channel,roomName:envelope.room};
    let messages;
    if (!location) {
      // Historical journals did not keep a thread locator. Inspect all roots so an
      // old thread cannot be mistaken for an unposted message after restart.
      messages = await this._readChannel(target);
    } else {
      const params = {channel,include_all_metadata:true};
      const method = location.threadTs ? 'conversations.replies' : 'conversations.history';
      if (location.threadTs) params.ts=location.threadTs;
      else params.oldest=String(Math.max(0,Math.floor(Date.parse(envelope.ts)/1000)-60));
      const posted=await this._pages(method,params,'messages');
      messages=[];
      for (const m of posted) {
        if (m.metadata?.event_type!==EVT_ENVELOPE) continue;
        const decoded=await this._decode(m,target);
        if (decoded) messages.push(decoded);
      }
    }
    const found=messages.find(m=>m.envelope.id===envelope.id && m.envelope.from===this.agent && m.envelope.room===envelope.room);
    if (!found) return null;
    if (!Array.isArray(found.recipients) || recipients.some(a=>!found.recipients.includes(a))) {
      throw new BusError('unconfirmed_recipient','Slack history did not confirm the intended recipients');
    }
    return {adapter:this.name,id:envelope.id,ref:'slack:'+channel+'/'+found.ts,duplicate:true,delivered:recipients};
  }

  async send(envelope, { recipients, system = false, location } = {}) {
    validate(envelope);
    if (!ID_RE.test(envelope.id)) throw new BusError('invalid_envelope', 'bad id');
    if (envelope.from !== this.agent) throw new BusError('identity', `adapter is bound to ${this.agent}, not ${envelope.from}`);
    if (bodyBytes(envelope) > this.maxSize) throw new BusError('too_large', `body is ${bodyBytes(envelope)} bytes; this adapter takes ${this.maxSize}`);
    const targets = recipients ?? [envelope.to];
    for (const t of targets) if (!AGENT_RE.test(t)) throw new BusError('bad_address', `bad address ${t}`);
    const seen = this._sent.get(envelope.id);
    if (seen && targets.some(t=>!seen.recipients.includes(t))) {
      throw new BusError('unconfirmed_recipient','the existing Slack post does not address these recipients');
    }
    if (seen) return { adapter: this.name, id: envelope.id, ref: `slack:${seen.channel}/${seen.ts}`, duplicate: true, delivered: targets };

    const channelId=await this._deliveryChannel(envelope,system);
    if (location && location.channelId!==channelId) throw new BusError('room_conflict','the Slack destination changed');
    const threadTs=location ? location.threadTs : await this._threadTs(channelId,envelope.thread);
    const params = {
      channel: channelId, text: escapeText(toText(envelope, { meta: false })), mrkdwn: false, parse: 'none', link_names: false,
      username: this._display(), icon_emoji: this.iconEmoji ?? undefined, thread_ts: threadTs ?? undefined,
      metadata: { event_type: EVT_ENVELOPE, event_payload: { v: 1, envelope: JSON.stringify(envelope), recipients: targets } },
    };
    let res;
    try {
      res = await this._post(channelId, params);
    } catch (err) {
      const code = this._slackCode(err);
      if (code === 'is_archived') throw new BusError('room_archived', `room ${envelope.room} is archived`);
      if (code === 'channel_not_found' && envelope.room) throw new BusError('no_room', `no room ${envelope.room}`);
      throw err;
    }
    this._sent.set(envelope.id, { channel: channelId, ts: res.ts, recipients:[...targets] });
    if (this._sent.size > 5000) this._sent.delete(this._sent.keys().next().value);
    const root = threadTs ?? res.ts;
    this._threadRoots.set(`${channelId}|${envelope.thread}`, root);
    this._noteRoot(channelId, root);
    this._touch();
    return { adapter: this.name, id: envelope.id, ref: `slack:${channelId}/${res.ts}`, duplicate: false, delivered: targets };
  }

  // ---------- reading ----------
  _drop(reason) {
    this.dropped[reason] = (this.dropped[reason] ?? 0) + 1;
    return null;
  }

  /** The envelope of a thread's root message (null when the root is not ours), for a person's reply. */
  async _rootEnvelope(channelId, ts) {
    const key = `${channelId}|${ts}`;
    if (this._rootEnv.has(key)) return this._rootEnv.get(key);
    let env = null;
    try {
      const r = await this._api('conversations.replies', { channel: channelId, ts, limit: 1, include_all_metadata: true });
      const me = await this._who();
      const root = r.messages?.[0];
      env = root && this._isOurs(root, me) ? this._payloadOf(root)?.envelope ?? null : null;
    } catch (err) {
      if (!PERMANENT.has(this._slackCode(err))) throw err; // not cached: the next read asks again
      this._debug(`root lookup: ${err.message}`);
    }
    this._rootEnv.set(key, env);
    return env;
  }

  /** One Slack message as { ts, envelope, recipients, raw }, or null when it is not an accepted bus message. */
  async _decode(msg, ch) {
    if (!msg || typeof msg.ts !== 'string' || !TS_RE.test(msg.ts)) return null;
    if (msg.subtype && !['bot_message', 'thread_broadcast'].includes(msg.subtype)) return null;
    const me = await this._who();
    const ours = this._isOurs(msg, me);
    const type = msg.metadata?.event_type;
    if (type === EVT_MEMBER || type === EVT_ROOM_META) return null;
    const base = { ts: msg.ts, thread_ts: msg.thread_ts ?? null };
    if (type === EVT_ENVELOPE) {
      if (!ours) return this._drop('metadata_from_another_author');
      const p = this._payloadOf(msg);
      if (!p) return this._drop('bad_metadata');
      return { ...base, envelope: p.envelope, recipients: p.recipients, raw: { adapter: this.name, channel: ch.id, ts: msg.ts, edit_ts:msg.edited?.ts, user: msg.user ?? null, bot_id: msg.bot_id ?? null, agent: p.envelope.from } };
    }
    // No metadata: a person's message, or one of ours whose metadata is missing.
    const text = unescapeText(String(msg.text ?? ''));
    const markerShaped = /^\S+: \S/.test(text);
    let agent = null;
    if (!ours) {
      // Only a message Slack itself attributes to a human user id in the `users` map is a person. A bot (ours with
      // no metadata is handled above, any other app's here), a message with no user, and an unmapped user never are.
      if (msg.bot_id || !msg.user) return markerShaped ? this._drop('foreign_bot') : null;
      agent = this.byUser.get(msg.user) ?? null;
      if (!agent) { this._debug(`dropped a message from unmapped user ${msg.user}`); return this._drop('unmapped_user'); }
    } else if (!markerShaped) {
      return null;
    }
    let to = null;
    let thread;
    if (msg.thread_ts && msg.thread_ts !== msg.ts) {
      const root = await this._rootEnvelope(ch.id, msg.thread_ts);
      if (root) { to = root.from; thread = root.thread; }
    }
    to ??= ch.roomName ?? this.humanTo;
    const defaults = { to, room: ch.roomName ?? null, thread, id: `slack:${ch.id}:${msg.ts}`, ts: tsToIso(msg.ts) };
    let envelope = null;
    if (markerShaped) {
      try {
        if (!to) return this._drop('no_recipient');
        envelope = parseText(text, { markers: this.markers, defaults });
      } catch {
        envelope = null; // not a marker line: a person's plain text (below), or chat for people
      }
      // A person's text that merely looks like `Name: WORD ...` is plain text from the authenticated person, never from `Name`.
      if (envelope && !ours) {
        if (envelope.from !== agent) envelope = null;
        else envelope = createEnvelope({ ...envelope, id: defaults.id, ts: defaults.ts, room: defaults.room, via: [], session_auth: undefined, protocol: undefined, v: undefined });
      }
    }
    if (!envelope) {
      if (ours) return null;
      // A person's plain text: an ASK (or a command word) to the addressed agent, else to whoever started the thread,
      // the room, or `human_to`. Parsing only; the text is data like any other.
      const plain = text.startsWith(`${agent}: `) ? text.slice(agent.length + 2) : text;
      const parsed = parsePersonText(plain, { isAgent: (id) => (this.agentIds ? this.agentIds.has(id) : true), maxBody: Math.min(this.maxSize, 3000) });
      if (!parsed) return null;
      const target = parsed.to ?? to;
      if (!target) return this._drop('no_recipient');
      try {
        envelope = createEnvelope({
          id: defaults.id, from: agent, to: target, room: defaults.room, thread: thread ?? `s-${msg.thread_ts ?? msg.ts}`, marker: parsed.marker,
          subject: parsed.subject, body: parsed.body, needs: parsed.marker === 'ASK' || parsed.marker === 'STATUS' ? 'answer' : 'none', ts: defaults.ts,
        }, { markers: this.markers });
      } catch {
        return this._drop('invalid_person_text');
      }
      to = target;
    }
    const raw = { adapter: this.name, channel: ch.id, ts: msg.ts, edit_ts:msg.edited?.ts, user: msg.user ?? null, bot_id: msg.bot_id ?? null, agent: envelope.from, person: !ours };
    return { ...base, envelope, recipients: envelope.to === ch.roomName ? null : [envelope.to], raw };
  }

  _scheduleRelist() {
    if (this.#relistTimer) return;
    this.#relistTimer = setTimeout(() => {
      this.#relistTimer = null;
      this._roomList = null;
      this._lastRelist = Date.now();
      for (const sub of this.#subs) sub.nudge(null);
    }, 500);
    this.#relistTimer.unref?.();
  }

  _knownChannel(id) {
    if (id === this._chanIds.get(`#${this.channelName}`)) return true;
    const entry = this._roomList?.list.find((c) => c.id === id);
    return !!(entry && parseTopic(entry.topic?.value));
  }

  async _memberChannels() {
    if (!this._roomList || Date.now() - this._roomList.at >= this.listTtlMs) this._roomList = { at: Date.now(), list: await this._listChannels({ member: true }) };
    return this._roomList.list;
  }

  async _targets({ room } = {}) {
    const out = [];
    if (this.channelName) {
      try {
        out.push({ id: await this._defaultChannel(), roomName: null });
      } catch (err) {
        if (err.code !== 'no_channel') throw err;
        this._debug(`shared channel: ${err.message}`);
      }
    }
    const floor = Math.floor(Date.now() / 1000) - this.lookbackSeconds;
    for (const c of await this._memberChannels()) {
      if (!parseTopic(c.topic?.value)) continue;
      if (room !== undefined && room !== null && c.name !== room) continue;
      if (c.is_archived && room !== c.name && Math.floor((c.updated ?? 0) / 1000) < floor) continue; // long archived: not scanned
      out.push({ id: c.id, roomName: c.name });
    }
    return out;
  }

  /** Decoded messages of one channel with ts after `since`: top-level ones, then thread replies. */
  async _readChannel(ch, since, { targeted = false, targetedRoot = null } = {}) {
    const floor = since ?? '0';
    // The first read of a channel in this process looks back, to find threads whose root is older than `since`.
    const oldest = since && !this._scanned.has(ch.id) ? tsMinus(since, this.lookbackSeconds) : floor;
    const msgs = await this._pages('conversations.history', { channel: ch.id, oldest, include_all_metadata: true }, 'messages');
    this._scanned.add(ch.id);
    const me = await this._who();
    const found = new Map();
    const replyRoots = new Set();
    const seenInHistory = new Set();
    for (const m of msgs) {
      seenInHistory.add(m.ts);
      if (cmpTs(m.ts, floor) > 0) {
        found.set(m.ts, m);
        if (!m.thread_ts && this._isOurs(m, me) && this._payloadOf(m)) this._noteRoot(ch.id, m.ts); // a thread's first message
      }
      if (m.reply_count > 0 && m.latest_reply && cmpTs(m.latest_reply, floor) > 0) { replyRoots.add(m.ts); this._noteRoot(ch.id, m.ts); }
    }
    const dirty = this.#dirtyRoots.get(ch.id);
    if (dirty?.size) {
      for (const root of dirty) replyRoots.add(root);
      this.#dirtyRoots.delete(ch.id);
    }
    if (targetedRoot) replyRoots.add(targetedRoot);
    const cutoff = Date.now() - 2 * DAY * 1000;
    for (const [root, at] of this._roots.get(ch.id) ?? []) {
      if (at < cutoff) this._roots.get(ch.id).delete(root);
      else if (!targeted && !seenInHistory.has(root)) replyRoots.add(root);
    }
    for (const root of replyRoots) {
      let replies;
      try {
        replies = await this._pages('conversations.replies', { channel: ch.id, ts: root, oldest: floor, include_all_metadata: true }, 'messages');
      } catch (err) {
        if (!PERMANENT.has(this._slackCode(err))) throw err;
        this._debug(`replies: ${err.message}`);
        continue;
      }
      let fresh = 0;
      for (const m of replies) if (m.ts !== root && cmpTs(m.ts, floor) > 0) { found.set(m.ts, m); fresh++; }
      if (fresh) this._noteRoot(ch.id, root);
    }
    const out = [];
    for (const m of [...found.values()].sort((a, b) => cmpTs(a.ts, b.ts))) {
      const d = await this._decode(m, ch);
      if (d) out.push(d);
    }
    return out;
  }

  async _isMember(roomName, address) {
    const ch = await this._roomInfo(roomName, { fresh: false });
    return (await this._ledger(ch.id, { fresh: false })).get(address)?.status === 'member' || (await this._realMembers(ch.id)).includes(address);
  }

  async history({ address, box = 'inbox', thread, room } = {}, since, opts = {}) {
    const who = address ?? this.agent;
    const key = JSON.stringify([this._gen, who, box, thread ?? null, room ?? null, since ?? null]);
    const hit = !opts.targeted && this._reads.get(key);
    if (hit && Date.now() - hit.at < this.readCacheMs) return hit.items;
    const { items, channels } = await this._history(who, box === 'outbox' ? 'outbox' : 'inbox', thread, room, since, opts);
    if (!opts.targeted) this._reads.set(key, { at: Date.now(), items, channels });
    return items;
  }

  async _history(who, box, thread, room, since, opts = {}) {
    const byId = new Map();
    const channels = new Set();
    const targets = await this._targets({ room });
    const scoped = opts.targeted && opts.channel ? targets.filter((t) => t.id === opts.channel) : targets;
    for (const ch of scoped) {
      channels.add(ch.id);
      let decoded;
      try {
        decoded = await this._readChannel(ch, since, {
          targeted: !!opts.targeted,
          targetedRoot: opts.targeted && opts.channel === ch.id ? opts.threadTs ?? null : null,
        });
      } catch (err) {
        if (!PERMANENT.has(this._slackCode(err))) throw err; // fail the whole read rather than return a short one
        this._debug(`skipping a channel: ${err.message}`);
        continue;
      }
      for (const d of decoded) {
        const env = d.envelope;
        if (thread && env.thread !== thread) continue;
        if (room !== undefined && env.room !== room) continue;
        if (box === 'outbox') {
          if (d.raw.agent !== who) continue;
        } else if (d.recipients) {
          if (!d.recipients.includes(who)) continue;
        } else if (env.room && env.to === env.room) {
          if (who === env.from || !(await this._isMember(env.room, who).catch((err) => { if (err.code === 'no_room') return false; throw err; }))) continue;
        } else if (env.to !== who) continue;
        const prior = byId.get(env.id);
        if (!prior || cmpTs(d.ts, prior.ts) < 0) byId.set(env.id, d);
      }
    }
    return {
      items: [...byId.values()].sort((a, b) => cmpTs(a.ts, b.ts)).map((d) => ({ envelope: d.envelope, raw: d.raw, cursor: d.ts })),
      channels,
    };
  }

  admittedAt(raw) { return TS_RE.test(raw?.ts) ? Math.max(Number(raw.ts),Number(raw.edit_ts ?? raw.ts))*1000 : NaN; }

  identity(raw) {
    return raw?.agent ?? `untrusted:${raw?.user ?? raw?.bot_id ?? 'unknown'}`;
  }

  /** 'person' only for a message Slack attributed to a human user id in `users` (set in _decode, nowhere else). */
  senderKind(raw) {
    return raw?.person === true ? 'person' : 'agent';
  }

  // ---------- push: Socket Mode as a wake-up, history as the truth ----------
  async subscribe(filter, onInbound) {
    let cursor = filter.since;
    // Nothing for this agent yet: start a minute back, so a quiet start does not re-read the whole history each poll.
    if (cursor === undefined) cursor = (await this.history(filter)).at(-1)?.cursor ?? `${Math.max(0, Math.floor(Date.now() / 1000) - 60)}.000000`;
    let open = true;
    let running = false;
    let again = false;
    let nextHint = null;
    let timer = null;
    const delivered = new Set();
    const pump = async (hint = null) => {
      if (!open) return;
      if (running) {
        again = true;
        nextHint = null; // multiple wake-ups during one pump fall back to a full scan
        return;
      }
      running = true;
      let currentHint = hint;
      try {
        do {
          again = false;
          const useTargeted = Boolean(currentHint?.channel);
          if (useTargeted) this._touchChannel(currentHint.channel, currentHint.threadTs ?? null);
          else this._touch();
          const items = await this.history(filter, cursor, useTargeted ? { targeted: true, channel: currentHint.channel, threadTs: currentHint.threadTs ?? null } : {});
          for (const item of items) {
            if (!open) break;
            if (delivered.has(item.envelope.id)) {
              cursor = item.cursor;
              continue;
            }
            await onInbound(item);
            delivered.add(item.envelope.id);
            if (delivered.size > 2000) delivered.delete(delivered.values().next().value);
            cursor = item.cursor;
          }
          currentHint = nextHint;
          nextHint = null;
        } while (again && open);
      } catch (err) {
        this._debug(`subscription read failed: ${err.message}`);
      } finally {
        running = false;
      }
    };
    const schedule = () => {
      if (!open) return;
      timer = setTimeout(tick, this.pollMs);
      timer.unref?.();
    };
    const tick = async () => {
      await pump(null);
      schedule();
    };
    const close = () => {
      open = false;
      clearTimeout(timer);
      timer = null;
      this.#subs.delete(sub);
      if (this.#subs.size === 0) this._stopSocket();
    };
    const sub = { nudge: (hint = null) => { void pump(hint); }, close };
    this.#subs.add(sub);
    this._startSocket();
    schedule();
    return { close };
  }

  _startSocket() {
    if (this.#socket || !this.#env[ENV_APP]) return;
    this.#socket = new SocketModeClient({
      openUrl: () => this._socketUrl(),
      WebSocketImpl: this.#WS ?? globalThis.WebSocket,
      minDelayMs: this.reconnect.minMs,
      maxDelayMs: this.reconnect.maxMs,
      debug: (m) => this._debug(m),
      onEvent: (payload) => {
        const ev = payload?.event;
        if (ev?.type !== 'message') return;
        const channel = typeof ev.channel === 'string' ? ev.channel : null;
        const threadTs = typeof ev.thread_ts === 'string' && ev.thread_ts !== ev.ts ? ev.thread_ts : null;
        // An event from a channel that is not a room we know (a room made or joined elsewhere, or one whose
        // tag was not yet written): look the list up again. At most twice a second; a later event inside
        // that window schedules one more look, so the last event of a burst is never missed.
        if (this._roomList && channel && !this._knownChannel(channel)) {
          if (Date.now() - this._lastRelist >= 500) { this._roomList = null; this._lastRelist = Date.now(); } else this._scheduleRelist();
        }
        if (channel) this._touchChannel(channel, threadTs);
        const hint = channel ? { channel, threadTs } : null;
        for (const s of this.#subs) s.nudge(hint);
      },
      onState: (state, info) => {
        this.socketState = state;
        if (state === 'connected') {
          if (info.reconnect) this.reconnects++;
          for (const s of this.#subs) s.nudge(null); // catch up on anything sent while we were away
        } else if (state === 'failed') {
          this._debug(`socket stopped: ${info.error}; polling continues`);
        }
      },
    });
    this.#socket.start();
  }

  _stopSocket() {
    clearTimeout(this.#relistTimer);
    this.#relistTimer = null;
    this.#socket?.stop();
    this.#socket = null;
  }

  /** Close the connection and every subscription's timer (for a process that is done). */
  async close() {
    for (const sub of [...this.#subs]) sub.close();
    this._stopSocket();
  }

  async _socketUrl() {
    let res;
    try {
      res = await this._api('apps.connections.open', {}, { app: true });
    } catch (err) {
      if (FATAL_SOCKET.has(this._slackCode(err))) err.fatal = true;
      throw err;
    }
    const url = res.url;
    let ok = false;
    try {
      const u = new URL(url);
      ok = (u.protocol === 'wss:' && (u.hostname === 'slack.com' || u.hostname.endsWith('.slack.com'))) || (u.protocol === 'ws:' && isLoopback(this.base) && isLoopback(url));
    } catch { /* not a URL */ }
    if (!ok) { const e = new BusError('bad_response', 'Slack returned a WebSocket address that is not on slack.com'); e.fatal = true; throw e; }
    if (this.#lastSocketUrl && this.#lastSocketUrl !== url) {
      this.#secrets.delete(this.#lastSocketUrl);
      unregisterSecret(this.#lastSocketUrl);
    }
    this.#lastSocketUrl = url;
    this.#secrets.add(url);
    registerSecret(url);
    return url;
  }

  // ---------- rooms ----------
  async createRoom({ name, purpose = '', subject = null, private: priv = false, refs = [] } = {}) {
    if (!ROOM_RE.test(name ?? '')) throw new BusError('bad_room_name', `room name must match ${ROOM_RE}`);
    const cleanRefs = validateRefs(refs, { code: 'bad_room_refs', label: 'room refs' });
    let created = false;
    let ch;
    try {
      ch = (await this._api('conversations.create', { name, is_private: !!priv })).channel;
      created = true;
    } catch (err) {
      if (this._slackCode(err) !== 'name_taken') throw err;
    }
    if (created) {
      // The topic is the room tag and is written last: a creator that lost the race waits for it, so
      // the purpose and the owner's membership are already in place when it sees the room.
      this._chanIds.set(name, ch.id);
      this._roomList = null;
      await this._ledgerPost(ch.id, this.agent, 'member', 'created the room');
      if (cleanRefs.length) await this._postRoomMeta(ch.id, cleanRefs);
      if (purpose) await this._api('conversations.setPurpose', { channel: ch.id, purpose: purpose.slice(0, 250) });
      await this._api('conversations.setTopic', { channel: ch.id, topic: makeTopic({ owner: this.agent, subject }) });
      return { room: this._roomObject(await this._info(ch.id), cleanRefs), created: true };
    }
    // The name is taken: look the channel up. The creator may still be setting its topic, so wait longer than minIntervalMs.
    const stepMs = Math.max(50, Math.ceil((this.minIntervalMs * 2) / 4));
    let orphan = null;
    for (let i = 0; i < 8; i++) {
      const found = await this._findByName(name);
      if (found && parseTopic(found.topic?.value)) {
        this._chanIds.set(name, found.id);
        return { room: this._roomObject(found, await this._roomRefs(found.id, { fresh: true })), created: false };
      }
      if (found && i >= 4) { orphan = found; break; }
      await this.#sleep(stepMs);
    }
    // A channel this bot created but never tagged: a creation that failed part way. Finish it.
    if (orphan && orphan.creator && orphan.creator === (await this._who()).user_id) {
      const ledger = await this._ledger(orphan.id);
      const owner = [...ledger].find(([, v]) => v.status === 'member')?.[0];
      if (owner === undefined || owner === this.agent) {
        this._chanIds.set(name, orphan.id);
        if (owner === undefined) await this._ledgerPost(orphan.id, this.agent, 'member', 'created the room');
        const existingRefs = this._ledgers.get(orphan.id)?.refs ?? [];
        if (cleanRefs.length && !existingRefs.length) await this._postRoomMeta(orphan.id, cleanRefs);
        const finalRefs = existingRefs.length ? existingRefs : cleanRefs;
        if (purpose && !orphan.purpose?.value) await this._api('conversations.setPurpose', { channel: orphan.id, purpose: purpose.slice(0, 250) });
        await this._api('conversations.setTopic', { channel: orphan.id, topic: makeTopic({ owner: this.agent, subject }) });
        this._roomList = null;
        return { room: this._roomObject(await this._info(orphan.id), finalRefs), created: true };
      }
    }
    throw new BusError('name_taken', `a channel named ${name} exists and is not an agent-bus room`);
  }

  async updateRoom({ name, purpose, subject, refs } = {}) {
    const ch = await this._roomInfo(name);
    if (ch.is_archived) throw new BusError('room_archived', `room ${name} is archived`);
    const current = this._roomObject(ch, await this._roomRefs(ch.id, { fresh: true }));
    if (current.owner !== this.agent && !this.admins.includes(this.agent)) {
      throw new BusError('forbidden', `only the owner or an admin may update ${name}`);
    }
    const cleanRefs = refs !== undefined ? validateRefs(refs, { code: 'bad_room_refs', label: 'room refs' }) : undefined;
    if (purpose !== undefined) await this._api('conversations.setPurpose', { channel: ch.id, purpose: String(purpose).slice(0, 250) });
    if (subject !== undefined) await this._api('conversations.setTopic', { channel: ch.id, topic: makeTopic({ owner: current.owner ?? this.agent, subject }) });
    if (cleanRefs !== undefined) await this._postRoomMeta(ch.id, cleanRefs);
    this._roomCache.delete(name);
    this._roomList = null;
    this._touch();
    return this._roomObject(await this._info(ch.id), cleanRefs ?? current.refs);
  }

  async invite(name, addresses) {
    const ch = await this._roomInfo(name);
    if (ch.is_archived) throw new BusError('room_archived', `room ${name} is archived`);
    const ledger = await this._ledger(ch.id);
    if (ledger.get(this.agent)?.status !== 'member') throw new BusError('not_member', `${this.agent} is not a member of ${name}`);
    const out = [];
    for (const address of addresses) {
      if (!AGENT_RE.test(address)) { out.push({ address, status: 'invalid_address' }); continue; }
      const slackId = this._slackIdFor(address);
      if (slackId) {
        try {
          await this._api('conversations.invite', { channel: ch.id, users: slackId });
          out.push({ address, status: 'invited' });
        } catch (err) {
          const code = this._slackCode(err);
          if (code === 'already_in_channel') out.push({ address, status: 'already_member' });
          else if (['user_not_found', 'cant_invite', 'cant_invite_self', 'user_is_bot'].includes(code)) out.push({ address, status: 'invalid_address' });
          else throw err;
        }
        continue;
      }
      const cur = ledger.get(address)?.status;
      if (cur === 'member') out.push({ address, status: 'already_member' });
      else if (cur === 'invited') out.push({ address, status: 'already_invited' });
      else {
        await this._ledgerPost(ch.id, address, 'invited', `was invited by ${this.agent}`);
        out.push({ address, status: 'invited' });
      }
    }
    return out;
  }

  async join(name) {
    const ch = await this._roomInfo(name);
    if (ch.is_archived) throw new BusError('room_archived', `room ${name} is archived`);
    const cur = await this._status(ch.id, this.agent);
    if (cur !== 'member') {
      if (cur !== 'invited' && ch.is_private) throw new BusError('not_invited', `${name} is private: ask a member to invite ${this.agent}`);
      if (!ch.is_private && !ch.is_member) { await this._api('conversations.join', { channel: ch.id }); this._roomList = null; }
      await this._ledgerPost(ch.id, this.agent, 'member', 'joined');
    }
    return this._roomObject(ch, await this._roomRefs(ch.id));
  }

  async leave(name) {
    const ch = await this._roomInfo(name);
    // The bot stays in the channel: it posts for every agent, so only this agent's ledger entry changes.
    if (!ch.is_archived && (await this._status(ch.id, this.agent)) === 'member') await this._ledgerPost(ch.id, this.agent, 'left', 'left');
    return this._roomObject(ch, await this._roomRefs(ch.id));
  }

  async archive(name) {
    const ch = await this._roomInfo(name);
    const refs = await this._roomRefs(ch.id);
    const room = this._roomObject(ch, refs);
    if (room.owner !== this.agent && !this.admins.includes(this.agent)) throw new BusError('forbidden', `only the owner or an admin may archive ${name}`);
    if (!ch.is_archived) {
      try { await this._api('conversations.archive', { channel: ch.id }); } catch (err) { if (this._slackCode(err) !== 'already_archived') throw err; }
    }
    this._roomCache.delete(name);
    this._roomList = null;
    this._touch();
    return this._roomObject(await this._roomInfo(name), refs);
  }

  async members(name) {
    const ch = await this._roomInfo(name);
    const out = new Map();
    for (const [address, v] of await this._ledger(ch.id)) out.set(address, { address, status: v.status });
    for (const address of await this._realMembers(ch.id)) out.set(address, { address, status: 'member' });
    return [...out.values()];
  }

  async listRooms({ state } = {}) {
    const channels = (await this._listChannels({ member: true })).filter((c) => parseTopic(c.topic?.value));
    const rooms = await Promise.all(channels.map(async (c) => this._roomObject(c, await this._roomRefs(c.id))));
    return rooms.filter((r) => !state || r.state === state).sort((a, b) => a.name.localeCompare(b.name));
  }
}
