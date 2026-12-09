import { createHash } from 'node:crypto';
import { AGENT_RE, ID_RE, ROOM_RE, bodyBytes, createEnvelope, defaultThread, problems } from './envelope.mjs';
import { BusError } from './errors.mjs';
import { CONTROL_MARKERS, DEFAULT_RECEIPT_MARKERS, ENROLL_MARKERS, NEVER_RECORD_MARKERS } from './markers.mjs';
import { PERSON_MARKERS } from './person.mjs';
import { formatLine, parseLine } from './machine-line.mjs';
import { scanFields } from './secrets.mjs';
import { localDay, nextOpen, withinHours } from './hours.mjs';
import { asArray, globMatch } from './util.mjs';
import { effectiveRoutes } from './routes.mjs';

const RECEIPT_MAX_PER_CALL = 5;
const RECEIPT_MAX_AGE_MS = 10 * 60_000;
const RECEIPT_MAX_TRIES = 3;
const RECEIPT_BACKOFF_MS = 2000;
const protocolTimeline = Symbol('verified provider ingress revisions');

/**
 * The router: the one place that applies policy. It knows envelopes and configuration, never a
 * product. Outbound it validates, checks the allowlist, refuses secrets and oversize bodies,
 * resolves recipients and verifies room membership, queues eligible records, and hands the
 * envelope to each adapter. Inbound it checks identity, allowlist, expiry, addressing and room
 * membership before an agent sees a message.
 *
 * Announcements coordinate across watchers and can batch configured routine updates by thread.
 */
export class Router {
  constructor({ config, adapters, self, identity = null, state, sink, now = () => new Date(), version = null }) {
    this.config = config;
    this.version = version; // this plugin's commit, sent as the envelope's `v`
    this.adapters = adapters; // Map name -> adapter, each bound to `self`
    this.self = self;
    this.identity = identity;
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

  set protocol(runtime) {
    this._protocol = runtime;
    for (const adapter of this.adapters.values()) adapter.setProtocol?.(runtime);
  }
  get protocol() { return this._protocol; }

  _needSelf() {
    if (!this.self) throw new BusError('no_agent', 'no agent identity: set AGENT_BUS_AGENT or "agent" in the config');
    return this.self;
  }

  principalOf(endpoint) { return this.identity?.isEndpoint(endpoint) ? this.identity.ownerOf(endpoint) : endpoint; }
  holders(role) { return asArray(this.roles[role]); }
  holdsRole(agent, role) { return this.holders(role).includes(this.principalOf(agent)); }
  /** Registry `approvers`: the people who may grant credentials. An entry marked kind "agent" never counts. */
  isApprover(id = this.self) {
    id=this.principalOf(id);
    return !!id && asArray(this.config.registry.approvers).includes(id) && this.agents[id]?.kind !== 'agent';
  }

  _isAgentOrRole(name) { return name in this.agents || name in this.roles; }

  /** Agent ids a `to` names. */
  resolveAgents(to) {
    if (to in this.agents) return [to];
    if (to in this.roles) return this.holders(to);
    const session=this.identity?.lookup(to);
    if(session)return [session.mailbox];
    if (this.closed) throw new BusError('unknown_recipient', `${to} is not in the registry (agents or roles)`);
    return [to];
  }

  addressFor(agent, adapter) {
    const session=this.identity?.lookup(agent);
    if(session){
      if(adapter.capabilities().agent_id_addresses) return session.legacy ? (this.agents[session.principal]?.addresses?.[adapter.name] ?? session.principal) : session.mailbox;
      return this.agents[session.principal]?.addresses?.[adapter.name];
    }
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
    return l.includes('*') || l.includes(this.principalOf(agent)) || Object.keys(this.roles).some((r) => l.includes(r) && this.holdsRole(agent, r));
  }

  _mayCreate() { return this._listed(this.config.rooms.create_by); }
  _isAdmin() { return this._listed(this.config.rooms.admins) && asArray(this.config.rooms.admins).length > 0; }

  /**
   * The adapters to send and read on right now: the signed protocol's routes when it names any this machine
   * has configured, otherwise the local config's. A registry that cannot be read keeps the last answer.
   */
  async routeState() {
    let wanted = this._bundleRoutes;
    if (this.protocol?.routes) {
      try {
        wanted = this._bundleRoutes = await this.protocol.routes();
      } catch (err) {
        if (err instanceof BusError && ['protocol_rewind', 'protocol_invalid'].includes(err.code)) throw err;
        /* keep the last known routes when the registry is offline or uninitialized */
      }
    }
    return effectiveRoutes(this.config, wanted ?? null);
  }
  async activeRoutes() { return (await this.routeState()).routes; }

  // ---------- outbound ----------
  async _activeAdapters(names, env, reasons) {
    const out = [];
    for (const name of names) {
      const a = this.adapters.get(name);
      if (!a) { reasons.push({ adapter: name, reason: 'not_configured' }); continue; }
      if (await this.state.isPaused(name)) { reasons.push({ adapter: name, reason: 'paused' }); continue; }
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
    const entry = this.agents[this.principalOf(env.from)];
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
    if(this.identity)await this.identity.refresh({write:true});
    const self = this._needSelf();
    const { marker, subject, body = '', refs = [], reply_to = null, needs = 'none', via = [], internal = false, system = false } = opts;
    const outbox = opts.enroll || internal ? null : this.state.outbox(self);
    const original = outbox && opts.submission_id != null ? await outbox.get(opts.submission_id) : null;
    // A retry keeps its original answer deadline, including an explicitly open-ended deadline.
    const defaultTtl = original ? original.envelope.ttl : needs === 'answer' ? this.config.ttl_defaults?.[marker] : null;
    const ttl = opts.ttl ?? defaultTtl ?? null;
    let { to, room = null } = opts;
    if (ENROLL_MARKERS.includes(marker)) {
      if (!opts.enroll) throw new BusError('enroll_only', `${marker} is sent by \`agent-bus enroll\`, not by hand`);
      if (!this.config.markers.includes(marker)) throw new BusError('bad_config', `add ${ENROLL_MARKERS.join(', ')} to "markers" in your config: enrollment needs them`);
    }
    if (NEVER_RECORD_MARKERS.includes(marker) && opts.record) throw new BusError('not_recordable', `${marker} is never written to the record queue`);
    if (!room && to && !this._isAgentOrRole(to) && ROOM_RE.test(to) && await this.state.getRoom(to)) room = to;
    if (room && (to === undefined || to === '-')) to = room;
    if(!room && this.identity && !(to in this.roles)){
      const target=this.identity.lookup(to);
      if(target)to=target.legacy ? target.principal : target.mailbox;
    }
    const manualAck=marker==='ACK' && reply_to && opts.submission_id==='ack-'+createHash('sha256').update(reply_to).digest('hex');
    const ackFields=manualAck && this.identity ? await this.identity.ackEnvelopeFields(reply_to) : {};
    // A reply stays in the conversation of the message it answers, unless the sender names another.
    let thread = opts.thread, orphan = false;
    if (thread === undefined && reply_to && !internal) {
      const parent = await this._messageById(reply_to);
      if (parent) thread = parent.thread;
      else orphan = parent === null;
    }
    thread ??= defaultThread(subject ?? '', { keyPattern: this.config.record?.ticket_pattern });
    let env = createEnvelope({ ...ackFields, from: self, to, room, marker, subject, body, thread, refs, reply_to, needs, ttl, via, v: ackFields.v ?? this.version, protocol_fields: opts.protocol_fields }, { markers: this.protocol ? undefined : this.config.markers, now: this.now });
    if (!internal) this._checkAllowed(env, opts);
    const hits = scanFields({ subject: env.subject, body: env.body, thread: env.thread, refs: env.refs, protocol_fields: Object.values(env.protocol_fields ?? {}) });
    if (hits.length) {
      throw new BusError('secret_detected', `refused: the message looks like it contains a secret (${[...new Set(hits.map((h) => h.rule))].join(', ')} in ${[...new Set(hits.map((h) => h.field))].join(', ')}). Nothing was sent; remove it and link to where it is kept.`, { hits });
    }
    if (this.protocol) env = await this.protocol.prepare(env, {original:original?.envelope ?? (ackFields.protocol?ackFields:undefined)});
    if (this.identity) env = this.identity.signEnvelope(env);
    if (manualAck && this.identity) env = await this.identity.bindAckProof(reply_to,env);

    let roomRec = null;
    if (env.room) {
      roomRec = await this._visibleRoom(env.room);
      if (!roomRec) throw new BusError('no_room', `no room ${env.room}`);
      if (roomRec.state !== 'open' && !system) throw new BusError('room_archived', `room ${env.room} is archived`);
    }
    const agentsToNotify = env.room ? [] : this.resolveAgents(env.to);

    const result = { envelope: env, delivered: [], skipped: [], failed: [], missing: [], record: null, notices: [], auto_archived: [] };
    if (orphan) result.notices.push(`reply_to ${reply_to} is not a message you received or sent; the message went out in thread ${env.thread}`);
    let names;
    if (roomRec) {
      names = Object.keys(roomRec.adapters).filter(name => roomRec.adapters[name].address && (!opts.adapters || opts.adapters.includes(name)));
      // After a switch, a room bound only to a route that is no longer active cannot carry the message.
      const state = await this.routeState();
      if (state.source === 'protocol' && !opts.adapters && !names.some(n => state.routes.includes(n))) {
        throw new BusError('room_route_inactive', `room ${env.room} is on ${names.join(', ') || 'no adapter'}, but the active routes are ${state.routes.join(', ')}. Create the room again on the active route.`);
      }
      if (state.source === 'protocol' && !opts.adapters) names = names.filter(n => state.routes.includes(n));
    } else names = opts.adapters ?? await this.activeRoutes();
    const active = await this._activeAdapters(names, env, result.skipped);
    if (active.length === 0) throw new BusError('no_adapter', `no adapter can carry this message (${result.skipped.map((s) => `${s.adapter}: ${s.reason}`).join(', ') || 'none configured'})`, result);

    const limit = Math.min(this.config.limits.max_body_bytes, ...active.map((a) => a.capabilities().max_size));
    if (bodyBytes(env) > limit) throw new BusError('too_large', `body is ${bodyBytes(env)} bytes; the limit is ${limit}. Shorten it or link to a document.`);

    const plans = [];
    for (const adapter of active) {
      try {
        const recipients=await this._recipients(env,adapter,{system,result});
        plans.push({adapter,recipients});
      } catch(err) { result.failed.push({adapter:adapter.name,code:err.code ?? 'error',message:err.message}); }
    }
    const isProtocolRetry = Boolean(original?.protocol || ackFields.protocol);
    if (plans.length) {
      if (!outbox) await this._dispatch(env, opts, plans, result, undefined, () => {}, isProtocolRetry);
      else {
        const {id,ts,v,session_auth,protocol,...content}=env; // Auto-generated metadata is separate from the submission's immutable user input.
        const input={...content,record:!!opts.record,adapters:opts.adapters??null};
        const key=opts.submission_id ?? id;
        await outbox.submit(key,input,env,names,async (journal,save) => {
          result.submission_id=key;
          result.envelope=journal.envelope;
          await this._dispatch(journal.envelope,opts,plans,result,journal,save,isProtocolRetry || journal.envelope.id !== env.id || Boolean(original?.protocol));
        });
      }
    }
    for (const agent of agentsToNotify) {
      const note = await this._quietNotice(agent, env);
      if (note) result.notices.push(note);
    }
    const codes = new Set(result.failed.map((f) => f.code));
    if (result.delivered.length === 0 && codes.size === 1) throw new BusError([...codes][0], result.failed[0].message, result);
    if (result.delivered.length === 0) throw new BusError('delivery_failed', `no adapter accepted the message: ${result.failed.map((f) => `${f.adapter}: ${f.code}: ${f.message}`).join('; ')}`, result);
    if (env.room && !internal) await this.state.touchRoom(env.room, this.now().toISOString());
    if (!internal && this.config.rooms.archive_on_markers.includes(env.marker)) await this._autoArchive(env, result);
    return result;
  }

  async _dispatch(env, opts, plans, result, journal, save = () => {}, retry = false) {
    // Preflight has established room policy. Keep the authorized ticket durable before posting.
    if (!NEVER_RECORD_MARKERS.includes(env.marker) && (opts.record || this.config.record.markers.includes(env.marker))) {
      if (journal?.record) result.record=journal.record;
      else {
        await this.protocol?.admit(env, { retry });
        result.record=await this.sink.write(env);
        if (journal && result.record) { journal.record=result.record; await save(); }
      }
    }
    for (const {adapter, recipients} of plans) {
      if (journal && !journal.routes.includes(adapter.name)) continue;
      const outbound = Object.freeze({...env, via:Object.freeze([...env.via,adapter.name])});
      try {
        const receipt = journal
          ? await this._sendJournaled(outbound, adapter, recipients, result, journal, save, retry)
          : await this._post(outbound, adapter, { recipients, system: !!opts.system }, { retry });
        result.delivered.push({adapter:adapter.name, receipt});
      } catch (err) {
        result.failed.push({adapter:adapter.name, code:err.code ?? 'error', message:err.message});
      }
    }
  }

  async _post(envelope, adapter, options, { retry = false } = {}) {
    // Managed transports fence at the durable queue. External products can only
    // be checked here, immediately before submitting to their own delivery API.
    if (!adapter.capabilities().protocol_fence) await this.protocol?.admit(envelope, { retry });
    return adapter.send(envelope, options);
  }

  async _sendJournaled(envelope, adapter, eligible, result, journal, save, retry = false) {
    const name = adapter.name;
    const existing = journal.destinations[name];
    const entry = existing ?? {
      recipients:[...eligible], unresolved:result.missing.filter(m=>m.adapter===name).map(m=>m.agent),
    };
    entry.confirmed ??= entry.receipt ? [...entry.recipients] : [];
    const stillMissing = [];
    const originallyUnresolved = entry.unresolved ?? [];
    if (existing) result.missing = result.missing.filter(m=>m.adapter!==name || originallyUnresolved.includes(m.agent));
    for (const agent of originallyUnresolved) {
      const address = this.addressFor(agent,adapter);
      if (address && eligible.includes(address)) {
        if (!entry.recipients.includes(address)) entry.recipients.push(address);
      } else {
        stillMissing.push(agent);
        if (!result.missing.some(m=>m.adapter===name && m.agent===agent)) {
          result.missing.push({agent,adapter:name,reason:'no_longer_eligible'});
        }
      }
    }
    entry.unresolved = stillMissing;
    journal.destinations[name] = entry;
    const pending = () => entry.recipients.filter(a=>!entry.confirmed.includes(a));
    let targets = entry.inflight ?? pending();
    while (!entry.receipt || targets.length) {
      if (targets.some(a=>!eligible.includes(a))) {
        throw new BusError('recipients_changed','an original recipient is no longer eligible');
      }
      let receipt;
      if ((entry.uncertain || entry.receipt) && adapter.reconcileDelivery) {
        receipt = await adapter.reconcileDelivery(envelope,{recipients:targets,location:entry.location ?? entry.confirmed_location});
        if (!receipt && entry.receipt) throw new BusError('unconfirmed_recipient','the existing remote delivery could not confirm the additional recipients');
      }
      if (!receipt) {
        if (adapter.deliveryLocation && !entry.location) entry.location = await adapter.deliveryLocation(envelope);
        Object.assign(entry,{inflight:targets,uncertain:true});
        await save();
        receipt = await this._post(envelope, adapter, { recipients: targets, location: entry.location }, { retry });
      }
      const confirmed = targets.filter(a=>receipt.delivered?.includes(a));
      entry.confirmed = [...new Set([...entry.confirmed,...confirmed])];
      entry.receipt = {...receipt,delivered:[...entry.confirmed]};
      delete entry.inflight;
      if (entry.location) entry.confirmed_location = entry.location;
      delete entry.location;
      entry.uncertain = false;
      await save();
      if (confirmed.length!==targets.length) throw new BusError('unconfirmed_recipient','the transport did not confirm every requested recipient');
      targets = pending();
    }
    return entry.receipt;
  }

  /**
   * The envelope with this id among the messages this agent received or sent.
   * null: read everything and it is not there. undefined: the read failed, so nothing is known.
   */
  async _messageById(id) {
    try {
      const { messages } = await this.receive({ includeHandled: true, unhandled: true, dryRun: true });
      const got = messages.find((m) => m.envelope.id === id);
      if (got) return got.envelope;
      const sent = (await this.state.outbox(this._needSelf()).list()).find((s) => s.envelope?.id === id);
      return sent?.envelope ?? null;
    } catch { return undefined; }
  }

  async retrySubmission(key) {
    const saved=await this.state.outbox(this._needSelf()).get(key);
    if (!saved) throw new BusError('not_found','no submission with that ID for this agent');
    return this.send({...saved.input,adapters:saved.input.adapters??undefined,submission_id:key});
  }

  /** Addresses on `adapter` that should get `env`. */
  async _recipients(env, adapter, { system, result }) {
    const myAddress = this.addressFor(this.self, adapter);
    let members;
    if (env.room) {
      if (!adapter.capabilities().rooms) throw new BusError('rooms_unsupported',`${adapter.name} has no rooms`);
      if (!system || env.to === env.room) members=await adapter.members(env.room);
      if (!system && !members.some(m=>m.address===myAddress && m.status==='member')) throw new BusError('not_member',`${this.self} is not a member of ${env.room}`);
      if (env.to === env.room) return members.filter(m=>m.status==='member' && m.address!==myAddress).map(m=>m.address);
      if (!system && !members.some(m=>m.address===this.addressFor(env.to,adapter) && m.status==='member')) throw new BusError('not_member',`${env.to} is not a member of ${env.room}`);
    }
    const agents = env.room ? [env.to] : this.resolveAgents(env.to);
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
    const hours = this.agents[this.principalOf(agent)]?.hours;
    return !!hours && !this.isUrgent(env) && !withinHours(hours, this.now());
  }

  async _quietNotice(agent, env) {
    const hours = this.agents[this.principalOf(agent)]?.hours;
    if (!hours || this.isUrgent(env) || withinHours(hours, this.now())) return null;
    if (!await this.state.once(`quiet.${this.self}.${agent}.${localDay(hours, this.now())}`)) return null;
    const open = nextOpen(hours, this.now());
    return `${agent} is outside quiet hours (${hours.start}-${hours.end} ${hours.tz ?? 'UTC'}). The message is delivered and will wake ${agent} ${open ? 'from ' + open.toISOString() : 'when its hours open'}. Silence until then is not a refusal.`;
  }

  async _autoArchive(env, result) {
    for (const room of (await this.listRooms({ state: 'open' })).filter((r) => r.subject && r.subject === env.subject)) {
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
    if (this.identity && !env.room && env.to!==this.self) {
      try { if(this.identity.lookup(env.to)?.mailbox===this.identity.mailbox)return true; }
      catch(err){ if(err.code==='ambiguous_address')return false; throw err; }
    }
    return env.to === this.self || this.holdsRole(this.self, env.to) || (env.room !== null && env.to === env.room);
  }

  async _accept(item, adapter, cache, acknowledged = false) {
    const env = item.envelope;
    const sender=env && this.agents[this.principalOf(env.from)];
    const person=adapter.senderKind?.(item.raw)==='person' || adapter.nativePerson?.(item.raw,sender)===true;
    const p = problems(env, { markers: this.protocol && (env?.protocol || person) ? undefined : this.markers });
    if (p.length) return 'invalid';
    if (this.identity && !this.identity.verifyEnvelope(env))return 'invalid_session_signature';
    if (env.from === this.self && env.to !== this.self) return 'own';
    const caps = adapter.capabilities();
    const ident = adapter.identity(item.raw);
    // Enrollment intake: an approver must see a request from an agent the registry does not list yet, and a
    // requester must see the grant it is waiting for. Only these two cases skip the registry checks.
    const intake = (env.marker === 'ENROLL-REQUEST' && this.isApprover()) || (env.marker === 'ENROLL-GRANT' && await this.state.hasEnrollPending(this.self));
    if (caps.shared_identity) {
      if (this.config.gate_markers.includes(env.marker)) return 'gate_marker_over_shared_login';
    } else {
      const who = this.agentForIdentity(ident, adapter);
      if (!who && !intake) return 'unauthenticated';
      if (who && who !== env.from && (!env.session_auth || who !== this.principalOf(env.from))) return 'identity_mismatch';
      // Even during enrollment intake, preserve transport-level sender authentication whenever the adapter supplies one.
      if (!who && intake && ident !== null && ident !== undefined) {
        if (caps.agent_id_addresses && ident !== env.from && (!env.session_auth || ident !== this.principalOf(env.from))) return 'identity_mismatch';
        if (env.marker === 'ENROLL-GRANT' && this.agents[this.principalOf(env.from)]) return 'unauthenticated';
      }
    }
    // A message the adapter authenticated as a person (never read from the message) may not claim a registry agent's name.
    if (person && sender && sender.kind !== 'person') return 'person_claims_agent';
    if (this.closed && !intake) {
      const entry = this.agents[this.principalOf(env.from)];
      if (!entry) return 'unknown_sender';
      const may = entry.may_send ?? [];
      if (!CONTROL_MARKERS.includes(env.marker) && !ENROLL_MARKERS.includes(env.marker) && may !== '*' && !may.includes(env.marker)) return 'not_allowed';
      if (env.marker === 'ENROLL-GRANT' && !this.isApprover(env.from)) return 'not_approver';
    }
    // For needs=answer the ttl is the sender's answer deadline (see `timeouts`), not the life of the message: a late answer is still wanted.
    if (!acknowledged && env.ttl !== null && env.needs !== 'answer' && Date.parse(env.ts) + env.ttl * 1000 < this.now().getTime()) return 'expired';
    if (!this._addressedToMe(env)) return 'not_for_me';
    if (env.room && !CONTROL_MARKERS.includes(env.marker)) {
      const key = `${adapter.name}:${env.room}`;
      if (!cache.has(key)) {
        try { cache.set(key, await adapter.members(env.room)); } catch (err) {
          if (err.code !== 'no_room') throw err;
          cache.set(key, null);
        }
      }
      const members = cache.get(key);
      if (!members) return 'no_room';
      const mine = this.addressFor(this.self, adapter);
      const theirs = this.addressFor(env.from, adapter);
      if (members.find((m) => m.address === mine)?.status !== 'member') return 'not_member';
      const st = members.find((m) => m.address === theirs)?.status;
      if (st !== 'member' && st !== 'left') return 'sender_not_member';
    }
    if (this.protocol) {
      try {
        let legacy = false;
        const native = person && (!env.session_auth || !this.identity);
        if (native || !env.protocol) {
          if (adapter.verifiedLegacy?.(item.raw)) legacy = true;
          else {
            const admitted = adapter.admittedAt?.(item.raw);
            if (Number.isFinite(admitted)) {
              if (!cache.has(protocolTimeline)) cache.set(protocolTimeline,await this.protocol.registry.versions());
              const versions=cache.get(protocolTimeline);
              const first = versions.find(row => row.sequence === 1);
              legacy = !!first && admitted < Date.parse(first.at);
              if (native) {
                const matched=versions.find(row=>row.sequence===0 || Date.parse(row.at)<=admitted);
                if (!matched) throw new BusError('protocol_revision','No verified protocol covers this provider message');
                const snap=await this.protocol.registry.get(matched.revision);
                item.envelope=createEnvelope({...env,protocol:{id:snap.bundle.id,sequence:snap.sequence,revision:snap.revision,digest:snap.digest}});
                item.protocol_source='provider';
              }
            }
          }
        }
        await this.protocol.accept(item.envelope,{legacy,nativePerson:person});
      } catch (err) {
        if (['protocol_rule', 'invalid_envelope', 'invalid_protocol', 'protocol_unversioned'].includes(err.code) || (err.code === 'protocol_revision' && err.details?.permanent)) return err.code;
        throw err;
      }
    }
    if (person) item.kind='person';
    return null;
  }

  /**
   * Messages for this agent that pass every check, oldest first. A message that fails is
   * marked handled with its reason (it will not be reconsidered) and listed under `rejected`.
   * Options: includeHandled, unhandled (every unhandled message, even one below the floor: a slower full read), thread, room, since (a cursor; applies to every adapter).
   */
  async receive({ includeHandled = false, unhandled = false, thread, room, since, sinceTime, limit = Infinity, dryRun = false } = {}) {
    const self = this._needSelf();
    if(this.identity)await this.identity.refresh({write:!dryRun});
    const messages = new Map(), rejected = [], errors = [], cache = new Map();
    const adapters = await this._activeAdapters(await this.activeRoutes(), null, []);
    let successful=0, firstError;
    for (const adapter of adapters) {
      const address = this.addressFor(self, adapter);
      if (!address) continue;
      const baseline = await this.state.floor(self, adapter.name);
      let cursor = since ?? (includeHandled || unhandled ? undefined : baseline);
      const canAdvance = !dryRun && !includeHandled && !unhandled && !thread && room === undefined && since === undefined;
      let contiguous = canAdvance;
      let prefix = baseline;
      let collected = 0;
      try {
        while (collected < limit) {
          const take = Number.isFinite(limit) ? Math.max(1, limit - collected) : undefined;
          const page = await adapter.history({ address, box: 'inbox', thread, room, limit: take, dryRun }, cursor);
          for (const stored of page) {
            const item={envelope:stored.envelope,cursor:stored.cursor,raw:stored.raw};
            cursor = item.cursor;
            const id = this._itemKey(adapter, item);
            const how = await this.state.handledHow(self, id) ?? (this.identity && await this.identity.handled(id) ? 'ack' : null);
            const known = await this.state.rejection(self, adapter.name, cursor) ?? (how?.startsWith('rejected:') ? how.slice(9) : null);
            let reason = known;
            if (!reason && (includeHandled || how !== 'ack')) {
              try {
                reason = await this._accept(item, adapter, cache, how === 'ack');
              } catch (err) {
                if (err instanceof BusError && ['protocol_rewind', 'protocol_invalid'].includes(err.code)) throw err;
                errors.push({ adapter: adapter.name, id, code: err.code ?? 'error' });
                contiguous = false;
                continue;
              }
            }
            const transient = reason === 'no_room' || reason === 'not_member' || reason === 'sender_not_member' || reason === 'unknown_sender';
            if (reason) {
              if (!known && !dryRun && !transient) await this.state.rejection(self, adapter.name, cursor, reason);
              if (!known || includeHandled) rejected.push({ adapter: adapter.name, id, reason });
            }
            if (contiguous && ((reason && !transient) || how === 'ack')) prefix = cursor;
            else contiguous = false;
            if (reason || (how === 'ack' && !includeHandled)) continue;
            if (sinceTime && Date.parse(item.envelope.ts) <= Date.parse(sinceTime)) continue;
            if (!messages.has(id)) {
              messages.set(id, {
                adapter: adapter.name, cursor, envelope: item.envelope, handled: how === 'ack',
                held: this.isHeld(item.envelope), kind:item.kind ?? 'agent',
                ...(item.protocol_source ? {protocol_source:item.protocol_source} : {}),
              });
            }
            if (++collected >= limit) break;
          }
          if (take === undefined || page.length < take || !page.length || collected >= limit) break;
        }
        successful++;
      } catch (err) {
        firstError ??= err;
        errors.push({ adapter: adapter.name, code: err.code ?? 'error', message: err.message });
      }
      if (prefix !== baseline) await this.state.advanceFloor(self, adapter.name, baseline, prefix);
    }
    if (!successful && firstError) throw firstError;
    const ordered=[...messages.values()].sort((a,b)=>a.envelope.ts.localeCompare(b.envelope.ts)||a.cursor.localeCompare(b.cursor));
    return {messages:ordered.slice(0,limit),rejected,errors};
  }

  async markHandled(messages) {
    if(this.identity)await this.identity.refresh({write:true});
    const self=this._needSelf();
    for (const {envelope} of messages) await this.state.markHandled(self,envelope.id,'ack');
    // A single displayed message can have a delivery on every active adapter.
    const errors=[];
    for (const adapter of await this._activeAdapters(await this.activeRoutes(),null,[])) {
      const address=this.addressFor(self,adapter);
      if (!address) continue;
      const baseline=await this.state.floor(self,adapter.name);
      let floor=baseline;
      try {
        for (const item of await adapter.history({ address, box: 'inbox' }, baseline)) {
          const key = this._itemKey(adapter, item);
          const handled = (await this.state.isHandled(self, key)) || Boolean(this.identity && await this.identity.handled(key));
          if (!handled && !await this.state.rejection(self, adapter.name, item.cursor)) break;
          floor = item.cursor;
        }
        await this.state.advanceFloor(self, adapter.name, baseline, floor);
      } catch (err) { errors.push({ adapter: adapter.name, code: err.code ?? 'error' }); }
    }
    return errors;
  }

  async nextAnnouncements({ thread, room, limit = Infinity } = {}) {
    const {messages,rejected,errors}=await this.receive({thread,room});
    const digest=this.config.digest ?? {markers:[],interval_minutes:15};
    const interval=digest.interval_minutes*60000, now=this.now().getTime();
    const grouped=new Map(), candidates=[];
    let nextWake=Infinity;
    for (const m of messages) {
      const e=m.envelope;
      if (await this.state.isAnnounced(this.self,e.id)) continue;
      if (m.held) {
        const opens=nextOpen(this.agents[this.principalOf(this.self)]?.hours,this.now());
        if (opens) nextWake=Math.min(nextWake,opens.getTime());
        continue;
      }
      if (!this.isUrgent(e) && !CONTROL_MARKERS.includes(e.marker) && !ENROLL_MARKERS.includes(e.marker) && digest.markers.includes(e.marker)) {
        const end=(Math.floor(Date.parse(e.ts)/interval)+1)*interval;
        if (now<end) { nextWake=Math.min(nextWake,end); continue; }
        const key=JSON.stringify([e.room,e.thread,end]);
        if (!grouped.has(key)) { const group=[]; grouped.set(key,group); candidates.push({group,digest:true}); }
        grouped.get(key).push(m);
      } else candidates.push({group:[m],digest:false});
    }
    const groups = candidates.length ? await this.state.claimAnnouncements(this.self, candidates, limit) : [];
    const out = groups.map(({digest, fresh}) => digest
      ? {...fresh[0], digest: {count: fresh.length, ids: fresh.map(m => m.envelope.id)}} : fresh[0]);
    return { messages: out, pending: messages, rejected, errors, next_wake: Number.isFinite(nextWake) ? nextWake : null };
  }

  // Serialize each notification and retry its original submission after a lost reply or a restart.
  // A completed marker is written only after every destination has confirmed delivery.
  async _sendNotification(kind, id, options) {
    const self = this._needSelf();
    const digest = createHash('sha256').update(id).digest('hex');
    const submission = `${kind}-${digest}`;
    return this.state.notificationLock(self, kind, digest, async () => {
      const receipt = kind === 'receipt';
      if (receipt ? await this.state.isReceipted(self, id) : await this.state.isTimedOut(self, id)) return false;
      const saved = await this.state.outbox(self).get(submission);
      const result = saved ? await this.retrySubmission(submission) : await this.send({ ...options, submission_id: submission });
      if (result.failed.length || result.missing.length) {
        throw new BusError('partial_delivery', 'the notification still has unconfirmed recipients');
      }
      if (receipt) await this.state.markReceipted(self, id);
      else await this.state.markTimedOut(self, id);
      return true;
    });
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
      if (await this.state.isReceipted(self, e.id)) continue;
      const tries = attempts?.get(e.id);
      if (tries && (tries.n >= RECEIPT_MAX_TRIES || t < tries.next)) continue;
      const brief = String(e.subject).replace(/\s+/g, ' ').slice(0, 100);
      try {
        const posted = await this._sendNotification('receipt', e.id, {
          to: e.from, marker: 'ACK', subject: `received ${e.marker}: ${brief}`, thread: e.thread, reply_to: e.id,
          room: e.room ?? undefined,
          adapters: [m.adapter], // only the route it arrived on
          body: `${line ? `${formatLine(self, 'ACK', { key: line.key, pr: line.pr, head: null, state: 'queued', extra: {} })}\n\n` : ''}Receipt only, from the watcher script: ${self} has this message and will reply in this thread. No model has read it yet.`,
        });
        if (posted) sent.push(e.id);
      } catch (err) {
        const n = (tries?.n ?? 0) + 1;
        attempts?.set(e.id, { n, next: t + RECEIPT_BACKOFF_MS * 2 ** (n - 1) });
        failed.push({ id: e.id, code: err.code ?? 'error' });
      }
    }
    return { sent, failed };
  }

  /**
   * Messages this agent sent with needs=answer whose deadline passed without a non-ACK reply
   * from the recipient referencing that message. Read-only unless `post`: then one
   * TIMEOUT line goes out per id, once, to the same recipient and thread. The router only reports
   * and sends that line; it never acts on anything because a message timed out.
   */
  async timeouts({ post = false, now = this.now() } = {}) {
    const self = this._needSelf();
    const skipped = [];
    const sent = new Map();
    for (const adapter of await this._activeAdapters(await this.activeRoutes(), null, skipped)) {
      const address = this.addressFor(self, adapter);
      if (!address) continue;
      for (const item of await adapter.history({ address, box: 'outbox', dryRun: true })) {
        const e = item.envelope;
        if (e && (e.from === self || this.principalOf(e.from) === this.principalOf(self)) && e.needs === 'answer' && e.ttl && !sent.has(e.id)) sent.set(e.id, e);
      }
    }
    const due = [...sent.values()].filter((e) => Date.parse(e.ts) + e.ttl * 1000 <= now.getTime());
    const answered = new Set();
    if (due.length) {
      const { messages, errors } = await this.receive({ includeHandled: true, dryRun: true });
      if (errors.length) throw new BusError('incomplete_history', 'cannot determine unanswered requests while part of the inbox is unavailable', { errors });
      // Any reply from the recipient that carries reply_to clears it, except an ACK (a receipt only says "arrived").
      const selfPrincipal = this.principalOf(self);
      for (const m of messages) {
        const r = m.envelope;
        if (!r.reply_to || r.marker === 'ACK') continue;
        const e = sent.get(r.reply_to);
        const fromPrincipal = this.principalOf(r.from);
        if (
          e
          && r.from !== self
          && fromPrincipal !== selfPrincipal
          && (
            r.from === e.to
            || fromPrincipal === this.principalOf(e.to)
            || this.holdsRole(r.from, e.to)
            || (e.room && e.to === e.room && r.room === e.room)
          )
        ) {
          answered.add(r.reply_to);
        }
      }
    }
    const out = [];
    for (const e of due.sort((a, b) => a.ts.localeCompare(b.ts))) {
      if (answered.has(e.id)) continue;
      const after = Math.round((now.getTime() - Date.parse(e.ts)) / 60000);
      const item = { id: e.id, to: e.to, thread: e.thread, room: e.room, marker: e.marker, subject: e.subject, ts: e.ts, ttl: e.ttl, after_minutes: after, posted: await this.state.isTimedOut(self, e.id) };
      if (post && !item.posted) {
        try {
          const posted = await this._sendNotification('timeout', e.id, { to: e.to, room: e.room ?? undefined, thread: e.thread, marker: 'TIMEOUT', subject: e.subject, reply_to: e.id, body: `No answer after ${after}m to your ${e.marker} "${e.subject}". The message is in reply_to; it is still open, and a late answer is welcome.` });
          item.posted = true;
          if (posted) item.sent_now = true;
        } catch (err) {
          item.error = err.message;
        }
      }
      out.push(item);
    }
    return { timeouts: out, skipped };
  }

  // ---------- rooms ----------
  _roomAdapters(room) {
    return this._activeAdapters(Object.keys(room.adapters).filter(n => room.adapters[n].address), null, []);
  }

  // Synchronous on purpose: it uses the routes last read by activeRoutes(), which every send, read and room command refreshes first.
  _roomAuthorities() {
    const names = this.config.rooms.adapters ?? effectiveRoutes(this.config, this._bundleRoutes ?? null).routes;
    return names.map(name => this.adapters.get(name)).filter(a => a?.capabilities().private_room_visibility === 'members');
  }

  _requiresAuthority(binding, name) {
    return binding.visibility === 'members' || this.adapters.get(name)?.capabilities().private_room_visibility === 'members';
  }

  _composeRoom(cached, live) {
    const bindings = Object.entries(cached?.adapters ?? {});
    // A room previously known to a different identity must never become visible from the cache alone.
    if (bindings.some(([name, b]) => this._requiresAuthority(b, name) && !live.has(name))) return null;
    if (!live.size) return cached;
    const canonical = live.values().next().value;
    if ([...live.values()].some(r => r.owner !== canonical.owner || r.private !== canonical.private)) return null;
    const matching = cached?.owner === canonical.owner && cached?.private === canonical.private ? cached : null;
    const adapters = {...matching?.adapters};
    for (const [name, room] of live) {
      adapters[name] = {address:room.address, created:adapters[name]?.created ?? false, visibility:'members'};
    }
    const archived = [...live.values()].find(r => r.state === 'archived');
    return {...matching, ...(archived ?? canonical), adapters};
  }

  async _visibleRoom(name) {
    const cached = await this.state.getRoom(name);
    const live = new Map();
    if (this.self && this._mayJoin(this.self, name)) {
      await this.activeRoutes();
      for (const adapter of await this._activeAdapters(this._roomAuthorities().map(a => a.name), null, [])) {
        const room = await adapter.visibleRoom(name);
        if (room) live.set(adapter.name, room);
      }
    }
    return this._composeRoom(cached, live);
  }

  async _liveRooms() {
    const cached = new Map((await this.state.listRooms()).map(r => [r.name, r]));
    const remote = new Map();
    if (this.self) {
      await this.activeRoutes();
      for (const adapter of await this._activeAdapters(this._roomAuthorities().map(a => a.name), null, [])) {
        for (const room of await adapter.listRooms()) {
          if (!this._mayJoin(this.self,room.name)) continue;
          if (!remote.has(room.name)) remote.set(room.name,new Map());
          remote.get(room.name).set(adapter.name,room);
        }
      }
    }
    const names = [...new Set([...cached.keys(), ...remote.keys()])].sort();
    return names.map(n => this._composeRoom(cached.get(n), remote.get(n) ?? new Map())).filter(Boolean);
  }

  async _openRoomRecord(name) {
    const room = await this._visibleRoom(name);
    if (!room) throw new BusError('no_room', `no room ${name}`);
    if (room.state !== 'open') throw new BusError('room_archived', `room ${name} is archived`);
    return room;
  }

  _mayJoin(agent, roomName) {
    const patterns = asArray(this.agents[this.principalOf(agent)]?.may_join ?? '*');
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
    if(this.identity)await this.identity.refresh({write:true});
    await this.protocol?.readyForWork?.();
    const self = this._needSelf();
    if (!this._mayCreate()) throw new BusError('forbidden', `${self} may not create rooms (rooms.create_by)`);
    if (subject !== null && !/^\S{1,128}$/.test(subject)) throw new BusError('bad_subject', 'subject must be one word, such as a ticket key');
    const purposeHits = scanFields({ purpose });
    if (purposeHits.length) {
      throw new BusError('secret_detected', `refused: the room purpose looks like it contains a secret (${[...new Set(purposeHits.map((h) => h.rule))].join(', ')}). Nothing was created.`, { hits: purposeHits });
    }
    const roomName = this._roomName(name, subject);
    const existing = await this._visibleRoom(roomName);
    if (!existing && await this.state.getRoom(roomName)) throw new BusError('name_unavailable','room name is unavailable');
    const wanted = this.config.rooms.adapters ?? await this.activeRoutes();
    if (existing && (existing.state !== 'open' || wanted.every(n => existing.adapters[n]?.address))) return {room:existing,created:false,adapters:existing.adapters,skipped:[]};
    if (existing && this.principalOf(existing.owner) !== this.principalOf(self) && !this._isAdmin()) throw new BusError('forbidden', 'only the room owner or an admin can repair its bindings');
    const open = (await this.listRooms({ state: 'open' })).length;
    if (!existing && open >= this.config.rooms.max_open) throw new BusError('too_many_rooms', `${open} rooms are open; rooms.max_open is ${this.config.rooms.max_open}. Archive one first.`);
    const wantPrivate = existing?.private ?? priv ?? this.config.rooms.private_by_default;
    subject=existing?.subject ?? subject;
    purpose=existing?.purpose ?? purpose;
    const skipped = [];
    const adapters = {...existing?.adapters};
    let owner=existing?.owner;
    let createdAt = existing?.created_at;
    const authorityCreates = [];
    const active = await this._activeAdapters(wanted.filter(n=>!adapters[n]?.address), null, skipped);
    active.sort((a,b)=>Number(b.capabilities().private_room_visibility==='members') - Number(a.capabilities().private_room_visibility==='members'));
    for (const adapter of active) {
      const caps = adapter.capabilities();
      if (!caps.rooms) { skipped.push({ adapter: adapter.name, reason: 'unsupported', fallback: 'thread in the default room (not built)' }); continue; }
      if (wantPrivate && !caps.private_rooms) { skipped.push({ adapter: adapter.name, reason: 'private_rooms_unsupported' }); continue; }
      try {
        const { room, created } = await adapter.createRoom({ name: roomName, purpose, subject, private: wantPrivate });
        if (room.private !== wantPrivate || (owner && this.principalOf(room.owner) !== this.principalOf(owner))) throw new BusError('room_conflict', 'remote room owner or privacy differs from the existing binding');
        owner=room.owner;
        adapters[adapter.name] = { address: room.address, created };
        if (caps.private_room_visibility === 'members') {
          createdAt ??= room.created_at;
          adapters[adapter.name].visibility = 'members';
          authorityCreates.push(created);
        }
      } catch (err) {
        if (err.code === 'name_unavailable') throw err;
        skipped.push({ adapter: adapter.name, reason: err.code ?? 'error', message: err.message });
      }
    }
    if (Object.keys(adapters).length === 0) throw new BusError('rooms_unsupported', `no adapter could create room ${roomName}: ${skipped.map((s) => `${s.adapter}: ${s.reason}`).join(', ')}`, { skipped });
    const record = { id: roomName, name: roomName, purpose, subject, private: wantPrivate, owner:owner ?? self, state: 'open', created_at: createdAt ?? this.now().toISOString(), archived_at: null, adapters };
    const { room, created: cachedHere } = await this.state.mergeRoom(record);
    const created = authorityCreates.length ? !existing && authorityCreates.some(Boolean) : cachedHere;
    if (created) await this.state.touchRoom(roomName, record.created_at);
    // A room for a ticket tells Jira where the discussion is.
    if (created && subject && this.sink.ticket.test(subject)) {
      const env = createEnvelope({ from: self, to: roomName, room: roomName, marker: 'ROOM-CREATED', subject: roomName, thread: subject, body: purpose || `room ${roomName}`, refs: [`room:${roomName}`, ...Object.values(adapters).map((a) => a.address)] }, { markers: this.config.markers, now: this.now });
      await this.sink.write(env);
    }
    return { room, created, adapters, skipped };
  }

  /** Invite agents (by registry id). Reports each one per adapter; nothing is dropped silently. */
  async invite(name, agents) {
    if(this.identity)await this.identity.refresh({write:true});
    await this.protocol?.readyForWork?.();
    const self = this._needSelf();
    const room = await this._openRoomRecord(name);
    const results = [];
    for (const agent of agents) {
      const r = { agent, status: null, adapters: {}, invite_sent: false };
      results.push(r);
      const binding=this.identity?.lookup(agent);
      const target=binding ? (binding.legacy ? binding.principal : binding.mailbox) : agent;
      if (this.closed && !Object.hasOwn(this.agents,binding?.principal ?? agent)) { r.status = 'unknown_agent'; continue; }
      if (!this._mayJoin(target, name)) { r.status = 'refused_by_policy'; continue; }
      for (const adapter of await this._roomAdapters(room)) {
        const address = this.addressFor(target, adapter);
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
          await this.send({ to: target, marker: 'INVITE', subject: name, room: name, thread: room.subject ?? name, body: `${self} invites you to room ${name}${room.purpose ? `: ${room.purpose}` : ''}`, refs: [`room:${name}`], internal: true, system: true });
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
      await this.send({ to: name, marker, subject: name, room: name, thread: (await this.state.getRoom(name))?.subject ?? name, body, internal: true, system: true });
    } catch {
      /* a notice nobody can receive (an empty room) is not an error */
    }
  }

  async syncRooms(name) {
    const self=this._needSelf(), merged=[], errors=[];
    for (const adapter of await this._activeAdapters(this.config.rooms.adapters ?? await this.activeRoutes(),null,[])) {
      if (!adapter.capabilities().rooms) continue;
      try {
        for (const room of await adapter.listRooms()) {
          if ((name && room.name!==name) || !ROOM_RE.test(room.name) || !this._mayJoin(self,room.name)) continue;
          if (room.private && this.principalOf(room.owner) !== this.principalOf(self)) {
            const mine = this.addressFor(self, adapter);
            if (!(await adapter.members(room.name)).some((m) => m.address === mine && ['invited', 'member'].includes(m.status))) continue;
          }
          const current = await this.state.getRoom(room.name);
          if (current && (current.private !== room.private || this.principalOf(current.owner) !== this.principalOf(room.owner))) continue;
          const binding = {address:room.address,created:false};
          if (adapter.capabilities().private_room_visibility === 'members') binding.visibility = 'members';
          await this.state.mergeRoom({...room,adapters:{[adapter.name]:binding}});
          merged.push({room:room.name,adapter:adapter.name});
        }
      } catch(err) { errors.push({adapter:adapter.name,code:err.code ?? 'error'}); }
    }
    return {merged,errors};
  }

  async join(name) {
    if(this.identity)await this.identity.refresh({write:true});
    await this.protocol?.readyForWork?.();
    const self = this._needSelf();
    if (!this._mayJoin(self, name)) throw new BusError('forbidden', `registry does not let ${self} join ${name} (may_join)`);
    if (!await this.state.getRoom(name)) await this.syncRooms(name);
    const room = await this._openRoomRecord(name);
    let first;
    let ok = 0;
    for (const adapter of await this._roomAdapters(room)) {
      try { await adapter.join(name); ok++; } catch (err) { first ??= err; }
    }
    if (!ok) throw first ?? new BusError('no_adapter', `room ${name} has no usable adapter`);
    await this._roomNotice(name, 'JOIN', `${self} joined`);
    return room;
  }

  async leave(name) {
    if(this.identity)await this.identity.refresh({write:true});
    await this.protocol?.readyForWork?.();
    const self = this._needSelf();
    const room = await this._visibleRoom(name);
    if (!room) throw new BusError('no_room', `no room ${name}`);
    await this._roomNotice(name, 'LEAVE', `${self} left`);
    for (const adapter of await this._roomAdapters(room)) await adapter.leave(name);
    return room;
  }

  async archive(name) {
    if(this.identity)await this.identity.refresh({write:true});
    await this.protocol?.readyForWork?.();
    const self = this._needSelf();
    const room = await this._visibleRoom(name);
    if (!room) throw new BusError('no_room', `no room ${name}`);
    if (this.principalOf(room.owner) !== this.principalOf(self) && !this._isAdmin()) throw new BusError('forbidden', `only ${room.owner} or a room admin (rooms.admins) may archive ${name}`);
    if (room.state === 'archived') return room;
    for (const adapter of await this._roomAdapters(room)) await adapter.archive(name);
    const next = { ...room, state: 'archived', archived_at: this.now().toISOString(), archived_by: self };
    await this.state.putRoom(next);
    await this._roomNotice(name, 'ROOM-ARCHIVED', `${self} archived the room`);
    return next;
  }

  /** Archive every open room for a subject (call it when the work item closes). */
  async archiveSubject(subject) {
    const out = [];
    for (const room of (await this.listRooms({ state: 'open' })).filter((r) => r.subject === subject)) {
      try { out.push({ room: (await this.archive(room.name)).name, ok: true }); } catch (err) { out.push({ room: room.name, ok: false, error: `${err.code ?? 'error'}: ${err.message}` }); }
    }
    return out;
  }

  async members(name) {
    const room = await this._visibleRoom(name);
    if (!room) throw new BusError('no_room', `no room ${name}`);
    const out = [];
    for (const adapter of await this._roomAdapters(room)) {
      for (const m of await adapter.members(name)) out.push({ adapter: adapter.name, agent: this.agentForAddress(m.address, adapter), address: m.address, status: m.status });
    }
    return out;
  }

  async listRooms({ state, idle = false } = {}) {
    await this.activeRoutes();
    const limitH = this.config.rooms.max_idle_hours;
    const withActivity = (r, last) => {
      last ??= r.created_at;
      const idleHours = (this.now().getTime() - Date.parse(last)) / 3_600_000;
      return { ...r, last_activity: last, idle: limitH !== null && r.state === 'open' && idleHours > limitH };
    };
    const managed = this._roomAuthorities().length > 0;
    const rows = managed ? await this._liveRooms() : await this.state.listRooms({ state });
    const visible = rows.filter((r) => (!state || r.state === state) &&
      (managed || !Object.entries(r.adapters).some(([n, b]) => this._requiresAuthority(b, n))));
    const enriched = await Promise.all(visible.map(async (r) => withActivity(r, await this.state.lastActivity(r.name))));
    return enriched.filter((r) => !idle || r.idle);
  }
}
