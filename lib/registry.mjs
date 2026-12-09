import { AGENT_RE } from './envelope.mjs';
import { BusError } from './errors.mjs';
import { ENROLL_MARKERS } from './markers.mjs';
import { PERSON_MARKERS } from './person.mjs';
import { effectiveRoutes } from './routes.mjs';
import { asArray, globMatch } from './util.mjs';

/**
 * RegistryPolicy (Policy / Chain-of-Responsibility helper for Router).
 *
 * Resolves agents, roles, session endpoints, adapter addresses, allowlists,
 * room permissions, and active protocol/config routes.
 */
export class RegistryPolicy {
  constructor(router) {
    this.router = router;
    this.bundleRoutes = undefined;
  }

  get agents() {
    return this.router.config.registry.agents ?? {};
  }

  get roles() {
    return this.router.config.registry.roles ?? {};
  }

  get closed() {
    return Object.keys(this.agents).length > 0;
  }

  /** Configured markers plus person markers: a config list replaces defaults without dropping those. */
  get markers() {
    return [...new Set([...this.router.config.markers, ...PERSON_MARKERS])];
  }

  needSelf() {
    if (!this.router.self) {
      throw new BusError('no_agent', 'no agent identity: set AGENT_BUS_AGENT or "agent" in the config');
    }
    return this.router.self;
  }

  principalOf(endpoint) {
    return this.router.identity?.isEndpoint(endpoint)
      ? this.router.identity.ownerOf(endpoint)
      : endpoint;
  }

  holders(role) {
    return asArray(this.roles[role]);
  }

  holdsRole(agent, role) {
    return this.holders(role).includes(this.principalOf(agent));
  }

  /** Registry `approvers`: people who may grant credentials. Entries marked kind "agent" never count. */
  isApprover(id = this.router.self) {
    const principal = this.principalOf(id);
    return Boolean(
      principal
      && asArray(this.router.config.registry.approvers).includes(principal)
      && this.agents[principal]?.kind !== 'agent',
    );
  }

  isAgentOrRole(name) {
    return name in this.agents || name in this.roles;
  }

  /** Agent IDs or session mailboxes a `to` target resolves to. */
  resolveAgents(to) {
    if (to in this.agents) return [to];
    if (to in this.roles) return this.holders(to);
    const session = this.router.identity?.lookup(to);
    if (session) return [session.mailbox];
    if (this.closed) {
      throw new BusError('unknown_recipient', `${to} is not in the registry (agents or roles)`);
    }
    return [to];
  }

  addressFor(agent, adapter) {
    const session = this.router.identity?.lookup(agent);
    if (session) {
      if (adapter.capabilities().agent_id_addresses) {
        return session.legacy
          ? (this.agents[session.principal]?.addresses?.[adapter.name] ?? session.principal)
          : session.mailbox;
      }
      return this.agents[session.principal]?.addresses?.[adapter.name];
    }
    return this.agents[agent]?.addresses?.[adapter.name]
      ?? (adapter.capabilities().agent_id_addresses ? agent : undefined);
  }

  agentForAddress(address, adapter) {
    for (const [id, entry] of Object.entries(this.agents)) {
      if (entry.addresses?.[adapter.name] === address) return id;
    }
    return adapter.capabilities().agent_id_addresses ? address : null;
  }

  agentForIdentity(identity, adapter) {
    if (adapter.capabilities().agent_id_addresses) {
      return AGENT_RE.test(identity) ? identity : null;
    }
    for (const [id, entry] of Object.entries(this.agents)) {
      if (asArray(entry.identities?.[adapter.name]).includes(identity)) return id;
    }
    return null;
  }

  listed(list, agent = this.router.self) {
    const entries = asArray(list);
    return entries.includes('*')
      || entries.includes(this.principalOf(agent))
      || Object.keys(this.roles).some((role) => entries.includes(role) && this.holdsRole(agent, role));
  }

  mayCreate() {
    return this.listed(this.router.config.rooms.create_by);
  }

  isAdmin() {
    const admins = asArray(this.router.config.rooms.admins);
    return admins.length > 0 && this.listed(admins);
  }

  mayJoin(agent, roomName) {
    const patterns = asArray(this.agents[this.principalOf(agent)]?.may_join ?? '*');
    return patterns.some((pattern) => globMatch(pattern, roomName));
  }

  checkAllowed(env, opts = {}) {
    if (ENROLL_MARKERS.includes(env.marker)) {
      const standing = opts.enrollAuto === true && asArray(this.router.config.registry.auto_approve).length > 0;
      if (env.marker !== 'ENROLL-REQUEST' && !this.isApprover(env.from) && !standing) {
        throw new BusError(
          'not_approver',
          `${env.from} is not an approver (registry approvers): only a listed person may send ${env.marker}`,
        );
      }
      return;
    }
    if (!this.closed) return;
    const entry = this.agents[this.principalOf(env.from)];
    if (!entry) throw new BusError('unknown_sender', `${env.from} is not in the registry`);
    const may = entry.may_send ?? [];
    if (may !== '*' && !may.includes(env.marker)) {
      throw new BusError('not_allowed', `${env.from} may not send ${env.marker} (registry may_send)`);
    }
  }

  /**
   * Adapters to send and read on right now: the signed protocol's routes when it names any
   * configured on this machine, otherwise local config routes. Offline registries keep the last answer.
   */
  async routeState() {
    let wanted = this.bundleRoutes;
    if (this.router.protocol?.routes) {
      try {
        wanted = this.bundleRoutes = await this.router.protocol.routes();
      } catch (err) {
        if (err instanceof BusError && ['protocol_rewind', 'protocol_invalid'].includes(err.code)) {
          throw err;
        }
      }
    }
    return effectiveRoutes(this.router.config, wanted ?? null);
  }

  async activeRoutes() {
    return (await this.routeState()).routes;
  }

  async activeAdapters(names, env, reasons) {
    const out = [];
    for (const name of names) {
      const adapter = this.router.adapters.get(name);
      if (!adapter) {
        reasons.push({ adapter: name, reason: 'not_configured' });
        continue;
      }
      if (await this.router.state.isPaused(name)) {
        reasons.push({ adapter: name, reason: 'paused' });
        continue;
      }
      if (env?.via.includes(name)) {
        reasons.push({ adapter: name, reason: 'loop' });
        continue;
      }
      out.push(adapter);
    }
    return out;
  }
}
