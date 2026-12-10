import { Adapter } from './base.mjs';
import { BusError } from '../errors.mjs';
import { AGENT_RE, ROOM_RE, bodyBytes, validate, validateRefs } from '../envelope.mjs';

/**
 * In-memory adapter for tests. A FakeHub is the "product"; each FakeAdapter is one agent's
 * handle on it. Everything the conformance suite expects of a real product is modelled here.
 */
export class FakeHub {
  constructor() {
    this.boxes = new Map(); // agent -> { inbox: [], outbox: [], ids: Set }
    this.rooms = new Map(); // name -> { room, members: Map(address -> { status }) }
  }

  box(agent) {
    if (!this.boxes.has(agent)) this.boxes.set(agent, { inbox: [], outbox: [], inIds: new Set(), outIds: new Set() });
    return this.boxes.get(agent);
  }
}

const pad = (n) => String(n).padStart(12, '0');

export class FakeAdapter extends Adapter {
  constructor({ agent, hub = new FakeHub(), maxSize = 4096, admins = [], capabilities = {}, pollMs = 20, name = 'fake' } = {}) {
    super({ agent, pollMs });
    this.name = name;
    this.hub = hub;
    this.maxSize = maxSize;
    this.admins = admins;
    this.caps = {
      rooms: true, private_rooms: true, invite: true, archive: true, threads: true, edit: false, push: false,
      max_size: maxSize, rate_limit: null, retention: null, formatting: 'plain', shared_identity: false,
      agent_id_addresses: true, network: false, local_compaction: false, ...capabilities,
    };
  }

  capabilities() {
    return { ...this.caps };
  }

  // --- enrollment contract: this adapter has no credentials (see base.mjs) ---
  credentialSpec() { return []; }
  async issue() { return { credentials: {}, config: {} }; }
  async onEnroll() { return { config: {}, steps: [] }; }
  async onRevoke() { return { rotate: [], notes: [] }; }

  /** The same product, seen again by a fresh instance (what a restart looks like). */
  reopen() {
    return new FakeAdapter({ agent: this.agent, hub: this.hub, maxSize: this.maxSize, admins: this.admins, capabilities: this.caps, pollMs: this.pollMs, name: this.name });
  }

  async send(envelope, { recipients, system = false } = {}) {
    validate(envelope);
    if (envelope.from !== this.agent) throw new BusError('identity', `adapter is bound to ${this.agent}, not ${envelope.from}`);
    if (bodyBytes(envelope) > this.maxSize) throw new BusError('too_large', `body is ${bodyBytes(envelope)} bytes; this adapter takes ${this.maxSize}`);
    let targets = recipients ?? [envelope.to];
    if (envelope.room) {
      const entry = this.hub.rooms.get(envelope.room);
      if (!entry) throw new BusError('no_room', `no room ${envelope.room}`);
      if (!system) {
        if (entry.room.state !== 'open') throw new BusError('room_archived', `room ${envelope.room} is archived`);
        if (entry.members.get(this.agent)?.status !== 'member') throw new BusError('not_member', `${this.agent} is not a member of ${envelope.room}`);
      }
    }
    for (const t of targets) if (!AGENT_RE.test(t)) throw new BusError('bad_address', `bad address ${t}`);
    const stored = { envelope, sender: this.agent };
    const out = this.hub.box(this.agent);
    if (!out.outIds.has(envelope.id)) {
      out.outIds.add(envelope.id);
      out.outbox.push({ ...stored, cursor: pad(out.outbox.length + 1) });
    }
    let fresh = 0;
    for (const t of targets) {
      const box = this.hub.box(t);
      if (box.inIds.has(envelope.id)) continue;
      box.inIds.add(envelope.id);
      box.inbox.push({ ...stored, cursor: pad(box.inbox.length + 1) });
      fresh++;
    }
    return { adapter: this.name, id: envelope.id, ref: `fake:${envelope.id}`, duplicate: fresh === 0, delivered: targets };
  }

  async history({ address, box = 'inbox', thread, room } = {}, since) {
    const list = this.hub.box(address ?? this.agent)[box === 'outbox' ? 'outbox' : 'inbox'];
    return list
      .filter((m) => (since === undefined || m.cursor > since) && (!thread || m.envelope.thread === thread) && (room === undefined || m.envelope.room === room))
      .map((m) => ({ envelope: m.envelope, raw: { adapter: this.name, sender: m.sender }, cursor: m.cursor }));
  }

  identity(raw) {
    return raw.sender;
  }

  // --- rooms ---
  _entry(name) {
    const entry = this.hub.rooms.get(name);
    if (!entry) throw new BusError('no_room', `no room ${name}`);
    return entry;
  }

  _open(name) {
    const entry = this._entry(name);
    if (entry.room.state !== 'open') throw new BusError('room_archived', `room ${name} is archived`);
    return entry;
  }

  _view(room) {
    return { ...room, refs: Array.isArray(room.refs) ? [...room.refs] : [] };
  }

  async createRoom({ name, purpose = '', subject = null, private: priv = false, refs = [] } = {}) {
    if (!ROOM_RE.test(name ?? '')) throw new BusError('bad_room_name', `room name must match ${ROOM_RE}`);
    const cleanRefs = validateRefs(refs, { code: 'bad_room_refs', label: 'room refs' });
    const existing = this.hub.rooms.get(name);
    if (existing) return { room: this._view(existing.room), created: false };
    const room = { id: name, name, purpose, subject, private: !!priv, owner: this.agent, state: 'open', created_at: new Date().toISOString(), archived_at: null, address: `fake:${name}`, refs: cleanRefs };
    this.hub.rooms.set(name, { room, members: new Map([[this.agent, { status: 'member' }]]) });
    return { room: this._view(room), created: true };
  }

  async updateRoom({ name, purpose, subject, refs } = {}) {
    const entry = this._open(name);
    if (entry.room.owner !== this.agent && !this.admins.includes(this.agent)) {
      throw new BusError('forbidden', `only the owner or an admin may update ${name}`);
    }
    if (purpose !== undefined) entry.room.purpose = String(purpose);
    if (subject !== undefined) entry.room.subject = subject;
    if (refs !== undefined) entry.room.refs = validateRefs(refs, { code: 'bad_room_refs', label: 'room refs' });
    return this._view(entry.room);
  }

  async invite(name, addresses) {
    const entry = this._open(name);
    if (entry.members.get(this.agent)?.status !== 'member') throw new BusError('not_member', `${this.agent} is not a member of ${name}`);
    return addresses.map((address) => {
      if (!AGENT_RE.test(address)) return { address, status: 'invalid_address' };
      const cur = entry.members.get(address)?.status;
      if (cur === 'member') return { address, status: 'already_member' };
      if (cur === 'invited') return { address, status: 'already_invited' };
      entry.members.set(address, { status: 'invited' });
      return { address, status: 'invited' };
    });
  }

  async join(name) {
    const entry = this._open(name);
    const cur = entry.members.get(this.agent)?.status;
    if (cur !== 'member') {
      if (cur !== 'invited' && entry.room.private) throw new BusError('not_invited', `${name} is private: ask a member to invite ${this.agent}`);
      entry.members.set(this.agent, { status: 'member' });
    }
    return this._view(entry.room);
  }

  async leave(name) {
    const entry = this._entry(name);
    if (entry.members.get(this.agent)?.status === 'member') entry.members.set(this.agent, { status: 'left' });
    return this._view(entry.room);
  }

  async archive(name) {
    const entry = this._entry(name);
    if (entry.room.owner !== this.agent && !this.admins.includes(this.agent)) throw new BusError('forbidden', `only the owner or an admin may archive ${name}`);
    if (entry.room.state === 'open') {
      entry.room.state = 'archived';
      entry.room.archived_at = new Date().toISOString();
    }
    return this._view(entry.room);
  }

  async members(name) {
    return [...this._entry(name).members].map(([address, v]) => ({ address, status: v.status }));
  }

  async listRooms({ state } = {}) {
    return [...this.hub.rooms.values()].map((e) => this._view(e.room)).filter((r) => !state || r.state === state);
  }
}
