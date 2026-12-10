import { DeliveryCoordinator } from './delivery.mjs';
import { BusEventBus } from './events.mjs';
import { InboundPipeline } from './inbound.mjs';
import {
  InterceptorPipeline,
  ROUTER_INBOUND_SLOTS,
  ROUTER_OUTBOUND_SLOTS,
} from './interceptors.mjs';
import { NotificationCoordinator } from './notifications.mjs';
import { RegistryPolicy } from './registry.mjs';
import { RoomManager } from './room-manager.mjs';
export {
  CONTROL_PRIORITY_MARKERS,
  ChronologicalInboxStrategy,
  INBOX_TIERS,
  PriorityInboxStrategy,
  defaultInboxStrategy,
  waitMetadata,
} from './inbox-policy.mjs';

/**
 * Router (GoF Facade).
 *
 * Presents a single cohesive API over focused collaborators:
 *   - RegistryPolicy (`lib/registry.mjs`): agent/role/identity resolution, allowlists, routes
 *   - DeliveryCoordinator (`lib/delivery.mjs`): outbound validation, outbox journaling, fan-out
 *   - InboundPipeline (`lib/inbound.mjs`): inbound validation chain, rejection caching, floor tracking
 *   - RoomManager (`lib/room-manager.mjs`): room lifecycle, visibility composition, sync, listing
 *   - NotificationCoordinator (`lib/notifications.mjs`): quiet hours, digests, auto-receipts, timeouts
 */
const COLLABORATORS = new WeakMap();

function collaboratorsFor(router) {
  let set = COLLABORATORS.get(router);
  if (!set) {
    set = {
      registry: new RegistryPolicy(router),
      delivery: new DeliveryCoordinator(router),
      inbound: new InboundPipeline(router),
      rooms: new RoomManager(router),
      notifications: new NotificationCoordinator(router),
    };
    COLLABORATORS.set(router, set);
  }
  return set;
}

export class Router {
  constructor({
    config,
    adapters,
    self,
    identity = null,
    state,
    sink,
    now = () => new Date(),
    version = null,
    events = null,
    scrubber = null,
  }) {
    this.config = config;
    this.version = version;
    this.adapters = adapters;
    this.self = self;
    this.identity = identity;
    this.state = state;
    this.sink = sink;
    this.now = now;
    this.events = events ?? new BusEventBus();
    this.scrubber = scrubber ?? null;
    const collab = collaboratorsFor(this);
    this.outboundInterceptors = new InterceptorPipeline({
      name: 'router-outbound',
      slots: ROUTER_OUTBOUND_SLOTS,
      coreHandlers: collab.delivery.coreHandlers(),
    });
    this.inboundInterceptors = new InterceptorPipeline({
      name: 'router-inbound',
      slots: ROUTER_INBOUND_SLOTS,
      coreHandlers: collab.inbound.coreHandlers(),
    });
  }

  get _registry() { return collaboratorsFor(this).registry; }
  get _delivery() { return collaboratorsFor(this).delivery; }
  get _inbound() { return collaboratorsFor(this).inbound; }
  get _rooms() { return collaboratorsFor(this).rooms; }
  get _notifications() { return collaboratorsFor(this).notifications; }

  // ---------- events & interceptors ----------
  emitEvent({ type, tier = 'runtime', source = 'router', actor = this.self ?? null, seq = null, data = {} }) {
    if (!this.events) return null;
    const cleanActor = typeof actor === 'string' && actor.trim() ? actor : null;
    const cleanData = this.scrubber ? this.scrubber.redactDeep(data) : data;
    return this.events.emit({ type, tier, source, actor: cleanActor, seq, data: cleanData });
  }

  useOutbound(slot, handler, opts) {
    return this.outboundInterceptors.use(slot, handler, opts);
  }

  useInbound(slot, handler, opts) {
    return this.inboundInterceptors.use(slot, handler, opts);
  }

  inspectInterceptors() {
    return {
      outbound: this.outboundInterceptors.inspect(),
      inbound: this.inboundInterceptors.inspect(),
    };
  }

  // ---------- registry & policy ----------
  get agents() { return this._registry.agents; }
  get roles() { return this._registry.roles; }
  get closed() { return this._registry.closed; }
  get markers() { return this._registry.markers; }

  set protocol(runtime) {
    this._protocol = runtime;
    for (const adapter of this.adapters.values()) adapter.setProtocol?.(runtime);
  }
  get protocol() { return this._protocol; }

  _needSelf() { return this._registry.needSelf(); }
  principalOf(endpoint) { return this._registry.principalOf(endpoint); }
  holders(role) { return this._registry.holders(role); }
  holdsRole(agent, role) { return this._registry.holdsRole(agent, role); }
  isApprover(id = this.self) { return this._registry.isApprover(id); }
  _isAgentOrRole(name) { return this._registry.isAgentOrRole(name); }
  resolveAgents(to) { return this._registry.resolveAgents(to); }
  addressFor(agent, adapter) { return this._registry.addressFor(agent, adapter); }
  agentForAddress(address, adapter) { return this._registry.agentForAddress(address, adapter); }
  agentForIdentity(identity, adapter) { return this._registry.agentForIdentity(identity, adapter); }
  _listed(list, agent = this.self) { return this._registry.listed(list, agent); }
  _mayCreate() { return this._registry.mayCreate(); }
  _isAdmin() { return this._registry.isAdmin(); }
  _mayJoin(agent, roomName) { return this._registry.mayJoin(agent, roomName); }
  _checkAllowed(env, opts) { return this._registry.checkAllowed(env, opts); }
  routeState() { return this._registry.routeState(); }
  activeRoutes() { return this._registry.activeRoutes(); }
  _activeAdapters(names, env, reasons) { return this._registry.activeAdapters(names, env, reasons); }

  // ---------- outbound delivery ----------
  send(opts) { return this._delivery.send(opts); }
  retrySubmission(key) { return this._delivery.retrySubmission(key); }
  _dispatch(env, opts, plans, result, journal, save, retry) {
    return this._delivery.dispatch(env, opts, plans, result, journal, save, retry);
  }
  _post(envelope, adapter, options, meta) { return this._delivery.post(envelope, adapter, options, meta); }
  _sendJournaled(envelope, adapter, eligible, result, journal, save, retry) {
    return this._delivery.sendJournaled(envelope, adapter, eligible, result, journal, save, retry);
  }
  _messageById(id) { return this._delivery.messageById(id); }
  _recipients(env, adapter, ctx) { return this._delivery.recipients(env, adapter, ctx); }
  _autoArchive(env, result) { return this._delivery.autoArchive(env, result); }

  // ---------- inbound pipeline ----------
  _itemKey(adapter, item) { return this._inbound.itemKey(adapter, item); }
  _addressedToMe(env) { return this._inbound.addressedToMe(env); }
  _accept(item, adapter, cache, acknowledged) { return this._inbound.accept(item, adapter, cache, acknowledged); }
  receive(opts) { return this._inbound.receive(opts); }
  markHandled(messages) { return this._inbound.markHandled(messages); }

  // ---------- notifications & quiet hours ----------
  isUrgent(env) { return this._notifications.isUrgent(env); }
  isHeld(env, agent = this.self) { return this._notifications.isHeld(env, agent); }
  _quietNotice(agent, env) { return this._notifications.quietNotice(agent, env); }
  nextAnnouncements(opts) { return this._notifications.nextAnnouncements(opts); }
  _sendNotification(kind, id, options) { return this._notifications.sendNotification(kind, id, options); }
  sendReceipts(messages, opts) { return this._notifications.sendReceipts(messages, opts); }
  timeouts(opts) { return this._notifications.timeouts(opts); }

  // ---------- room management ----------
  _roomAdapters(room) { return this._rooms.roomAdapters(room); }
  _roomAuthorities() { return this._rooms.roomAuthorities(); }
  _requiresAuthority(binding, name) { return this._rooms.requiresAuthority(binding, name); }
  _composeRoom(cached, live) { return this._rooms.composeRoom(cached, live); }
  _visibleRoom(name) { return this._rooms.visibleRoom(name); }
  _liveRooms() { return this._rooms.liveRooms(); }
  _openRoomRecord(name) { return this._rooms.openRoomRecord(name); }
  _roomName(name, subject) { return this._rooms.roomName(name, subject); }
  createRoom(opts) { return this._rooms.createRoom(opts); }
  showRoom(name) { return this._rooms.showRoom(name); }
  updateRoom(opts) { return this._rooms.updateRoom(opts); }
  invite(name, agents) { return this._rooms.invite(name, agents); }
  _roomNotice(name, marker, body) { return this._rooms.roomNotice(name, marker, body); }
  syncRooms(name) { return this._rooms.syncRooms(name); }
  join(name) { return this._rooms.join(name); }
  leave(name) { return this._rooms.leave(name); }
  archive(name) { return this._rooms.archive(name); }
  archiveSubject(subject) { return this._rooms.archiveSubject(subject); }
  members(name) { return this._rooms.members(name); }
  listRooms(opts) { return this._rooms.listRooms(opts); }
}
