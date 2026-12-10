import { SlackAdapter } from '../adapters/slack.mjs';
import { BusError } from '../errors.mjs';
import { CONTROL_MARKERS } from '../markers.mjs';
import { scrubText } from '../secrets.mjs';
import { BackboneExtension, scrubEnvelope } from './base.mjs';

/**
 * SlackExtension (EIP Messaging Bridge / Channel Adapter).
 *
 * Wraps the existing SlackAdapter as a first-class NATS-backbone extension.
 * Zero network imports live here: all Slack Web API and Socket Mode operations
 * delegate directly to SlackAdapter.
 *
 * Modes:
 *   - `replicate` (default): one-way outbound replication from NATS backbone to Slack.
 *   - `bridge`: bidirectional replication + inbound polling of Slack messages back onto the backbone.
 */
const DEFAULT_MAX_ADAPTERS = 64;

export class SlackExtension extends BackboneExtension {
  #env;
  #slackOpts;
  #adapterFactory;
  #injectedAdapter;
  #adapters = new Map();
  #maxAdapters;
  #cursors = new Map();
  #pendingCursors = new Map();
  #seenOutbound = new Set();

  constructor({
    name = 'slack',
    mode = 'replicate',
    agent = null,
    admins = [],
    markers = null,
    agentIds = null,
    env = process.env,
    channel = null,
    users = {},
    display_names = undefined,
    displayNames = undefined,
    icon_emoji = undefined,
    iconEmoji = undefined,
    human_to = undefined,
    humanTo = undefined,
    max_size = undefined,
    maxSize = undefined,
    poll_ms = undefined,
    pollMs = undefined,
    min_interval_ms = undefined,
    minIntervalMs = undefined,
    lookback_hours = undefined,
    lookbackHours = undefined,
    readCacheMs = undefined,
    stateTtlMs = undefined,
    listTtlMs = undefined,
    api_base = undefined,
    apiBase = undefined,
    watch_agents = undefined,
    watchAgents = undefined,
    max_adapters = undefined,
    maxAdapters = undefined,
    touch_on_poll = undefined,
    touchOnPoll = undefined,
    debug = false,
    adapter = null,
    adapterFactory = null,
    rooms = null,
    enabled = true,
  } = {}) {
    if (!['replicate', 'bridge'].includes(mode)) {
      throw new BusError('bad_config', `slack extension "${name}" only supports mode "replicate" or "bridge"`);
    }
    const effMaxAdapters = maxAdapters ?? max_adapters ?? DEFAULT_MAX_ADAPTERS;
    if (!Number.isInteger(effMaxAdapters) || effMaxAdapters < 1) {
      throw new BusError('bad_config', `slack extension "${name}" maxAdapters must be a positive integer`);
    }
    super({ name, type: 'slack', mode, rooms, markers, enabled });
    this.#env = env;
    this.#injectedAdapter = adapter ?? null;
    this.#adapterFactory = adapterFactory ?? null;
    this.#maxAdapters = effMaxAdapters;
    this.touchOnPoll = Boolean(touchOnPoll ?? touch_on_poll ?? false);
    const resolvedHumanTo = humanTo ?? human_to ?? null;
    this.agent = agent ?? adapter?.agent ?? resolvedHumanTo ?? admins?.[0] ?? 'slack-bridge';
    this.admins = [...(admins ?? [])];
    this.watchAgents = [
      ...new Set(
        (watchAgents ?? watch_agents ?? [agent ?? adapter?.agent, resolvedHumanTo].filter(Boolean)),
      ),
    ];
    this.#slackOpts = {
      name,
      env,
      admins: this.admins,
      ...(markers ? { markers } : {}),
      ...(agentIds ? { agentIds } : {}),
      channel,
      users: users ?? {},
      displayNames: displayNames ?? display_names ?? {},
      iconEmoji: iconEmoji ?? icon_emoji ?? null,
      humanTo: resolvedHumanTo,
      ...(maxSize ?? max_size ? { maxSize: maxSize ?? max_size } : {}),
      ...(pollMs ?? poll_ms ? { pollMs: pollMs ?? poll_ms } : {}),
      ...((minIntervalMs ?? min_interval_ms) !== undefined ? { minIntervalMs: minIntervalMs ?? min_interval_ms } : {}),
      ...(lookbackHours ?? lookback_hours ? { lookbackHours: lookbackHours ?? lookback_hours } : {}),
      ...(readCacheMs !== undefined ? { readCacheMs } : {}),
      ...(stateTtlMs !== undefined ? { stateTtlMs } : {}),
      ...(listTtlMs !== undefined ? { listTtlMs } : {}),
      ...(apiBase ?? api_base ? { apiBase: apiBase ?? api_base } : {}),
      ...(debug ? { debug: typeof debug === 'function' ? debug : (m) => console.error(`agent-bus extension ${name}: ${m}`) } : {}),
    };
  }

  capabilities() {
    return {
      replicate: true,
      ingest: this.mode === 'bridge',
      rooms: true,
      tap: false,
      ui_enhance: false,
    };
  }

  get cachedAdapterCount() {
    return this.#adapters.size;
  }

  _adapterFor(agent = this.agent) {
    if (this.#injectedAdapter && (!agent || this.#injectedAdapter.agent === agent)) {
      return this.#injectedAdapter;
    }
    const who = agent ?? this.agent;
    if (this.#adapters.has(who)) {
      const existing = this.#adapters.get(who);
      this.#adapters.delete(who);
      this.#adapters.set(who, existing);
      return existing;
    }
    const ad = this.#adapterFactory
      ? this.#adapterFactory({ ...this.#slackOpts, agent: who })
      : this.#injectedAdapter && !this.#slackOpts.apiBase && !this.#slackOpts.channel
        ? this.#injectedAdapter
        : new SlackAdapter({ ...this.#slackOpts, agent: who });
    this.#adapters.set(who, ad);
    if (this.#adapters.size > this.#maxAdapters) {
      const oldestKey = this.#adapters.keys().next().value;
      const evicted = this.#adapters.get(oldestKey);
      this.#adapters.delete(oldestKey);
      if (evicted && evicted !== this.#injectedAdapter) {
        Promise.resolve(evicted.close?.()).catch(() => {});
      }
    }
    return ad;
  }

  _defaultAdapter() {
    return this.#injectedAdapter ?? this._adapterFor(this.agent);
  }

  #dedupeKey(event) {
    if (event?.seq !== undefined && event?.seq !== null) return `seq:${event.seq}`;
    if (event?.kind === 'post' && event?.envelope?.id) return `post:${event.envelope.id}`;
    return null;
  }

  #rememberOutbound(key) {
    if (!key) return;
    this.#seenOutbound.add(key);
    if (this.#seenOutbound.size > 4096) {
      this.#seenOutbound.delete(this.#seenOutbound.values().next().value);
    }
  }

  async _memberAdapterForRoom(roomName) {
    const def = this._defaultAdapter();
    try {
      const list = await def.members(roomName);
      const member = list.find((m) => m.status === 'member');
      if (member) return this._adapterFor(member.address);
    } catch {
      /* fallback to default adapter */
    }
    return def;
  }

  async onEvent(event) {
    if (!event || typeof event !== 'object') {
      throw new BusError('bad_extension', 'slack extension event must be an object');
    }
    const key = this.#dedupeKey(event);
    if (key && this.#seenOutbound.has(key)) {
      return { skipped: true, duplicate: true };
    }

    if (event.kind === 'post') {
      if (!event.envelope) throw new BusError('invalid_envelope', 'post event missing envelope');
      if (this.shouldSkipLoop(event.envelope)) {
        this.#rememberOutbound(key);
        return { skipped: true, reason: 'loop' };
      }
      const outbound = this.stampEnvelope(scrubEnvelope(event.envelope));
      const ad = this._adapterFor(outbound.from);
      const recipients = Array.isArray(event.targets) && event.targets.length ? event.targets : undefined;
      const system = CONTROL_MARKERS.includes(outbound.marker);
      const receipt = await ad.send(outbound, { recipients, system });
      this.#rememberOutbound(key);
      return { replicated: true, kind: 'post', receipt };
    }

    if (event.kind === 'create' && event.room) {
      const owner = event.room.owner ?? this.agent;
      const ad = this._adapterFor(owner);
      const res = await ad.createRoom({
        name: event.room.name,
        purpose: scrubText(event.room.purpose ?? ''),
        subject: event.room.subject ? scrubText(event.room.subject) : null,
        private: Boolean(event.room.private),
        refs: Array.isArray(event.room.refs) ? event.room.refs.map((r) => scrubText(r)) : [],
      });
      this.#rememberOutbound(key);
      return { replicated: true, kind: 'create', room: res.room, created: res.created };
    }

    if (event.kind === 'update') {
      const def = this._defaultAdapter();
      const rooms = await def.listRooms().catch(() => []);
      const existing = rooms.find((r) => r.name === event.name);
      const actor = existing?.owner ?? this.admins[0] ?? this.agent;
      const changes = event.changes ?? {};
      const updated = await this._adapterFor(actor).updateRoom({
        name: event.name,
        ...(changes.purpose !== undefined ? { purpose: scrubText(changes.purpose) } : {}),
        ...(changes.subject !== undefined ? { subject: changes.subject ? scrubText(changes.subject) : null } : {}),
        ...(Array.isArray(changes.refs) ? { refs: changes.refs.map((r) => scrubText(r)) } : {}),
      });
      this.#rememberOutbound(key);
      return { replicated: true, kind: 'update', room: updated };
    }

    if (event.kind === 'members') {
      for (const [address, status] of event.changes ?? []) {
        if (status === 'invited') {
          const inviter = await this._memberAdapterForRoom(event.name);
          await inviter.invite(event.name, [address]);
        } else if (status === 'member') {
          await this._adapterFor(address).join(event.name);
        } else if (status === 'left') {
          await this._adapterFor(address).leave(event.name);
        }
      }
      this.#rememberOutbound(key);
      return { replicated: true, kind: 'members', room: event.name };
    }

    if (event.kind === 'archive') {
      const def = this._defaultAdapter();
      const rooms = await def.listRooms().catch(() => []);
      const existing = rooms.find((r) => r.name === event.name);
      const actor = existing?.owner ?? this.admins[0] ?? this.agent;
      await this._adapterFor(actor).archive(event.name);
      this.#rememberOutbound(key);
      return { replicated: true, kind: 'archive', room: event.name };
    }

    this.#rememberOutbound(key);
    return { skipped: true, reason: 'tap_only_event' };
  }

  async pollInbound(ctx = {}) {
    if (this.mode !== 'bridge') return ctx?.transactional ? { items: [], cursors: {} } : [];
    const addresses = this.watchAgents.length ? this.watchAgents : [this.agent];
    const items = [];
    const seenIds = new Set();
    const nextCursors = {};

    for (const address of addresses) {
      const ad = this._adapterFor(address);
      const cursorKey = `slack:${address}`;
      let cursor = ctx.getCursor ? await ctx.getCursor(cursorKey) : this.#cursors.get(cursorKey);
      if (this.touchOnPoll) ad._touch?.();
      const history = await ad.history({ address, box: 'inbox' }, cursor);
      for (const row of history) {
        cursor = row.cursor;
        if (this.shouldSkipLoop(row.envelope)) continue;
        if (seenIds.has(row.envelope.id)) continue;
        seenIds.add(row.envelope.id);
        const senderKind = typeof ad.senderKind === 'function'
          ? ad.senderKind(row.raw)
          : (row.raw?.person === true ? 'person' : 'agent');
        items.push({
          envelope: row.envelope,
          raw: row.raw,
          cursor: row.cursor,
          cursorKey,
          sender_kind: senderKind,
        });
      }
      if (cursor !== undefined) {
        nextCursors[cursorKey] = cursor;
      }
    }

    // Hold cursors pending until ExtensionHost confirms publish via ackInbound or transactional commit.
    this.#pendingCursors = new Map(Object.entries(nextCursors));
    if (ctx?.transactional) {
      const keys = Object.keys(nextCursors);
      return {
        items,
        cursors: nextCursors,
        ...(keys.length === 1 ? { cursorKey: keys[0], cursor: nextCursors[keys[0]] } : {}),
      };
    }
    return items;
  }

  async ackInbound(_items = [], ctx = {}) {
    if (!this.#pendingCursors.size) return;
    const entries = [...this.#pendingCursors.entries()];
    this.#pendingCursors.clear();
    for (const [key, cursor] of entries) {
      this.#cursors.set(key, cursor);
      if (!ctx?.transactional && ctx?.setCursor && cursor !== undefined) {
        await ctx.setCursor(key, cursor);
      }
    }
  }

  async nackInbound(_item, _err, _ctx = {}) {
    this.#pendingCursors.clear();
  }

  async health() {
    const base = await super.health();
    const ad = this._defaultAdapter();
    if (typeof ad.health !== 'function') return base;
    const h = await ad.health();
    return { ...base, ...h, mode: this.mode, capabilities: this.capabilities() };
  }

  async stop() {
    const toClose = new Set([...this.#adapters.values()]);
    if (this.#injectedAdapter) toClose.add(this.#injectedAdapter);
    this.#adapters.clear();
    await Promise.allSettled([...toClose].map((a) => a.close?.()));
    await super.stop();
  }
}
