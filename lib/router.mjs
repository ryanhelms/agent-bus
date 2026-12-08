import { AGENT_RE, ID_RE, ROOM_RE, bodyBytes, createEnvelope, defaultThread, problems } from './envelope.mjs';
import { BusError } from './errors.mjs';
import { CONTROL_MARKERS, DEFAULT_RECEIPT_MARKERS, ENROLL_MARKERS, NEVER_RECORD_MARKERS } from './markers.mjs';
import { PERSON_MARKERS } from './person.mjs';
import { formatLine, parseLine } from './machine-line.mjs';
import { scanFields } from './secrets.mjs';
import { localDay, nextOpen, withinHours } from './hours.mjs';
import { asArray, globMatch } from './util.mjs';

const RECEIPT_MAX_PER_CALL = 5;
const RECEIPT_MAX_AGE_MS = 10 * 60_000;
const RECEIPT_MAX_TRIES = 3;
const RECEIPT_BACKOFF_MS = 2000;

/**
 * The router: the one place that applies policy. It knows envelopes and configuration, never a
 * product. Outbound it validates, checks the allowlist, refuses secrets and oversize bodies,
 * queues record markers, resolves recipients through the registry, stops loops, and hands the
 * envelope to each adapter. Inbound it checks identity, allowlist, expiry, addressing and room
 * membership before an agent sees a message.
 *
 * Not built yet (kept as config keys and documented): digest batching, splitting a long body,
 * per-sender rate limits.
 */
export class Router {
  constructor({ config, adapters, self, state, sink, now = () => new Date(), version = null }) {
    this.config = config;
    this.version = version; // this plugin's commit, sent as the envelope's `v`
    this.adapters = adapters; // Map name -> adapter, each bound to `self`
    this.self = self;
    this.state = state;
    this.sink = sink;
    this.now = now;
  }

  // ---------- registry ----------
  get agents() { return this.config.registry.agents ?? {}; }
  get roles() { return this.config.registry.roles ?? {}; }
  get closed() { return Object.keys(this.agents).length > 0; }
  /** The configured markers plus the ones a person's text becomes: a config list replaces the defaults, and must not drop those. */
  get markers() { return [...new Set([...this.config.markers, ...PERSON_MARKERS])]; }

  _needSelf() {
    if (!this.self) throw new BusError('no_agent', 'no agent identity: set AGENT_BUS_AGENT or "agent" in the config');
    return this.self;
  }

  holders(role) { return asArray(this.roles[role]); }
  holdsRole(agent, role) { return this.holders(role).includes(agent); }
  /** Registry `approvers`: the people who may grant credentials. An entry marked kind "agent" never counts. */
  isApprover(id = this.self) {
    return !!id && asArray(this.config.registry.approvers).includes(id) && this.agents[id]?.kind !== 'agent';
  }

  _isAgentOrRole(name) { return name in this.agents || name in this.roles; }

  /** Agent ids a `to` names. */
  resolveAgents(to) {
    if (to in this.agents) return [to];
    if (to in this.roles) return this.holders(to);
    if (this.closed) throw new BusError('unknown_recipient', `${to} is not in the registry (agents or roles)`);
    return [to];
  }

  addressFor(agent, adapter) {
    return this.agents[agent]?.addresses?.[adapter.name] ?? (adapter.capabilities().agent_id_addresses ? agent : undefined);
  }

  agentForAddress(address, adapter) {
    for (const [id, a] of Object.entries(this.agents)) if (a.addresses?.[adapter.name] === address) return id;
    return adapter.capabilities().agent_id_addresses ? address : null;
  }

  agentForIdentity(identity, adapter) {
    if (adapter.capabilities().agent_id_addresses) return AGENT_RE.test(identity) ? identity : null;
    for (const [id, a] of Object.entries(this.agents)) if (asArray(a.identities?.[adapter.name]).includes(identity)) return id;
    return null;
  }

  _listed(list, agent = this.self) {
    const l = asArray(list);
    return l.includes('*') || l.includes(agent) || Object.keys(this.roles).some((r) => l.includes(r) && this.holdsRole(agent, r));
  }

  _mayCreate() { return this._listed(this.config.rooms.create_by); }
  _isAdmin() { return this._listed(this.config.rooms.admins) && asArray(this.config.rooms.admins).length > 0; }

  // ---------- outbound ----------
  _activeAdapters(names, env, reasons) {
    const out = [];
    for (const name of names) {
      const a = this.adapters.get(name);
      if (!a) { reasons.push({ adapter: name, reason: 'not_configured' }); continue; }
      if (this.state.isPaused(name)) { reasons.push({ adapter: name, reason: 'paused' }); continue; }
      if (env?.via.includes(name)) { reasons.push({ adapter: name, reason: 'loop' }); continue; }
      out.push(a);
    }
    return out;
  }

  _checkAllowed(env, opts = {}) {
    if (ENROLL_MARKERS.includes(env.marker)) {
      // Policy, not the allowlist: anyone may ask (a new agent is not in the registry yet); only an approver grants or records an approval.
      // The one other way in is a standing approval: a rule in registry.auto_approve that the owner wrote, applied by the enrollment code.
      const standing = opts.enrollAuto === true && asArray(this.config.registry.auto_approve).length > 0;
      if (env.marker !== 'ENROLL-REQUEST' && !this.isApprover(env.from) && !standing) throw new BusError('not_approver', `${env.from} is not an approver (registry approvers): only a listed person may send ${env.marker}`);
      return;
    }
    if (!this.closed) return;
    const entry = this.agents[env.from];
    if (!entry) throw new BusError('unknown_sender', `${env.from} is not in the registry`);
    const may = entry.may_send ?? [];
    if (may !== '*' && !may.includes(env.marker)) throw new BusError('not_allowed', `${env.from} may not send ${env.marker} (registry may_send)`);
  }

  /**
   * Send one message. Options: to, marker, subject, body, thread, room, refs, reply_to, needs,
   * ttl, record (also queue a record), adapters (limit the routes), via (adapters the message has
   * already crossed: a bridge that relays a message sets it, and the router never sends it back).
   * `internal` and `system` are for the router's own room messages.
   */
  async send(opts) {
    const self = this._needSelf();
    const { marker, subject, body = '', refs = [], reply_to = null, needs = 'none', via = [], internal = false, system = false } = opts;
    const ttl = opts.ttl ?? (needs === 'answer' ? this.config.ttl_defaults?.[marker] ?? null : null);
    let { to, room = null } = opts;
    if (ENROLL_MARKERS.includes(marker)) {
      if (!opts.enroll) throw new BusError('enroll_only', `${marker} is sent by \`agent-bus enroll\`, not by hand`);
      if (!this.config.markers.includes(marker)) throw new BusError('bad_config', `add ${ENROLL_MARKERS.join(', ')} to "markers" in your config: enrollment needs them`);
    }
    if (NEVER_RECORD_MARKERS.includes(marker) && opts.record) throw new BusError('not_recordable', `${marker} is never written to the record queue`);
    if (!room && to && !this._isAgentOrRole(to) && ROOM_RE.test(to) && this.state.getRoom(to)) room = to;
    if (room && (to === undefined || to === '-')) to = room;
    const env = createEnvelope({ from: self, to, room, marker, subject, body, thread: opts.thread, refs, reply_to, needs, ttl, via, v: this.version }, { markers: this.config.markers, now: this.now });

    if (!internal) this._checkAllowed(env, opts);
    const hits = scanFields({ subject: env.subject, body: env.body, refs: env.refs });
    if (hits.length) {
      throw new BusError('secret_detected', `refused: the message looks like it contains a secret (${[...new Set(hits.map((h) => h.rule))].join(', ')} in ${[...new Set(hits.map((h) => h.field))].join(', ')}). Nothing was sent; remove it and link to where it is kept.`, { hits });
    }

    let roomRec = null;
    if (env.room) {
      roomRec = this.state.getRoom(env.room);
      if (!roomRec) throw new BusError('no_room', `no room ${env.room}`);
      if (roomRec.state !== 'open' && !system) throw new BusError('room_archived', `room ${env.room} is archived`);
    }
    const agentsToNotify = env.room ? [] : this.resolveAgents(env.to);

    const result = { envelope: env, delivered: [], skipped: [], failed: [], missing: [], record: null, notices: [], auto_archived: [] };
    const names = roomRec ? Object.keys(roomRec.adapters).filter((n) => roomRec.adapters[n].address) : opts.adapters ?? this.config.routes;
    const active = this._activeAdapters(names, env, result.skipped);
    if (active.length === 0) throw new BusError('no_adapter', `no adapter can carry this message (${result.skipped.map((s) => `${s.adapter}: ${s.reason}`).join(', ') || 'none configured'})`, result);

    const limit = Math.min(this.config.limits.max_body_bytes, ...active.map((a) => a.capabilities().max_size));
    if (bodyBytes(env) > limit) throw new BusError('too_large', `body is ${bodyBytes(env)} bytes; the limit is ${limit}. Shorten it or link to a document.`);

    // The record comes first: a message that exists only in chat is not a request.
    if (!NEVER_RECORD_MARKERS.includes(env.marker) && (opts.record || this.config.record.markers.includes(env.marker))) result.record = this.sink.write(env);

    for (const adapter of active) {
      let recipients;
      try {
        recipients = await this._recipients(env, adapter, { system, result });
      } catch (err) {
        result.failed.push({ adapter: adapter.name, code: err.code ?? 'error', message: err.message });
        continue;
      }
      try {
        const receipt = await adapter.send(Object.freeze({ ...env, via: Object.freeze([...env.via, adapter.name]) }), { recipients, system });
        result.delivered.push({ adapter: adapter.name, receipt });
      } catch (err) {
        result.failed.push({ adapter: adapter.name, code: err.code ?? 'error', message: err.message });
      }
    }

    for (const agent of agentsToNotify) {
      const note = this._quietNotice(agent, env);
      if (note) result.notices.push(note);
    }
    const codes = new Set(result.failed.map((f) => f.code));
    if (result.delivered.length === 0 && codes.size === 1) throw new BusError([...codes][0], result.failed[0].message, result);
    if (result.delivered.length === 0) throw new BusError('delivery_failed', `no adapter accepted the message: ${result.failed.map((f) => `${f.adapter}: ${f.code}: ${f.message}`).join('; ')}`, result);
    if (env.room && !internal) this.state.touchRoom(env.room, this.now().toISOString());
    if (!internal && this.config.rooms.archive_on_markers.includes(env.marker)) await this._autoArchive(env, result);
    return result;
  }

  /** Addresses on `adapter` that should get `env`. */
  async _recipients(env, adapter, { system, result }) {
    const myAddress = this.addressFor(this.self, adapter);
    if (env.room && env.to === env.room) {
      if (!adapter.capabilities().rooms) throw new BusError('rooms_unsupported', `${adapter.name} has no rooms`);
      const members = await adapter.members(env.room);
      return members.filter((m) => m.status === 'member' && m.address !== myAddress).map((m) => m.address);
    }
    const agents = env.room ? [env.to] : this.resolveAgents(env.to);
    if (env.room && !system) {
      const members = await adapter.members(env.room);
      const addr = this.addressFor(env.to, adapter);
      if (!members.some((m) => m.address === addr && m.status === 'member')) throw new BusError('not_member', `${env.to} is not a member of ${env.room}`);
    }
    const out = [];
    for (const agent of agents) {
      const address = this.addressFor(agent, adapter);
      if (!address) { result.missing.push({ agent, adapter: adapter.name, reason: 'no_address' }); continue; }
      out.push(address);
    }
    if (out.length === 0) throw new BusError('no_recipient', `no address on ${adapter.name} for ${env.to}`);
    return out;
  }

  isUrgent(env) { return this.config.urgent_markers.includes(env.marker); }

  /** Is `env` held for this agent by quiet hours (it is delivered, but a watcher does not wake)? */
  isHeld(env, agent = this.self) {
    const hours = this.agents[agent]?.hours;
    return !!hours && !this.isUrgent(env) && !withinHours(hours, this.now());
  }

  _quietNotice(agent, env) {
    const hours = this.agents[agent]?.hours;
    if (!hours || this.isUrgent(env) || withinHours(hours, this.now())) return null;
    if (!this.state.once(`quiet.${this.self}.${agent}.${localDay(hours, this.now())}`)) return null;
    const open = nextOpen(hours, this.now());
    return `${agent} is outside quiet hours (${hours.start}-${hours.end} ${hours.tz ?? 'UTC'}). The message is delivered and will wake ${agent} ${open ? 'from ' + open.toISOString() : 'when its hours open'}. Silence until then is not a refusal.`;
  }

  async _autoArchive(env, result) {
    for (const room of this.state.listRooms({ state: 'open' }).filter((r) => r.subject && r.subject === env.subject)) {
      try {
        await this.archive(room.name);
        result.auto_archived.push(room.name);
      } catch (err) {
        result.notices.push(`could not archive ${room.name}: ${err.code ?? ''} ${err.message}`);
      }
    }
  }

  // ---------- inbound ----------
  _itemKey(adapter, item) {
    const id = item.envelope?.id;
    return typeof id === 'string' && ID_RE.test(id) ? id : `bad-${adapter.name}-${item.cursor}`;
  }

  _addressedToMe(env) {
    return env.to === this.self || this.holdsRole(this.self, env.to) || (env.room !== null && env.to === env.room);
  }

  async _accept(item, adapter, cache) {
    const env = item.envelope;
    const p = problems(env, { markers: this.markers });
    if (p.length) return 'invalid';
    if (env.from === this.self && env.to !== this.self) return 'own';
    const caps = adapter.capabilities();
    const ident = adapter.identity(item.raw);
    // Enrollment intake: an approver must see a request from an agent the registry does not list yet, and a
    // requester must see the grant it is waiting for. Only these two cases skip the registry checks.
    const intake = (env.marker === 'ENROLL-REQUEST' && this.isApprover()) || (env.marker === 'ENROLL-GRANT' && this.state.hasEnrollPending(this.self));
    if (caps.shared_identity) {
      if (this.config.gate_markers.includes(env.marker)) return 'gate_marker_over_shared_login';
    } else {
      const who = this.agentForIdentity(ident, adapter);
      if (!who && !intake) return 'unauthenticated';
      if (who && who !== env.from) return 'identity_mismatch';
    }
    // A message the adapter authenticated as a person (never read from the message) may not claim a registry agent's name.
    if (adapter.senderKind?.(item.raw) === 'person' && this.agents[env.from] && this.agents[env.from].kind !== 'person') return 'person_claims_agent';
    if (this.closed && !intake) {
      const entry = this.agents[env.from];
      if (!entry) return 'unknown_sender';
      const may = entry.may_send ?? [];
      if (!CONTROL_MARKERS.includes(env.marker) && !ENROLL_MARKERS.includes(env.marker) && may !== '*' && !may.includes(env.marker)) return 'not_allowed';
      if (env.marker === 'ENROLL-GRANT' && !this.isApprover(env.from)) return 'not_approver';
    }
    // For needs=answer the ttl is the sender's answer deadline (see `timeouts`), not the life of the message: a late answer is still wanted.
    if (env.ttl !== null && env.needs !== 'answer' && Date.parse(env.ts) + env.ttl * 1000 < this.now().getTime()) return 'expired';
    if (!this._addressedToMe(env)) return 'not_for_me';
    if (env.room && !CONTROL_MARKERS.includes(env.marker)) {
      const key = `${adapter.name}:${env.room}`;
      if (!cache.has(key)) {
        try { cache.set(key, await adapter.members(env.room)); } catch { cache.set(key, null); }
      }
      const members = cache.get(key);
      if (!members) return 'no_room';
      const mine = this.addressFor(this.self, adapter);
      const theirs = this.addressFor(env.from, adapter);
      if (members.find((m) => m.address === mine)?.status !== 'member') return 'not_member';
      const st = members.find((m) => m.address === theirs)?.status;
      if (st !== 'member' && st !== 'left') return 'sender_not_member';
    }
    return null;
  }

  /**
   * Messages for this agent that pass every check, oldest first. A message that fails is
   * marked handled with its reason (it will not be reconsidered) and listed under `rejected`.
   * Options: includeHandled, unhandled (every unhandled message, even one below the floor: a slower full read), thread, room, since (a cursor; applies to every adapter).
   */
  async receive({ includeHandled = false, unhandled = false, thread, room, since, dryRun = false } = {}) {
    const self = this._needSelf();
    const messages = [];
    const rejected = [];
    const skipped = [];
    const seen = new Set();
    const cache = new Map();
    for (const adapter of this._activeAdapters(this.config.routes, null, skipped)) {
      const address = this.addressFor(self, adapter);
      if (!address) continue;
      const floor = since ?? (includeHandled || unhandled ? undefined : this.state.floor(self, adapter.name));
      for (const item of await adapter.history({ address, box: 'inbox', thread, room }, floor)) {
        const key = this._itemKey(adapter, item);
        const handled = this.state.isHandled(self, key);
        if (handled && !includeHandled) continue; // `unhandled` reads from the start (past the floor) but still skips handled ones
        const reason = handled ? null : await this._accept(item, adapter, cache);
        if (reason) {
          if (!dryRun) this.state.markHandled(self, key, `rejected:${reason}`);
          rejected.push({ adapter: adapter.name, id: key, reason, from: item.envelope?.from });
          continue;
        }
        if (seen.has(key)) continue;
        seen.add(key);
        messages.push({ adapter: adapter.name, cursor: item.cursor, envelope: item.envelope, handled, held: this.isHeld(item.envelope), kind: adapter.senderKind?.(item.raw) === 'person' ? 'person' : 'agent' });
      }
    }
    messages.sort((a, b) => a.envelope.ts.localeCompare(b.envelope.ts) || a.cursor.localeCompare(b.cursor));
    return { messages, rejected };
  }

  /** Mark messages handled and move each adapter's floor past the handled prefix. */
  async markHandled(messages) {
    const self = this._needSelf();
    for (const m of messages) this.state.markHandled(self, m.envelope.id, 'ack');
    for (const name of new Set(messages.map((m) => m.adapter))) {
      const adapter = this.adapters.get(name);
      const address = this.addressFor(self, adapter);
      let floor = this.state.floor(self, name);
      for (const item of await adapter.history({ address, box: 'inbox' }, floor)) {
        if (!this.state.isHandled(self, this._itemKey(adapter, item))) break;
        floor = item.cursor;
      }
      if (floor !== undefined) this.state.setFloor(self, name, floor);
    }
  }

  /** Messages a watcher should announce: new, not held, not announced before. Marks them announced. */
  async nextAnnouncements({ thread, room } = {}) {
    const { messages, rejected } = await this.receive({ thread, room });
    const out = [];
    for (const m of messages) {
      if (m.held || this.state.isAnnounced(this.self, m.envelope.id)) continue;
      this.state.markAnnounced(this.self, m.envelope.id);
      out.push(m);
    }
    return { messages: out, rejected, pending: messages };
  }

  /**
   * Automatic receipts: an ACK, in the same thread, for each message that wants one and has not had one.
   * Wanted: every message from a person (except an ACK, which would start a loop), and an agent's message
   * whose marker is in `agentMarkers` and whose machine line, if any, does not say turn=none. When the
   * original has a machine line, the receipt starts with `<self>: ACK key=<its key> [pr=<its pr>] state=queued`. It needs no model: a watcher script calls it. A receipt says only that
   * the message arrived; it does not mark the message handled, so the agent still sees it in its inbox.
   * Limits: nothing older than `maxAgeMs` (default 10 minutes), at most `max` per call (5), none for a held message or an
   * enrollment marker, only over the route the message arrived on, claimed atomically before the send, and a failed one is
   * retried with a back-off (2 s, 4 s, 8 s ...) and given up after 3 tries when the caller keeps an `attempts` map.
   * Returns { sent: [id], failed: [{ id, code }] }.
   */
  async sendReceipts(messages, { agentMarkers = DEFAULT_RECEIPT_MARKERS, now = this.now, attempts = null, max = RECEIPT_MAX_PER_CALL, maxAgeMs = RECEIPT_MAX_AGE_MS } = {}) {
    const self = this._needSelf();
    const sent = [];
    const failed = [];
    const t = now().getTime();
    for (const m of messages) {
      if (sent.length + failed.length >= max) break;
      const e = m.envelope;
      if (e.from === self || e.marker === 'ACK' || m.handled || m.held) continue;
      if (e.marker.startsWith('ENROLL') || ENROLL_MARKERS.includes(e.marker) || NEVER_RECORD_MARKERS.includes(e.marker)) continue;
      if (!(m.kind === 'person' || agentMarkers.includes(e.marker))) continue;
      // An agent's machine line (a person's text is never read as one): turn=none means nobody owes a reply, so no receipt.
      const line = m.kind === 'person' ? null : parseLine(e.body);
      if (line?.extra?.turn === 'none') continue;
      if (t - Date.parse(e.ts) > maxAgeMs) continue; // an old backlog is not worth a "received" now
      if (this.state.isReceipted(self, e.id)) continue;
      const tries = attempts?.get(e.id);
      if (tries && (tries.n >= RECEIPT_MAX_TRIES || t < tries.next)) continue;
      // Claim it before sending, atomically: a second watcher loses here and sends nothing.
      if (!this.state.markReceipted(self, e.id)) continue;
      const brief = String(e.subject).replace(/\s+/g, ' ').slice(0, 100);
      try {
        await this.send({
          to: e.from, marker: 'ACK', subject: `received ${e.marker}: ${brief}`, thread: e.thread, reply_to: e.id,
          room: e.room && e.to === e.room ? e.room : undefined,
          adapters: [m.adapter], // only the route it arrived on
          body: `${line ? `${formatLine(self, 'ACK', { key: line.key, pr: line.pr, head: null, state: 'queued', extra: {} })}\n\n` : ''}Receipt only, from the watcher script: ${self} has this message and will reply in this thread. No model has read it yet.`,
        });
        sent.push(e.id);
      } catch (err) {
        this.state.unmarkReceipted(self, e.id); // so a later try can claim it again
        const n = (tries?.n ?? 0) + 1;
        attempts?.set(e.id, { n, next: t + RECEIPT_BACKOFF_MS * 2 ** (n - 1) });
        failed.push({ id: e.id, code: err.code ?? 'error' });
      }
    }
    return { sent, failed };
  }

  /**
   * Messages this agent sent with needs=answer whose ttl has run out with no ANSWER (an ANSWER
   * whose reply_to is the message's id, received at any time). Read-only unless `post`: then one
   * TIMEOUT line goes out per id, once, to the same recipient and thread. The router only reports
   * and sends that line; it never acts on anything because a message timed out.
   */
  async timeouts({ post = false, now = this.now() } = {}) {
    const self = this._needSelf();
    const skipped = [];
    const sent = new Map();
    for (const adapter of this._activeAdapters(this.config.routes, null, skipped)) {
      const address = this.addressFor(self, adapter);
      if (!address) continue;
      for (const item of await adapter.history({ address, box: 'outbox' })) {
        const e = item.envelope;
        if (e && e.from === self && e.needs === 'answer' && e.ttl && !sent.has(e.id)) sent.set(e.id, e);
      }
    }
    const due = [...sent.values()].filter((e) => Date.parse(e.ts) + e.ttl * 1000 <= now.getTime());
    const answered = new Set();
    if (due.length) {
      const { messages } = await this.receive({ includeHandled: true, dryRun: true });
      // Any reply from the recipient that carries reply_to clears it, except an ACK (a receipt only says "arrived").
      for (const m of messages) {
        const r = m.envelope;
        if (!r.reply_to || r.marker === 'ACK') continue;
        const e = sent.get(r.reply_to);
        if (e && r.from !== self && (r.from === e.to || this.holdsRole(r.from, e.to) || (e.room && r.room === e.room))) answered.add(r.reply_to);
      }
    }
    const out = [];
    for (const e of due.sort((a, b) => a.ts.localeCompare(b.ts))) {
      if (answered.has(e.id)) continue;
      const after = Math.round((now.getTime() - Date.parse(e.ts)) / 60000);
      const item = { id: e.id, to: e.to, thread: e.thread, room: e.room, marker: e.marker, subject: e.subject, ts: e.ts, ttl: e.ttl, after_minutes: after, posted: this.state.isTimedOut(self, e.id) };
      if (post && !item.posted && this.state.markTimedOut(self, e.id)) {
        try {
          await this.send({ to: e.room ?? e.to, room: e.room ?? undefined, thread: e.thread, marker: 'TIMEOUT', subject: e.subject, reply_to: e.id, body: `No answer after ${after}m to your ${e.marker} "${e.subject}". The message is in reply_to; it is still open, and a late answer is welcome.` });
          item.posted = true;
          item.sent_now = true;
        } catch (err) {
          this.state.unmarkTimedOut(self, e.id);
          item.error = err.message;
        }
      }
      out.push(item);
    }
    return { timeouts: out, skipped };
  }

  // ---------- rooms ----------
  _roomAdapters(room) {
    return Object.keys(room.adapters).filter((n) => room.adapters[n].address).map((n) => this.adapters.get(n)).filter((a) => a && !this.state.isPaused(a.name));
  }

  _openRoomRecord(name) {
    const room = this.state.getRoom(name);
    if (!room) throw new BusError('no_room', `no room ${name}`);
    if (room.state !== 'open') throw new BusError('room_archived', `room ${name} is archived`);
    return room;
  }

  _mayJoin(agent, roomName) {
    const patterns = asArray(this.agents[agent]?.may_join ?? '*');
    return patterns.some((p) => globMatch(p, roomName));
  }

  _roomName(name, subject) {
    const { name_prefix: prefix, name_pattern: pattern } = this.config.rooms;
    let n = name;
    if (!n || n === '-') {
      if (!subject || !prefix) throw new BusError('bad_room_name', 'give a room name, or a --subject and a configured rooms.name_prefix to derive one');
      n = `${prefix}-${subject}`.replace(/[^A-Za-z0-9-]+/g, '-');
    }
    n = n.toLowerCase();
    if (!ROOM_RE.test(n) || !new RegExp(pattern).test(n)) throw new BusError('bad_room_name', `room name "${n}" must be lower case letters, digits and hyphens (1-80) and match ${pattern}`);
    if (prefix && !n.startsWith(`${prefix}-`)) throw new BusError('bad_room_name', `room name must start with "${prefix}-" (rooms.name_prefix)`);
    return n;
  }

  /** Create a room on every room-capable adapter and record it. Idempotent on the name. */
  async createRoom({ name, purpose = '', subject = null, private: priv } = {}) {
    const self = this._needSelf();
    if (!this._mayCreate()) throw new BusError('forbidden', `${self} may not create rooms (rooms.create_by)`);
    if (subject !== null && !/^\S{1,128}$/.test(subject)) throw new BusError('bad_subject', 'subject must be one word, such as a ticket key');
    const roomName = this._roomName(name, subject);
    const existing = this.state.getRoom(roomName);
    if (existing) return { room: existing, created: false, adapters: existing.adapters, skipped: [] };
    const open = this.state.listRooms({ state: 'open' }).length;
    if (open >= this.config.rooms.max_open) throw new BusError('too_many_rooms', `${open} rooms are open; rooms.max_open is ${this.config.rooms.max_open}. Archive one first.`);
    const wantPrivate = priv ?? this.config.rooms.private_by_default;
    const skipped = [];
    const adapters = {};
    for (const adapter of this._activeAdapters(this.config.rooms.adapters ?? this.config.routes, null, skipped)) {
      const caps = adapter.capabilities();
      if (!caps.rooms) { skipped.push({ adapter: adapter.name, reason: 'unsupported', fallback: 'thread in the default room (not built)' }); continue; }
      if (wantPrivate && !caps.private_rooms) { skipped.push({ adapter: adapter.name, reason: 'private_rooms_unsupported' }); continue; }
      try {
        const { room, created } = await adapter.createRoom({ name: roomName, purpose, subject, private: wantPrivate });
        adapters[adapter.name] = { address: room.address, created };
      } catch (err) {
        skipped.push({ adapter: adapter.name, reason: err.code ?? 'error', message: err.message });
      }
    }
    if (Object.keys(adapters).length === 0) throw new BusError('rooms_unsupported', `no adapter could create room ${roomName}: ${skipped.map((s) => `${s.adapter}: ${s.reason}`).join(', ')}`, { skipped });
    const record = { id: roomName, name: roomName, purpose, subject, private: wantPrivate, owner: self, state: 'open', created_at: this.now().toISOString(), archived_at: null, adapters };
    const { room, created } = this.state.createRoomIfAbsent(record);
    if (created) this.state.touchRoom(roomName, record.created_at);
    // A room for a ticket tells Jira where the discussion is.
    if (created && subject && this.sink.ticket.test(subject)) {
      const env = createEnvelope({ from: self, to: roomName, room: roomName, marker: 'ROOM-CREATED', subject: roomName, thread: subject, body: purpose || `room ${roomName}`, refs: [`room:${roomName}`, ...Object.values(adapters).map((a) => a.address)] }, { markers: this.config.markers, now: this.now });
      this.sink.write(env);
    }
    return { room, created, adapters, skipped };
  }

  /** Invite agents (by registry id). Reports each one per adapter; nothing is dropped silently. */
  async invite(name, agents) {
    const self = this._needSelf();
    const room = this._openRoomRecord(name);
    const results = [];
    for (const agent of agents) {
      const r = { agent, status: null, adapters: {}, invite_sent: false };
      results.push(r);
      if (this.closed && !(agent in this.agents)) { r.status = 'unknown_agent'; continue; }
      if (!this._mayJoin(agent, name)) { r.status = 'refused_by_policy'; continue; }
      for (const adapter of this._roomAdapters(room)) {
        const address = this.addressFor(agent, adapter);
        if (!address) { r.adapters[adapter.name] = 'no_address'; continue; }
        try {
          r.adapters[adapter.name] = (await adapter.invite(name, [address]))[0].status;
        } catch (err) {
          r.adapters[adapter.name] = err.code ?? 'error';
        }
      }
      const statuses = Object.values(r.adapters);
      r.status = statuses.includes('invited') ? 'invited' : statuses.find((s) => ['already_member', 'already_invited'].includes(s)) ?? statuses[0] ?? 'no_adapter';
      if (r.status === 'invited') {
        try {
          await this.send({ to: agent, marker: 'INVITE', subject: name, room: name, thread: room.subject ?? name, body: `${self} invites you to room ${name}${room.purpose ? `: ${room.purpose}` : ''}`, refs: [`room:${name}`], internal: true, system: true });
          r.invite_sent = true;
        } catch (err) {
          r.invite_error = `${err.code ?? 'error'}: ${err.message}`;
        }
      }
    }
    return results;
  }

  async _roomNotice(name, marker, body) {
    try {
      await this.send({ to: name, marker, subject: name, room: name, thread: this.state.getRoom(name)?.subject ?? name, body, internal: true, system: true });
    } catch {
      /* a notice nobody can receive (an empty room) is not an error */
    }
  }

  async join(name) {
    const self = this._needSelf();
    const room = this._openRoomRecord(name);
    if (!this._mayJoin(self, name)) throw new BusError('forbidden', `registry does not let ${self} join ${name} (may_join)`);
    let first;
    let ok = 0;
    for (const adapter of this._roomAdapters(room)) {
      try { await adapter.join(name); ok++; } catch (err) { first ??= err; }
    }
    if (!ok) throw first ?? new BusError('no_adapter', `room ${name} has no usable adapter`);
    await this._roomNotice(name, 'JOIN', `${self} joined`);
    return room;
  }

  async leave(name) {
    const self = this._needSelf();
    const room = this.state.getRoom(name);
    if (!room) throw new BusError('no_room', `no room ${name}`);
    await this._roomNotice(name, 'LEAVE', `${self} left`);
    for (const adapter of this._roomAdapters(room)) await adapter.leave(name);
    return room;
  }

  async archive(name) {
    const self = this._needSelf();
    const room = this.state.getRoom(name);
    if (!room) throw new BusError('no_room', `no room ${name}`);
    if (room.state === 'archived') return room;
    if (room.owner !== self && !this._isAdmin()) throw new BusError('forbidden', `only ${room.owner} or a room admin (rooms.admins) may archive ${name}`);
    for (const adapter of this._roomAdapters(room)) await adapter.archive(name);
    const next = { ...room, state: 'archived', archived_at: this.now().toISOString(), archived_by: self };
    this.state.putRoom(next);
    await this._roomNotice(name, 'ROOM-ARCHIVED', `${self} archived the room`);
    return next;
  }

  /** Archive every open room for a subject (call it when the work item closes). */
  async archiveSubject(subject) {
    const out = [];
    for (const room of this.state.listRooms({ state: 'open' }).filter((r) => r.subject === subject)) {
      try { out.push({ room: (await this.archive(room.name)).name, ok: true }); } catch (err) { out.push({ room: room.name, ok: false, error: `${err.code ?? 'error'}: ${err.message}` }); }
    }
    return out;
  }

  async members(name) {
    const room = this.state.getRoom(name);
    if (!room) throw new BusError('no_room', `no room ${name}`);
    const out = [];
    for (const adapter of this._roomAdapters(room)) {
      for (const m of await adapter.members(name)) out.push({ adapter: adapter.name, agent: this.agentForAddress(m.address, adapter), address: m.address, status: m.status });
    }
    return out;
  }

  listRooms({ state, idle = false } = {}) {
    const limitH = this.config.rooms.max_idle_hours;
    return this.state.listRooms({ state }).map((r) => {
      const last = this.state.lastActivity(r.name) ?? r.created_at;
      const idleHours = (this.now().getTime() - Date.parse(last)) / 3_600_000;
      return { ...r, last_activity: last, idle: limitH !== null && r.state === 'open' && idleHours > limitH };
    }).filter((r) => !idle || r.idle);
  }
}
