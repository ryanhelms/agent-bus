import fs from 'node:fs';
import path from 'node:path';
import { createPrivateKey, createPublicKey, generateKeyPairSync, randomUUID, sign, verify } from 'node:crypto';
import { AGENT_RE, ID_RE, FIELDS } from './envelope.mjs';
import { BusError } from './errors.mjs';
import { withFileLock } from './file-lock.mjs';
import { createExclusive, readJson, writeJsonAtomic } from './util.mjs';
import { identityDirectory, openIdentityDirectory } from './identity-directory.mjs';
import { hash, launchIdentity, normalizedHost, slug } from './identity-host.mjs';
import { COLLISION_POLICIES, getCollisionPolicy } from './identity-policy.mjs';
import { scanFields } from './secrets.mjs';
import { UNSAFE_KEYS, isPlainObject } from './util.mjs';

export const META_MAX_KEYS = 8;
export const META_KEY_RE = /^[a-z0-9][a-z0-9_.-]{0,31}$/;
export const META_VAL_RE = /^[A-Za-z0-9._:,/@+-]{1,64}$/;

const LEASE = 60_000;
const ACK_LEASE = 120_000;
const DAY = 86_400_000;
const SESSION_PREFIX = 'sessions.';

const CERT_TAG = 'agent-bus-cert-v1';
const DIR_ROW_TAG = 'agent-bus-dir-row-v1';
const ENVELOPE_TAG = 'agent-bus-envelope-v1';
const SESSION_OP_TAG = 'agent-bus-session-op-v1';
const ACK_CLAIM_TAG = 'agent-bus-ack-claim-v1';
const PROTOCOL_RECEIPT_TAG = 'agent-bus-protocol-receipt-v1';

// 'shared' pools sessions that have the same alias. 'name' pools every session of one enrolled agent under the agent's name.
const pooled = (policy) => getCollisionPolicy(policy).requiresAckClaims();
const fail = (code, message) => { throw new BusError(code, message); };
const sessionKey = (id) => SESSION_PREFIX + id;

function emitIdentityEvent(events, type, actor, data) {
  if (!events) return;
  const cleanActor = typeof actor === 'string' && actor.trim() ? actor : null;
  events.emit({ type, source: 'identity', actor: cleanActor, data });
}

const bytes = (obj) =>
  Buffer.from(
    JSON.stringify(obj, (_, v) =>
      v && typeof v === 'object' && !Array.isArray(v)
        ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, v[k]]))
        : v,
    ),
  );

function newKeys() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  return {
    pub: publicKey.export({ type: 'spki', format: 'der' }).toString('base64'),
    priv: privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64'),
  };
}

const signature = (priv, v) =>
  sign(null, bytes(v), createPrivateKey({ key: Buffer.from(priv, 'base64'), format: 'der', type: 'pkcs8' })).toString('base64');

const validSignature = (pub, v, sig) =>
  verify(null, bytes(v), createPublicKey({ key: Buffer.from(pub, 'base64'), format: 'der', type: 'spki' }), Buffer.from(sig, 'base64'));

const sid = (cert) => hash(cert.session);

function content(e) {
  return [...FIELDS.filter((k) => k !== 'via').map((k) => e[k]), e.v ?? null, e.protocol ?? null, e.protocol_fields ?? null];
}

/**
 * Validate and normalize advisory, non-authoritative session metadata.
 * Metadata is strictly display/discovery data (like `alias`) and confers zero
 * permissions, allowlist access, or principal authority.
 */
export function normalizeMetadata(input, { scan = false } = {}) {
  if (input === undefined) return undefined;
  if (!isPlainObject(input)) {
    fail('bad_metadata', 'Session metadata must be an object of key=value strings.');
  }
  const entries = Object.entries(input);
  if (entries.length > META_MAX_KEYS) {
    fail('bad_metadata', `Session metadata may contain at most ${META_MAX_KEYS} keys.`);
  }
  const out = {};
  for (const [k, v] of entries.sort(([a], [b]) => a.localeCompare(b))) {
    if (typeof k !== 'string' || !META_KEY_RE.test(k) || UNSAFE_KEYS.includes(k)) {
      fail('bad_metadata', `Invalid metadata key "${String(k).slice(0, 32)}".`);
    }
    if (typeof v !== 'string' || !META_VAL_RE.test(v)) {
      fail('bad_metadata', `Metadata "${k}" value must be 1-64 non-whitespace characters matching ${META_VAL_RE}.`);
    }
    if (scan) {
      const hits = scanFields({ [k]: v, pair: `${k}=${v}` });
      if (hits.length) {
        fail(
          'secret_detected',
          `refused: session metadata looks like it contains a secret (${[...new Set(hits.map((h) => h.rule))].join(', ')}). Nothing was saved.`,
        );
      }
    }
    out[k] = v;
  }
  return out;
}

export function parseMetadataList(items) {
  if (items === undefined) return undefined;
  const list = Array.isArray(items) ? items : [items];
  const raw = {};
  for (const item of list) {
    if (typeof item !== 'string') fail('bad_metadata', 'Metadata entries must be key=value strings.');
    const eq = item.indexOf('=');
    if (eq <= 0) fail('bad_metadata', `Invalid metadata entry "${item.slice(0, 32)}"; expected key=value.`);
    const key = item.slice(0, eq);
    const val = item.slice(eq + 1);
    if (UNSAFE_KEYS.includes(key) || !META_KEY_RE.test(key)) {
      fail('bad_metadata', `Invalid metadata key "${key.slice(0, 32)}".`);
    }
    raw[key] = val;
  }
  return normalizeMetadata(raw, { scan: true });
}

function storedMetadata(raw) {
  if (!isPlainObject(raw)) return {};
  try {
    return normalizeMetadata(raw, { scan: false }) ?? {};
  } catch {
    return {};
  }
}

function validStoredMetadata(meta) {
  if (meta === undefined) return true;
  try {
    normalizeMetadata(meta, { scan: false });
    return true;
  } catch {
    return false;
  }
}

function verified(row) {
  try {
    if (!row || typeof row !== 'object' || Array.isArray(row)) return false;
    const { cert, endorsement, data, sig } = row;
    const suffix = data?.address?.split('-').at(-1);
    return (
      /^[a-f0-9]{10,60}$/.test(suffix) &&
      data.id.startsWith(suffix) &&
      AGENT_RE.test(data.address) &&
      AGENT_RE.test(data.mailbox) &&
      AGENT_RE.test(data.alias) &&
      validStoredMetadata(data.metadata) &&
      /^[a-f0-9]{64}$/.test(data.id) &&
      data.id === sid(cert) &&
      validSignature(cert.device, [CERT_TAG, cert], endorsement) &&
      validSignature(cert.session, [DIR_ROW_TAG, { cert, endorsement, data }], sig)
    );
  } catch {
    return false;
  }
}

function signed(bind, data) {
  const row = { cert: bind.cert, endorsement: bind.endorsement, data };
  return { ...row, sig: signature(bind.priv, [DIR_ROW_TAG, row]) };
}

/** Load all verified per-session rows, ignoring/quarantining individual corrupt entries. */
async function loadSessions(dir) {
  const raw = await dir.list(SESSION_PREFIX);
  const out = {};
  for (const [key, row] of Object.entries(raw)) {
    const id = key.slice(SESSION_PREFIX.length);
    if (/^[a-f0-9]{64}$/.test(id) && row?.data?.id === id && verified(row)) {
      out[id] = row;
    }
  }
  return out;
}

function localBinding(start, principal) {
  const deviceFile = path.join(start.stateDir, 'key.json');
  const file = path.join(start.stateDir, 'sessions', hash(start.slot + '\0' + (principal ?? '')) + '.json');
  return withFileLock(path.join(start.stateDir, 'binding-lock'), () => {
    let device = readJson(deviceFile, null);
    if (!device) {
      device = newKeys();
      writeJsonAtomic(deviceFile, device);
    }
    const publicFile = path.join(start.stateDir, 'public.json');
    if (!fs.existsSync(publicFile)) writeJsonAtomic(publicFile, { device: hash(device.pub) });
    let bind = readJson(file, null);
    if (!bind) {
      const key = newKeys();
      const cert = { device: device.pub, session: key.pub, principal: principal ?? null };
      bind = { v: 2, cert, priv: key.priv, endorsement: signature(device.priv, [CERT_TAG, cert]) };
      writeJsonAtomic(file, bind);
    }
    if (bind.cert.principal !== (principal ?? null) || !validSignature(bind.cert.device, [CERT_TAG, bind.cert], bind.endorsement)) {
      fail('identity_binding', 'Invalid session binding.');
    }
    return { device: hash(device.pub), bind, file };
  });
}

function updateBinding(local, update) {
  withFileLock(path.join(path.dirname(path.dirname(local.file)), 'binding-lock'), () => {
    const old = readJson(local.file, null);
    if (!old || old.cert.session !== local.bind.cert.session) {
      fail('identity_binding', 'Session binding changed; retry.');
    }
    writeJsonAtomic(local.file, { ...old, ...update });
  });
}

function principalOf(config, local, row) {
  if (!row) return null;
  const p = row.cert.principal;
  if (!p) return null;
  const device = hash(row.cert.device);
  const configuredDevices = config.registry?.agents?.[p]?.identity_devices;
  if (Array.isArray(configuredDevices)) {
    return configuredDevices.includes(device) ? p : null;
  }
  if (local.device && local.device === device) return p;
  return null;
}

function uniqueAddress(alias, id, rows, config) {
  const taken = new Set([
    ...Object.keys(config.registry?.agents ?? {}),
    ...Object.keys(config.registry?.roles ?? {}),
    ...Object.values(rows).flatMap((x) => [x.data.address, x.cert.principal]),
  ]);
  for (let n = 10; n <= 60; n += 2) {
    const address = alias.slice(0, 63 - n).replace(/-$/, '') + '-' + id.slice(0, n);
    if (!taken.has(address)) return address;
  }
  fail('address_collision', 'Could not allocate a unique session address.');
}

function group(config, local, row) {
  const p = principalOf(config, local, row);
  return p ? 'principal:' + p : 'device:' + hash(row.cert.device);
}

function eligible(config, local, row) {
  const p = principalOf(config, local, row);
  return !Object.keys(config.registry?.agents ?? {}).length || (p && Object.hasOwn(config.registry.agents, p));
}

function callerEnrolled(config, localDevice, principal) {
  if (!principal || !Object.hasOwn(config.registry?.agents ?? {}, principal)) return false;
  const configuredDevices = config.registry.agents[principal]?.identity_devices;
  return !Array.isArray(configuredDevices) || Boolean(localDevice && configuredDevices.includes(localDevice));
}

function sessionEligible(config, local, rows, row) {
  return (
    !row.data.needs_name &&
    validMailbox(config, local, rows, row) &&
    eligible(config, local, row) &&
    (!row.cert.principal || Boolean(principalOf(config, local, row)))
  );
}

function validMailbox(config, local, rows, row) {
  if (row.data.address === row.data.mailbox) return true;
  const strategy = Object.hasOwn(COLLISION_POLICIES, row.data.policy) ? COLLISION_POLICIES[row.data.policy] : null;
  if (!strategy) return false;
  const principal = principalOf(config, local, row);
  if (row.data.policy === 'name') {
    const addressCollides = Object.values(rows).some((r) => r.data.address === row.data.mailbox);
    return strategy.validMailbox(principal, row.data.mailbox, {
      address: row.data.address,
      addressCollides,
    });
  }
  const box = Object.values(rows).find((r) => r.data.address === row.data.mailbox);
  if (!box) return false;
  return strategy.validMailbox(principal, row.data.mailbox, {
    address: row.data.address,
    sameGroup: group(config, local, row) === group(config, local, box),
    anchorPolicy: box.data.policy,
  });
}

// Of several sessions, the ones in use now. With none in use, the one used last. A session that ended
// long ago must not make a name ambiguous.
function inUse(found, time) {
  if (found.length < 2) return found;
  const until = (r) => Number(r.data.lease?.until) || 0;
  const live = found.filter((r) => until(r) > time);
  if (live.length) return live;
  const last = [...found].sort((a, b) => until(b) - until(a) || a.data.address.localeCompare(b.data.address))[0];
  return found.filter((r) => r.data.mailbox === last.data.mailbox);
}

function lookup(config, local, rows, name, { allowPrincipal = true, time = Date.now() } = {}) {
  const all = Object.values(rows).filter((r) => eligible(config, local, r) && validMailbox(config, local, rows, r));
  const exact = all.find((r) => r.data.address === name);
  if (exact) return [exact];
  // Enrolled names and roles outrank display aliases. A title confers no grants.
  if (Object.hasOwn(config.registry?.roles ?? {}, name)) return [];
  const principal = Object.hasOwn(config.registry?.agents ?? {}, name) || all.some((r) => principalOf(config, local, r) === name);
  const staticPrincipal = principal && allowPrincipal && all.find((r) => r.data.legacy && principalOf(config, local, r) === name);
  if (staticPrincipal) return [staticPrincipal];
  const found = all.filter((r) => !r.data.needs_name && (principal ? allowPrincipal && principalOf(config, local, r) === name : r.data.alias === name));
  // An agent that keeps a name mailbox is reached there, whatever other sessions it still has.
  const named = principal ? found.filter((r) => r.data.policy === 'name') : [];
  return named.length ? named : inUse(found, time);
}

function validOperation({ config, local, rows, time, actor, endpoint, action, data, proof }) {
  const r = rows[proof?.id];
  if (!r || r.data.needs_name || !validMailbox(config, local, rows, r)) return false;
  const principal = principalOf(config, local, r);
  const endpointMatches = r.data.mailbox === endpoint || (r.data.legacy && principal === endpoint);
  if (
    !endpointMatches ||
    !proof?.lease ||
    r.data.lease?.owner !== proof.lease ||
    r.data.lease.until <= time ||
    !Number.isSafeInteger(proof.at) ||
    proof.at < time - LEASE ||
    proof.at > time + 5000
  ) {
    return false;
  }
  if ((r.cert.principal && !principal) || actor !== (principal ?? endpoint)) return false;
  try {
    return validSignature(r.cert.session, [SESSION_OP_TAG, actor, endpoint, action, data, proof.id, proof.lease, proof.at], proof.sig);
  } catch {
    return false;
  }
}

/** Persistent verifier for long-lived services like the NATS authority. */
export async function openIdentityVerifier({ config, env = process.env }) {
  const local = readJson(path.join(config.root, 'identity', 'device', 'public.json'), { device: null });
  const dir = await openIdentityDirectory(config, env);
  let rows = {};
  let loaded = false;

  async function refreshRow(id) {
    const fresh = await dir.read(sessionKey(id));
    if (fresh && fresh.data?.id === id && verified(fresh)) {
      rows[id] = fresh;
      return fresh;
    }
    delete rows[id];
    return null;
  }

  async function refreshAll() {
    rows = await loadSessions(dir);
    loaded = true;
    return rows;
  }

  return {
    async verifyOperation({ actor, endpoint, action, data, proof, time = Date.now() }) {
      if (!proof || typeof proof.id !== 'string' || !/^[a-f0-9]{64}$/.test(proof.id) || !AGENT_RE.test(actor) || !AGENT_RE.test(endpoint)) {
        return false;
      }
      let row = rows[proof.id];
      if (!row || row.data.lease?.owner !== proof.lease || row.data.lease.until <= time) {
        row = await refreshRow(proof.id);
      }
      if (!row) return false;
      // Ensure shared-mailbox anchor row or name-collision peers are loaded when needed.
      if (row.data.address !== row.data.mailbox && !loaded) {
        await refreshAll();
      } else if (row.data.policy === 'shared' && row.data.address !== row.data.mailbox) {
        const hasAnchor = Object.values(rows).some((r) => r.data.address === row.data.mailbox);
        if (!hasAnchor) await refreshAll();
      }
      return validOperation({ config, local, rows, time, actor, endpoint, action, data, proof });
    },

    principalForEndpoint(endpoint) {
      for (const row of Object.values(rows)) {
        if (row.data.mailbox === endpoint || row.data.address === endpoint) {
          const p = principalOf(config, local, row);
          if (p) return p;
        }
      }
      return null;
    },

    async close() {
      await dir.close();
    },
  };
}

// The broker independently checks the signed endpoint against its current
// authority and its own enrolled device pins. It never imports a signing key.
export async function verifyBusOperation({ config, env = process.env, actor, endpoint, action, data, proof }) {
  if (!proof || !AGENT_RE.test(actor) || !AGENT_RE.test(endpoint)) return false;
  const local = readJson(path.join(config.root, 'identity', 'device', 'public.json'), { device: null });
  const dir = identityDirectory(config, env);
  const rows = await loadSessions(dir);
  return validOperation({ config, local, rows, time: Date.now(), actor, endpoint, action, data, proof });
}

// Drop a registration whose lease ended longer ago than identity.session_ttl_days (30 by default, 0 keeps all).
// A session that comes back registers again with the same address. A row another kept session uses as its
// shared mailbox stays. Messages a dropped session signed can no longer be verified, so keep the time long.
function unexpired(rows, self, now, config) {
  const days = config.identity?.session_ttl_days ?? 30;
  if (!(days > 0)) return rows;
  const dead = (r) => Number(r.data.lease?.until) < now - days * DAY;
  const kept = Object.values(rows).filter((r) => r.data.id === self || !dead(r));
  const anchors = new Set(kept.map((r) => r.data.mailbox));
  return Object.fromEntries(Object.entries(rows).filter(([id, r]) => id === self || !dead(r) || anchors.has(r.data.address)));
}

function one(config, local, rows, name, time) {
  const matches = lookup(config, local, rows, name, { time });
  const targets = [...new Set(matches.map((r) => r.data.mailbox))];
  if (targets.length > 1) {
    fail(
      'ambiguous_address',
      'Several sessions in use match; use a full address: ' +
        targets.sort().join(', ') +
        '. To give an agent one mailbox under its name, set identity.collision_policy to name.',
    );
  }
  return matches[0] ?? null;
}

function checkPolicy(cfg) {
  return getCollisionPolicy(cfg.identity?.collision_policy ?? 'separate').name;
}

export function publicIdentity(identity) {
  const { agent, principal, address, mailbox, alias, source, host, repository, enrolled, collision_policy, needs_name, online, writable, device, binding_device, metadata } = identity;
  return { agent, principal, address, mailbox, alias, source, host, repository, enrolled, collision_policy, needs_name, online, writable, device, binding_device, metadata: metadata ?? {} };
}

async function querySessions({ config, dir, local, principal, clock = Date.now, repo, host, active = false, meta }) {
  const closed = Object.keys(config.registry?.agents ?? {}).length > 0;
  if (closed && !callerEnrolled(config, local.device, principal)) return [];
  const metaFilter = meta !== undefined ? normalizeMetadata(meta, { scan: false }) : null;
  const latest = await loadSessions(dir);
  const time = Number(clock());
  const days = config.identity?.session_ttl_days ?? 30;
  const repoFilter = repo !== undefined ? slug(repo) : null;
  const hostFilter = host !== undefined ? (normalizedHost(host) ?? String(host)) : null;
  return Object.values(latest)
    .filter((r) => {
      if (!sessionEligible(config, local, latest, r)) return false;
      const until = Number(r.data.lease?.until);
      if (days > 0 && !(until >= time - days * DAY)) return false;
      const rowRepo = r.data.repository ?? null;
      const rowHost = r.data.host ?? null;
      const leaseActive = Number.isFinite(until) && until > time;
      if (repoFilter !== null && rowRepo !== repoFilter) return false;
      if (hostFilter !== null && rowHost !== hostFilter) return false;
      if (active && !leaseActive) return false;
      if (metaFilter) {
        const rowMeta = storedMetadata(r.data.metadata);
        for (const [k, v] of Object.entries(metaFilter)) {
          if (rowMeta[k] !== v) return false;
        }
      }
      return true;
    })
    .map((r) => {
      const until = Number(r.data.lease?.until);
      return {
        address: r.data.address,
        alias: r.data.alias,
        host: r.data.host ?? null,
        repository: r.data.repository ?? null,
        mailbox: r.data.mailbox,
        principal: principalOf(config, local, r),
        lease_active: Number.isFinite(until) && until > time,
        lease_until: Number.isFinite(until) && until > 0 ? new Date(until).toISOString() : null,
        metadata: storedMetadata(r.data.metadata),
      };
    })
    .sort((a, b) => a.address.localeCompare(b.address));
}

export async function listIdentitySessions({ config, env = process.env, principal = config.agent, repo, host, active = false, meta, now = Date.now } = {}) {
  if (principal != null && !AGENT_RE.test(principal)) fail('bad_config', 'Invalid configured principal.');
  const metaFilter = meta !== undefined ? normalizeMetadata(meta, { scan: false }) : undefined;
  const local = readJson(path.join(config.root, 'identity', 'device', 'public.json'), { device: null });
  const closed = Object.keys(config.registry?.agents ?? {}).length > 0;
  if (closed && !callerEnrolled(config, local.device, principal)) return [];
  if (!config.identity?.directory && !fs.existsSync(path.join(config.root, 'identity', 'directory'))) return [];
  const dir = identityDirectory(config, env);
  return querySessions({ config, dir, local, principal, clock: now, repo, host, active, meta: metaFilter });
}

export async function ensureIdentity(opts) {
  const { config, env = process.env, principal = config.agent, rename, join, takeover = false, metadata, clearMeta = false, events = null } = opts;
  const policy = checkPolicy(config);
  if (principal != null && !AGENT_RE.test(principal)) fail('bad_config', 'Invalid configured principal.');
  if (clearMeta && metadata !== undefined) fail('bad_metadata', 'Cannot combine clearMeta with metadata.');
  const suppliedMeta = clearMeta ? {} : normalizeMetadata(metadata, { scan: true });
  const start = launchIdentity(opts);
  if (start.ambiguous) fail('session_ambiguous', 'This host has multiple active chats. Supply its session ID.');
  const local = localBinding(start, principal);
  const bind = local.bind;
  const id = sid(bind.cert);
  const dir = identityDirectory(config, env);
  const owner = hash(local.device + '\0' + start.connection);
  const clock = opts.now ?? Date.now;
  const now = Number(clock());
  let rows = {};
  let online = true;
  const wanted = rename ?? join;
  if (wanted !== undefined && (!slug(wanted) || String(wanted).length > 256)) {
    fail('invalid_name', 'Choose a nonempty name of at most 256 characters.');
  }

  function candidate(old, all) {
    const prior = old?.data ?? bind.last;
    // The name policy applies to every session of an enrolled agent, new or restored. Without an agent it means separate.
    const named = !join && policy === 'name' && principal != null;
    const kept = prior?.policy === 'name' ? undefined : prior?.policy;
    const mode = join ? 'shared' : named ? 'name' : (kept ?? (policy === 'name' ? 'separate' : policy));
    const strategy = getCollisionPolicy(mode);
    if (join && !strategy.allowsNamedJoin()) {
      fail('shared_forbidden', `Collision policy "${mode}" does not allow joining a shared mailbox.`);
    }
    const exactJoin = join && Object.values(all).find((r) => r.data.address === join);
    const alias = exactJoin ? exactJoin.data.alias : wanted ? slug(wanted) : prior && (prior.source === 'rename' || !start.hasTitle) ? prior.alias : start.alias;
    const source = wanted ? 'rename' : prior?.alias === alias ? prior.source : start.source;
    const address = prior?.address ?? uniqueAddress(alias, id, all, config);
    const resolvedMeta = suppliedMeta !== undefined ? suppliedMeta : storedMetadata(prior?.metadata);
    const activePeers = Object.values(all).map((r) => ({ ...r, principal: principalOf(config, local, r) }));
    const selfGroup = group(config, local, { cert: bind.cert });
    const resolved = strategy.resolveCandidate({
      principal,
      sessionId: id,
      existing: old,
      active: activePeers,
      explicitName: rename,
      explicitJoin: join,
      alias,
      address,
      standalone: start.standalone,
      sameGroup: (peer) => group(config, local, peer) === selfGroup,
      isValidPeerMailbox: (peer) => validMailbox(config, local, all, peer),
    });
    return {
      id,
      address: resolved.address,
      alias: resolved.alias,
      source,
      host: start.host,
      repository: start.repository,
      mailbox: resolved.mailbox,
      policy: resolved.policy,
      needs_name: resolved.needs_name,
      legacy: resolved.legacy,
      ...(Object.keys(resolvedMeta).length ? { metadata: resolvedMeta } : {}),
    };
  }

  let data;
  let transition = null;
  try {
    const listed = await loadSessions(dir);
    const active = unexpired(listed, id, now, config);
    const expiredIds = Object.keys(listed).filter((k) => !Object.hasOwn(active, k));
    const saved = await dir.change(sessionKey(id), (previous) => {
      const old = previous && verified(previous) && previous.data.id === id ? previous : null;
      if (old && old.cert.session !== bind.cert.session) {
        fail('identity_binding', 'The endpoint belongs to a different binding.');
      }
      const peers = old ? { ...active, [id]: old } : active;
      data = candidate(old, peers);
      const lease = old?.data.lease;
      if (takeover && !getCollisionPolicy(data.policy).allowsTakeover()) {
        fail('forbidden', `Collision policy "${data.policy}" does not allow taking over a session lease.`);
      }
      if (lease?.owner !== owner && lease?.until > now && !takeover) {
        if (wanted) fail('lease_held', 'Another live connection owns this session. Use identity takeover explicitly.');
        data = old.data;
        transition = null;
        return;
      }
      if (old && JSON.stringify({ ...old.data, lease: undefined }) === JSON.stringify(data) && lease?.owner === owner && lease.until > now + LEASE / 2) {
        data = old.data;
        transition = null;
        return;
      }
      transition = {
        registered: !old,
        previousAlias: old?.data.alias ?? null,
        previousMailbox: old?.data.mailbox ?? null,
        previousLeaseOwner: lease?.owner ?? null,
        previousLeaseActive: Boolean(lease && lease.until > now),
      };
      data.lease = { owner, until: now + LEASE };
      return signed(bind, data);
    });
    if (expiredIds.length) {
      await Promise.all(expiredIds.map((deadId) => dir.remove(sessionKey(deadId)).catch(() => {})));
    }
    rows = { ...active, [id]: saved };
    data = saved.data;
    if (
      bind.last?.address !== data.address ||
      bind.last?.alias !== data.alias ||
      bind.last?.mailbox !== data.mailbox ||
      bind.last?.policy !== data.policy ||
      bind.last?.needs_name !== data.needs_name ||
      (bind.last?.repository ?? null) !== (data.repository ?? null) ||
      JSON.stringify(storedMetadata(bind.last?.metadata)) !== JSON.stringify(storedMetadata(data.metadata))
    ) {
      updateBinding(local, { last: data });
    }
    if (transition && events) {
      const actor = principal ?? data.address;
      if (transition.registered) {
        emitIdentityEvent(events, 'identity.registered', actor, {
          address: data.address,
          alias: data.alias,
          mailbox: data.mailbox,
          policy: data.policy,
          principal: principal ?? null,
          host: start.host,
          repository: data.repository ?? null,
        });
      }
      if (takeover && transition.previousLeaseOwner && transition.previousLeaseOwner !== owner) {
        emitIdentityEvent(events, 'identity.takeover', actor, {
          address: data.address,
          mailbox: data.mailbox,
          previous_owner: transition.previousLeaseOwner,
          new_owner: owner,
          lease_was_active: transition.previousLeaseActive,
        });
      }
      if (rename !== undefined) {
        emitIdentityEvent(events, 'identity.renamed', actor, {
          address: data.address,
          old_alias: transition.previousAlias,
          alias: data.alias,
          mailbox: data.mailbox,
          policy: data.policy,
        });
      }
      if (join !== undefined) {
        emitIdentityEvent(events, 'identity.joined_mailbox', actor, {
          address: data.address,
          alias: data.alias,
          mailbox: data.mailbox,
          previous_mailbox: transition.previousMailbox,
          policy: data.policy,
        });
      }
      if (metadata !== undefined || clearMeta) {
        emitIdentityEvent(events, 'identity.metadata_updated', actor, {
          address: data.address,
          metadata: storedMetadata(data.metadata),
          cleared: Boolean(clearMeta),
        });
      }
    }
  } catch (err) {
    if (err.code !== 'directory_offline' || wanted || takeover) throw err;
    online = false;
    data = bind.last ?? candidate(null, {});
    if (!bind.last) updateBinding(local, { last: data });
  }

  // Directory write permission is insufficient to acknowledge another group's
  // messages. Bind each claim transition to its authorized session and inbox.
  async function ackRecord(message, update) {
    const key = 'ack-' + hash(data.mailbox + '\0' + message);

    function checked(row, lenient) {
      if (!row) return null;
      const { proof, ...value } = row;
      const signer = rows[proof?.id];
      if (!signer) {
        if (lenient) return null;
        fail('ack_signer_unknown', 'Shared claim has an unknown signer.');
      }
      if (
        signer.data.mailbox !== data.mailbox ||
        !validMailbox(config, local, rows, signer) ||
        group(config, local, signer) !== group(config, local, { cert: bind.cert }) ||
        !validSignature(signer.cert.session, [ACK_CLAIM_TAG, key, value], proof.sig)
      ) {
        fail('claim_invalid', 'Shared claim failed its mailbox signature check.');
      }
      return value;
    }

    const readOrChange = async (lenient) => {
      if (!update) return checked(await dir.read(key), lenient);
      const saved = await dir.change(key, (row) => {
        const next = update(checked(row, lenient));
        if (!next) return;
        return { ...next, proof: { id, sig: signature(bind.priv, [ACK_CLAIM_TAG, key, next]) } };
      });
      return checked(saved, lenient);
    };

    try {
      return await readOrChange(false);
    } catch (err) {
      if (err.code !== 'ack_signer_unknown') throw err;
      rows = await loadSessions(dir);
      // Still unknown after a fresh read: the signer's registration expired. Its claim proves nothing now,
      // so treat it as absent. The message may be shown once more; it is never hidden on an unproven claim.
      return await readOrChange(true);
    }
  }

  const identity = {
    agent: principal ?? data.address,
    principal: principal ?? null,
    device: local.device,
    binding_device: hash(bind.cert.device),
    address: data.address,
    mailbox: data.mailbox,
    alias: data.alias,
    source: data.source,
    host: start.host,
    repository: data.repository ?? null,
    metadata: storedMetadata(data.metadata),
    enrolled: callerEnrolled(config, local.device, principal),
    collision_policy: data.policy,
    needs_name: data.needs_name,
    online,
    writable: online && !data.needs_name && data.lease?.owner === owner,
    legacy: data.legacy,
    events,

    lookup(name) {
      const row = one(config, local, rows, name, Number(clock()));
      return row
        ? {
            address: row.data.address,
            mailbox: row.data.mailbox,
            alias: row.data.alias,
            principal: principalOf(config, local, row),
            legacy: row.data.legacy,
          }
        : null;
    },

    async visibleSessions() {
      const closed = Object.keys(config.registry?.agents ?? {}).length > 0;
      if (closed && !callerEnrolled(config, local.device, principal)) return [];
      const latest = await loadSessions(dir);
      const time = Number(clock());
      return Object.values(latest)
        .filter((r) => sessionEligible(config, local, latest, r))
        .map((r) => ({
          address: r.data.address,
          agent: principalOf(config, local, r) ?? r.data.address,
          lease_active: Number(r.data.lease?.until) > time,
        }))
        .sort((a, b) => a.address.localeCompare(b.address));
    },

    async listSessions(filters = {}) {
      return querySessions({ config, dir, local, principal, clock, ...filters });
    },

    isEndpoint(endpoint) {
      return Object.values(rows).some((r) => r.data.address === endpoint);
    },

    ownerOf(endpoint) {
      const row = Object.values(rows).find((r) => r.data.address === endpoint);
      return principalOf(config, local, row);
    },

    signEnvelope(e) {
      if (data.legacy && !config.identity?.directory && data.policy !== 'name') return e;
      return Object.freeze({ ...e, session_auth: Object.freeze({ id, sig: signature(bind.priv, [ENVELOPE_TAG, ...content(e)]) }) });
    },

    signBusOperation(actor, action, body) {
      const at = Number(clock());
      const lease = data.lease?.owner;
      const endpoint = this.legacy ? this.principal : this.mailbox;
      if (actor !== (this.principal ?? endpoint) || !this.writable || lease !== owner || data.lease.until <= at) {
        fail('lease_held', 'A current writable session binding is required.');
      }
      const sig = signature(bind.priv, [SESSION_OP_TAG, actor, endpoint, action, body, id, lease, at]);
      return { id, lease, at, sig };
    },

    verifyBusOperation(actor, endpoint, action, body, proof) {
      return validOperation({ config, local, rows, time: Number(clock()), actor, endpoint, action, data: body, proof });
    },

    signProtocolReceipt(receipt) {
      if (receipt?.session !== this.address || receipt.agent !== this.agent || !this.writable || data.lease?.until <= Number(clock())) {
        fail('identity_binding', 'Receipt does not match this writable session.');
      }
      return { id, sig: signature(bind.priv, [PROTOCOL_RECEIPT_TAG, receipt]) };
    },

    verifyProtocolReceipt(receipt, proof) {
      const row = rows[proof?.id];
      if (!row || row.data.address !== receipt?.session || !validMailbox(config, local, rows, row)) return false;
      const rowOwner = principalOf(config, local, row);
      if ((row.cert.principal && !rowOwner) || receipt.agent !== (rowOwner ?? row.data.address)) return false;
      try {
        return validSignature(row.cert.session, [PROTOCOL_RECEIPT_TAG, receipt], proof.sig);
      } catch {
        return false;
      }
    },

    verifyEnvelope(e) {
      const known = Object.values(rows).some(
        (r) => r.data.mailbox === e.from || r.data.address === e.from || (!r.data.legacy && principalOf(config, local, r) === e.from),
      );
      const registeredPrincipal =
        Boolean(config.identity?.directory || config.identity?.collision_policy === 'name') &&
        Object.hasOwn(config.registry?.agents ?? {}, e.from) &&
        config.registry.agents[e.from]?.kind !== 'person';
      if (!e.session_auth) return !known && !registeredPrincipal;
      const row = rows[e.session_auth.id];
      try {
        return Boolean(
          row &&
            eligible(config, local, row) &&
            validMailbox(config, local, rows, row) &&
            (row.data.mailbox === e.from || (row.data.legacy && principalOf(config, local, row) === e.from)) &&
            validSignature(row.cert.session, [ENVELOPE_TAG, ...content(e)], e.session_auth.sig),
        );
      } catch {
        return false;
      }
    },

    async refresh({ write = false } = {}) {
      const time = Number(clock());
      if (write) {
        const saved = await dir.change(sessionKey(id), (prev) => {
          const r = prev && verified(prev) && prev.data.id === id ? prev : null;
          if (!r || r.cert.session !== bind.cert.session) {
            fail('identity_binding', 'Session registration is missing.');
          }
          if (r.data.needs_name) fail('name_required', 'Choose a distinct mailbox name using identity rename.');
          if (r.data.lease?.owner !== owner) {
            fail('lease_held', 'Another connection owns this session. Run identity takeover explicitly.');
          }
          if (r.data.lease.until >= time + LEASE / 2) return;
          return signed(bind, { ...r.data, lease: { owner, until: time + LEASE } });
        });
        rows = { ...(await loadSessions(dir)), [id]: saved };
        data = saved.data;
      } else {
        rows = await loadSessions(dir);
        const r = rows[id];
        if (!r || r.cert.session !== bind.cert.session) {
          fail('identity_binding', 'Session registration is missing.');
        }
        data = r.data;
      }
      this.writable = data.lease?.owner === owner && !data.needs_name;
    },

    async withAckClaims(messages, work) {
      await this.refresh({ write: true });
      if (!pooled(data.policy)) return work(messages, new AbortController().signal);
      const held = [];
      const claimId = randomUUID();
      for (const msg of messages) {
        const message = msg.envelope.id;
        if (!ID_RE.test(message)) fail('bad_id', 'Invalid message ID.');
        const val = await ackRecord(message, (old) => {
          if (old?.done || old?.until > Number(clock())) return;
          return {
            v: 1,
            claim: claimId,
            until: Number(clock()) + ACK_LEASE,
            done: false,
            ack_id: old?.ack_id ?? randomUUID(),
            ack_ts: old?.ack_ts ?? new Date(Number(clock())).toISOString(),
            witness: old?.witness,
          };
        });
        if (val?.claim === claimId && !held.some((row) => row.message === message)) {
          held.push({ msg, message });
        }
      }
      if (!held.length) return work([], new AbortController().signal);
      const controller = new AbortController();
      let extending = Promise.resolve();
      let lost;
      const extend = () =>
        Promise.all(
          held.map(({ message }) =>
            ackRecord(message, (old) => {
              if (old?.claim !== claimId || old.done) fail('claim_lost', 'The delivery claim was transferred.');
              return { ...old, until: Number(clock()) + ACK_LEASE };
            }),
          ),
        );
      const heartbeat = setInterval(() => {
        extending = extending.then(extend).catch((e) => {
          lost = e;
          clearInterval(heartbeat);
          controller.abort(e);
          emitIdentityEvent(this.events, 'identity.ack_claim_lost', this.agent, {
            address: data.address,
            mailbox: data.mailbox,
            claim: claimId,
            message_ids: held.map((h) => h.message),
            reason: e?.message ?? 'claim lost',
          });
        });
      }, ACK_LEASE / 3);
      heartbeat.unref?.();
      try {
        const result = await work(
          held.map((x) => x.msg),
          controller.signal,
        );
        clearInterval(heartbeat);
        await extending;
        if (lost) throw lost;
        for (const { message } of held) {
          await ackRecord(message, (old) => {
            if (old?.claim !== claimId) {
              emitIdentityEvent(this.events, 'identity.ack_claim_lost', this.agent, {
                address: data.address,
                mailbox: data.mailbox,
                claim: claimId,
                message_ids: [message],
                reason: 'Another connection owns this delivery claim.',
              });
              fail('claim_lost', 'Another connection owns this delivery claim.');
            }
            return { ...old, done: true, until: 0 };
          });
        }
        return result;
      } finally {
        clearInterval(heartbeat);
        await extending;
      }
    },

    async ackEnvelopeFields(message) {
      if (!pooled(data.policy)) return {};
      const row = await ackRecord(message);
      if (!row?.ack_id || !row?.ack_ts) fail('claim_required', 'Claim this shared delivery before replying.');
      return { id: row.ack_id, ts: row.ack_ts, ...(row.witness ? { v: row.witness.v, protocol: row.witness.protocol } : {}) };
    },

    async bindAckProof(message, envelope) {
      if (!pooled(data.policy)) return envelope;
      const row = await ackRecord(message, (prior) => {
        if (!prior || prior.ack_id !== envelope.id) fail('claim_required', 'Shared delivery has no matching claim.');
        if (prior.witness) return;
        // Retry an identical signed ACK across devices even after a lost
        // transport receipt. Never put the message, subject or body in the directory.
        return { ...prior, witness: { v: envelope.v, protocol: envelope.protocol, auth: envelope.session_auth } };
      });
      const saved = Object.freeze({ ...envelope, session_auth: Object.freeze({ ...row.witness.auth }) });
      if (!this.verifyEnvelope(saved)) fail('claim_conflict', 'Shared acknowledgement changed since its first attempt.');
      return saved;
    },

    async handled(message) {
      return pooled(data.policy) && (await ackRecord(message))?.done === true;
    },

    exportBinding(file) {
      if (!path.isAbsolute(file)) fail('identity_binding', 'Supply an absolute private binding destination.');
      if (!createExclusive(file, JSON.stringify({ ...bind, last: data }) + '\n', 0o600)) {
        fail('identity_binding', 'The binding destination already exists.');
      }
    },
  };
  return identity;
}

export function importIdentityBinding(opts, file, replace = false) {
  if (!path.isAbsolute(file)) fail('identity_binding', 'Supply an absolute private binding file.');
  let raw;
  let fd;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
    const st = fs.fstatSync(fd);
    if (!st.isFile() || (st.mode & 0o077) || st.size > 16384 || (process.getuid && st.uid !== process.getuid())) {
      fail('identity_binding', 'Binding file must be private and owned by the current user.');
    }
    raw = fs.readFileSync(fd, 'utf8');
  } catch (err) {
    if (err instanceof BusError) throw err;
    fail('identity_binding', 'Binding file must be private and owned by the current user.');
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
  let bind;
  try {
    bind = JSON.parse(raw);
    const pub = createPublicKey(createPrivateKey({ key: Buffer.from(bind.priv, 'base64'), format: 'der', type: 'pkcs8' }))
      .export({ type: 'spki', format: 'der' })
      .toString('base64');
    if (
      pub !== bind.cert.session ||
      bind.cert.principal !== (opts.principal ?? opts.config.agent ?? null) ||
      !validSignature(bind.cert.device, [CERT_TAG, bind.cert], bind.endorsement)
    ) {
      throw Error();
    }
  } catch {
    fail('identity_binding', 'The binding proof or authorization principal did not match.');
  }
  const start = launchIdentity(opts);
  const key = hash(start.slot + '\0' + (bind.cert.principal ?? ''));
  const target = path.join(start.stateDir, 'sessions', key + '.json');
  let replaced = false;
  withFileLock(path.join(start.stateDir, 'binding-lock'), () => {
    const current = readJson(target, null);
    if (current && current.cert.session !== bind.cert.session && !replace) {
      fail('identity_binding', 'A different binding already exists; choose a fresh session or explicitly replace it.');
    }
    replaced = Boolean(current && current.cert.session !== bind.cert.session);
    writeJsonAtomic(target, { v: 2, priv: bind.priv, cert: bind.cert, endorsement: bind.endorsement });
  });
  emitIdentityEvent(opts.events, 'identity.binding_imported', bind.cert.principal ?? null, {
    principal: bind.cert.principal ?? null,
    session_id: sid(bind.cert),
    device: hash(bind.cert.device),
    replaced,
  });
}
