import { BusError } from './errors.mjs';
import { slug } from './identity-host.mjs';

/**
 * IdentityCollisionPolicy (GoF Strategy).
 *
 * Encapsulates the 4 session collision and mailbox-sharing modes (`separate`,
 * `shared`, `ask`, `name`) as concrete strategy objects with uniform behavior for:
 *   - ACK claim pooling requirements (`requiresAckClaims`)
 *   - Named mailbox joining (`allowsNamedJoin`)
 *   - Explicit lease takeover (`allowsTakeover`)
 *   - Candidate session resolution (`resolveCandidate`)
 *   - Cross-session mailbox authorization (`validMailbox`)
 *   - Recipient lookup matching (`lookupMatches`)
 */

function normalizeList(entries) {
  if (!entries) return [];
  if (Array.isArray(entries)) return entries.filter(Boolean);
  if (entries instanceof Map) return [...entries.values()].filter(Boolean);
  if (typeof entries === 'object') return Object.values(entries).filter(Boolean);
  return [];
}

function unwrapData(entry) {
  if (!entry || typeof entry !== 'object') return null;
  return entry.data && typeof entry.data === 'object' ? entry.data : entry;
}

function entryId(entry) {
  return unwrapData(entry)?.id ?? entry?.id ?? null;
}

function entryAddress(entry) {
  const d = unwrapData(entry);
  return d?.address ?? entry?.address ?? null;
}

function entryMailbox(entry) {
  const d = unwrapData(entry);
  return d?.mailbox ?? entry?.mailbox ?? entryAddress(entry);
}

function entryAlias(entry) {
  const d = unwrapData(entry);
  return d?.alias ?? entry?.alias ?? null;
}

function entryPolicy(entry) {
  const d = unwrapData(entry);
  return d?.policy ?? entry?.policy ?? null;
}

function entryNeedsName(entry) {
  const d = unwrapData(entry);
  return Boolean(d?.needs_name ?? entry?.needs_name);
}

function entryLegacy(entry) {
  const d = unwrapData(entry);
  return Boolean(d?.legacy ?? entry?.legacy);
}

function entryPrincipal(entry) {
  if (entry && Object.hasOwn(entry, 'principal')) return entry.principal ?? null;
  const d = unwrapData(entry);
  if (d && Object.hasOwn(d, 'principal')) return d.principal ?? null;
  return entry?.cert?.principal ?? null;
}

function entryLeaseUntil(entry) {
  const d = unwrapData(entry);
  if (d?.lease && typeof d.lease === 'object' && d.lease.until !== undefined) {
    return Number(d.lease.until);
  }
  if (typeof entry?.lease_until === 'string') {
    const parsed = Date.parse(entry.lease_until);
    return Number.isFinite(parsed) ? parsed : 0;
  }
  if (typeof entry?.lease_until === 'number') {
    return entry.lease_until;
  }
  if (typeof entry?.lease_active === 'boolean') {
    return entry.lease_active ? Infinity : 0;
  }
  return undefined;
}

function checkSameGroup(peer, { sameGroup, group, principal, device }) {
  if (typeof sameGroup === 'function') return Boolean(sameGroup(peer));
  if (typeof peer?.sameGroup === 'boolean') return peer.sameGroup;
  if (group !== undefined && peer?.group !== undefined) return peer.group === group;
  const peerPrincipal = entryPrincipal(peer);
  if (principal && peerPrincipal) return peerPrincipal === principal;
  const peerDevice = peer?.device ?? peer?.cert?.device;
  if (device && peerDevice) return peerDevice === device;
  return false;
}

function checkValidPeerMailbox(peer, isValidPeerMailbox) {
  if (typeof isValidPeerMailbox === 'function') return Boolean(isValidPeerMailbox(peer));
  if (typeof peer?.validMailbox === 'boolean') return peer.validMailbox;
  const address = entryAddress(peer);
  const mailbox = entryMailbox(peer);
  if (!mailbox) return false;
  if (address && mailbox === address) return true;
  const policy = entryPolicy(peer);
  return policy === 'shared' || policy === 'name';
}

function selectInUse(found, time) {
  if (found.length < 2) return found;
  const hasLeaseInfo = found.some((entry) => entryLeaseUntil(entry) !== undefined);
  if (!hasLeaseInfo) return found;
  const until = (entry) => {
    const v = entryLeaseUntil(entry);
    return Number.isFinite(v) || v === Infinity ? v : 0;
  };
  const live = found.filter((entry) => until(entry) > time);
  if (live.length) return live;
  const last = [...found].sort(
    (a, b) => until(b) - until(a) || String(entryAddress(a) ?? '').localeCompare(String(entryAddress(b) ?? '')),
  )[0];
  const lastMailbox = entryMailbox(last);
  return found.filter((entry) => entryMailbox(entry) === lastMailbox);
}

function baseLookup(query, entries, { allowPrincipal = true, time = Date.now(), isPrincipal, isRole, preferNamed = false } = {}) {
  if (typeof query !== 'string' || !query) return [];
  const all = normalizeList(entries);
  if (!all.length) return [];

  const exact = all.find((entry) => entryAddress(entry) === query);
  if (exact) return [exact];

  if (typeof isRole === 'function' && isRole(query)) return [];

  const matchedPrincipal =
    (typeof isPrincipal === 'function' && Boolean(isPrincipal(query)))
    || all.some((entry) => entryPrincipal(entry) === query);

  if (matchedPrincipal && allowPrincipal) {
    const legacy = all.find((entry) => entryLegacy(entry) && entryPrincipal(entry) === query);
    if (legacy) return [legacy];
  }

  const found = all.filter((entry) => {
    if (entryNeedsName(entry)) return false;
    if (matchedPrincipal) {
      return allowPrincipal && (
        entryPrincipal(entry) === query
        || (entryPolicy(entry) === 'name' && entryMailbox(entry) === query)
      );
    }
    return entryAlias(entry) === query;
  });

  if (preferNamed && matchedPrincipal) {
    const named = found.filter((entry) => entryPolicy(entry) === 'name');
    if (named.length) return named;
  }

  return selectInUse(found, time);
}

function normalizeAlias(alias, explicitName, prior, fallback) {
  if (typeof alias === 'string' && alias) return alias;
  if (typeof explicitName === 'string' && explicitName) return slug(explicitName) || explicitName;
  if (typeof prior?.alias === 'string' && prior.alias) return prior.alias;
  return fallback;
}

/**
 * Abstract base contract for identity collision strategies.
 */
export class IdentityCollisionPolicy {
  get name() {
    throw new BusError('bad_config', `${this.constructor.name} must define its policy name.`);
  }

  /** Whether multiple sessions share a mailbox and require lease-backed ACK claims. */
  requiresAckClaims() {
    return false;
  }

  /** Whether sessions under this policy may join another session's shared mailbox by alias or address. */
  allowsNamedJoin() {
    return false;
  }

  /** Whether a standby binding may explicitly take over an active session lease. */
  allowsTakeover() {
    return true;
  }

  /**
   * Compute candidate session state (`{ policy, address, alias, mailbox, needs_name, legacy }`)
   * from the caller's principal, session ID, existing record, active peers, and explicit flags.
   */
  resolveCandidate(_input) {
    throw new BusError('bad_config', `${this.constructor.name} must implement resolveCandidate().`);
  }

  /**
   * Verify whether a session with `principal` may legitimately use `mailbox`.
   */
  validMailbox(_principal, _mailbox, _ctx = {}) {
    throw new BusError('bad_config', `${this.constructor.name} must implement validMailbox().`);
  }

  /**
   * Resolve candidate recipient entries matching `query` under this policy's disambiguation rules.
   */
  lookupMatches(query, entries, opts = {}) {
    return baseLookup(query, entries, opts);
  }
}

/**
 * `separate`: each session gets its own independent address and mailbox.
 * A single standalone CLI session for an enrolled principal may retain `legacy: true`.
 */
export class SeparateCollisionPolicy extends IdentityCollisionPolicy {
  get name() {
    return 'separate';
  }

  requiresAckClaims() {
    return false;
  }

  allowsNamedJoin() {
    return false;
  }

  allowsTakeover() {
    return true;
  }

  resolveCandidate({
    principal = null,
    sessionId,
    existing = null,
    active = [],
    explicitName,
    explicitJoin,
    alias,
    address,
    standalone = false,
  } = {}) {
    if (explicitJoin) {
      throw new BusError('shared_forbidden', 'Collision policy "separate" does not allow joining a shared mailbox.');
    }
    const prior = unwrapData(existing);
    const peers = normalizeList(active);
    const resolvedAddress = address ?? prior?.address ?? sessionId;
    const resolvedAlias = normalizeAlias(alias, explicitName, prior, resolvedAddress);
    const legacy = Boolean(
      prior?.legacy
      ?? (standalone && Boolean(principal) && !peers.some((p) => entryLegacy(p) && entryPrincipal(p) === principal)),
    );
    return {
      policy: 'separate',
      address: resolvedAddress,
      alias: resolvedAlias,
      mailbox: resolvedAddress,
      needs_name: false,
      legacy,
    };
  }

  validMailbox(_principal, mailbox, { address } = {}) {
    if (typeof mailbox !== 'string' || !mailbox) return false;
    return address !== undefined && mailbox === address;
  }
}

/**
 * `shared`: sessions within the same authorized principal/device group pool under
 * a shared mailbox (either on matching alias at startup or via explicit `--join`).
 */
export class SharedCollisionPolicy extends IdentityCollisionPolicy {
  get name() {
    return 'shared';
  }

  requiresAckClaims() {
    return true;
  }

  allowsNamedJoin() {
    return true;
  }

  allowsTakeover() {
    return true;
  }

  resolveCandidate({
    principal = null,
    sessionId,
    existing = null,
    active = [],
    explicitName,
    explicitJoin,
    alias,
    address,
    sameGroup,
    group,
    device,
    isValidPeerMailbox,
  } = {}) {
    const prior = unwrapData(existing);
    const peers = normalizeList(active);
    const resolvedAddress = address ?? prior?.address ?? sessionId;
    const exactJoin = explicitJoin ? peers.find((p) => entryAddress(p) === explicitJoin) : null;
    const joinAlias = explicitJoin ? (exactJoin ? entryAlias(exactJoin) : (slug(explicitJoin) || explicitJoin)) : null;
    const resolvedAlias = exactJoin
      ? (entryAlias(exactJoin) ?? resolvedAddress)
      : (alias ?? joinAlias ?? normalizeAlias(undefined, explicitName, prior, resolvedAddress));

    let mailbox = prior?.policy === 'name' ? resolvedAddress : (prior?.mailbox ?? resolvedAddress);
    let needs_name = false;

    if (!prior || explicitJoin) {
      const others = peers.filter(
        (p) => entryId(p) !== sessionId && entryAlias(p) === resolvedAlias && !entryNeedsName(p),
      );
      const candidates = exactJoin ? [exactJoin] : others;
      const matches = candidates.filter(
        (p) =>
          !entryNeedsName(p)
          && entryPolicy(p) === 'shared'
          && checkValidPeerMailbox(p, isValidPeerMailbox)
          && checkSameGroup(p, { sameGroup, group, principal, device }),
      );
      if (candidates.length && matches.length !== candidates.length) {
        if (explicitJoin) {
          throw new BusError('shared_forbidden', 'This mailbox requires its authorized principal or device.');
        }
        needs_name = true;
      } else if (matches.length) {
        mailbox = entryMailbox(matches[0]);
      } else if (explicitJoin) {
        throw new BusError('unknown_recipient', 'No authorized shared mailbox has this alias.');
      }
    } else if (!explicitName && prior.needs_name) {
      needs_name = true;
    }

    return {
      policy: 'shared',
      address: resolvedAddress,
      alias: resolvedAlias,
      mailbox,
      needs_name,
      legacy: false,
    };
  }

  validMailbox(_principal, mailbox, { sameGroup = false, address, anchorPolicy } = {}) {
    if (typeof mailbox !== 'string' || !mailbox) return false;
    if (address !== undefined && mailbox === address) return true;
    if (!sameGroup) return false;
    if (anchorPolicy !== undefined && anchorPolicy !== 'shared') return false;
    return true;
  }
}

/**
 * `ask`: keeps sessions separate, but marks a colliding alias with `needs_name: true`
 * until the operator supplies a distinct name via `identity rename`.
 */
export class AskCollisionPolicy extends IdentityCollisionPolicy {
  get name() {
    return 'ask';
  }

  requiresAckClaims() {
    return false;
  }

  allowsNamedJoin() {
    return false;
  }

  allowsTakeover() {
    return true;
  }

  resolveCandidate({
    sessionId,
    existing = null,
    active = [],
    explicitName,
    explicitJoin,
    alias,
    address,
  } = {}) {
    if (explicitJoin) {
      throw new BusError('shared_forbidden', 'Collision policy "ask" does not allow joining a shared mailbox.');
    }
    const prior = unwrapData(existing);
    const peers = normalizeList(active);
    const resolvedAddress = address ?? prior?.address ?? sessionId;
    const resolvedAlias = normalizeAlias(alias, explicitName, prior, resolvedAddress);
    const others = peers.filter(
      (p) => entryId(p) !== sessionId && entryAlias(p) === resolvedAlias && !entryNeedsName(p),
    );
    const checkCollision = !prior || Boolean(explicitName) || resolvedAlias !== prior.alias || Boolean(prior.needs_name);
    return {
      policy: 'ask',
      address: resolvedAddress,
      alias: resolvedAlias,
      mailbox: resolvedAddress,
      needs_name: checkCollision ? others.length > 0 : false,
      legacy: false,
    };
  }

  validMailbox(_principal, mailbox, { address } = {}) {
    if (typeof mailbox !== 'string' || !mailbox) return false;
    return address !== undefined && mailbox === address;
  }
}

/**
 * `name`: pools every authorized session of an enrolled principal under one mailbox
 * named after that principal. Without a principal, gracefully falls back to `separate`.
 */
export class NameCollisionPolicy extends IdentityCollisionPolicy {
  get name() {
    return 'name';
  }

  requiresAckClaims() {
    return true;
  }

  allowsNamedJoin() {
    return false;
  }

  allowsTakeover() {
    return true;
  }

  resolveCandidate({
    principal = null,
    sessionId,
    existing = null,
    active = [],
    explicitName,
    explicitJoin,
    alias,
    address,
  } = {}) {
    if (explicitJoin) {
      throw new BusError('shared_forbidden', 'Collision policy "name" does not allow joining a shared alias mailbox.');
    }
    const prior = unwrapData(existing);
    const peers = normalizeList(active);
    const resolvedAddress = address ?? prior?.address ?? sessionId;
    const resolvedAlias = normalizeAlias(alias, explicitName, prior, resolvedAddress);

    if (principal == null) {
      return {
        policy: 'separate',
        address: resolvedAddress,
        alias: resolvedAlias,
        mailbox: resolvedAddress,
        needs_name: false,
        legacy: false,
      };
    }

    if (peers.some((p) => entryAddress(p) === principal)) {
      throw new BusError('address_collision', 'A session address equals this agent name. Choose another agent name.');
    }

    return {
      policy: 'name',
      address: resolvedAddress,
      alias: resolvedAlias,
      mailbox: principal,
      needs_name: false,
      legacy: false,
    };
  }

  validMailbox(principal, mailbox, { sameGroup, address, addressCollides = false } = {}) {
    if (typeof mailbox !== 'string' || !mailbox) return false;
    if (address !== undefined && mailbox === address) return true;
    if (!principal || mailbox !== principal) return false;
    if (sameGroup === false) return false;
    return !addressCollides;
  }

  lookupMatches(query, entries, opts = {}) {
    return baseLookup(query, entries, { ...opts, preferNamed: true });
  }
}

export const COLLISION_POLICIES = Object.freeze({
  separate: Object.freeze(new SeparateCollisionPolicy()),
  shared: Object.freeze(new SharedCollisionPolicy()),
  ask: Object.freeze(new AskCollisionPolicy()),
  name: Object.freeze(new NameCollisionPolicy()),
});

export const COLLISION_POLICY_NAMES = Object.freeze(Object.keys(COLLISION_POLICIES));

/**
 * Look up a collision policy strategy by name (defaults to `'separate'`).
 * Rejects unknown names and prototype property names with `BusError('bad_config', ...)`.
 */
export function getCollisionPolicy(name = 'separate') {
  const key = name ?? 'separate';
  if (typeof key !== 'string' || !Object.hasOwn(COLLISION_POLICIES, key)) {
    throw new BusError('bad_config', 'identity.collision_policy must be separate, shared, ask or name.');
  }
  return COLLISION_POLICIES[key];
}
