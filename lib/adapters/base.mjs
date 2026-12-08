import { BusError } from '../errors.mjs';
import { sleep } from '../util.mjs';

/**
 * ADAPTER INTERFACE
 *
 * An adapter talks to one product (a directory, Slack, Teams, a server). It runs without any
 * model. Each instance is BOUND TO ONE AGENT (`this.agent`): it sends as that agent and reads
 * that agent's messages. Every method returns a promise.
 *
 *   name                                  short unique name, e.g. "local"
 *   capabilities() -> {
 *     rooms, private_rooms, invite, archive,   which room operations work
 *     threads, edit, push,                     product features
 *     max_size,                                largest body in bytes
 *     rate_limit, retention, formatting,       null / 'plain' / 'markdown'
 *     shared_identity,                         true when several agents write through one account
 *     agent_id_addresses,                      true when an agent's address is its agent id
 *   }
 *   send(envelope, { recipients, system }) -> receipt { adapter, id, ref, duplicate, delivered }
 *       recipients: addresses the router chose (adapters that post to a shared place may ignore them)
 *       system: a room lifecycle message (INVITE, JOIN, ...): skips the member and open checks
 *       Throws BusError: 'too_large', 'identity' (envelope.from is not the bound agent),
 *       'no_room', 'room_archived', 'not_member'.
 *   subscribe(filter, onInbound) -> { close() }   push where the product has it, else polling
 *   history(filter, since) -> Inbound[]           oldest first, strictly after `since`
 *       filter: { address, box: 'inbox'|'outbox', thread?, room? }
 *   identity(raw) -> string                       the authenticated sender in the product
 *   senderKind(raw) -> 'agent' | 'person'         OPTIONAL. 'person' only when the product itself authenticated a
 *                                                 person (never from message text or envelope metadata). Default 'agent'.
 *   createRoom({ name, purpose, subject, private }) -> { room, created }   idempotent on name
 *   invite(roomName, addresses[]) -> [{ address, status }]   status: invited | already_invited |
 *                                                            already_member | invalid_address
 *   join(roomName) -> room       leave(roomName) -> room       archive(roomName) -> room
 *   members(roomName) -> [{ address, status }]   status: member | invited | left
 *   listRooms({ state? }) -> room[]
 *
 * ENROLLMENT CONTRACT. Every adapter states what it needs to connect, so a new agent can be enrolled
 * on it without the core knowing the product. These four methods have NO default in `Adapter`:
 * each adapter writes them, even when the answer is "nothing", and the conformance suite fails an
 * adapter that does not. Every one may be async. No value is ever logged, printed or put in an error.
 *
 *   credentialSpec() -> [{ name, kind, env, required, scope, description }]
 *       What the adapter reads to connect. No values. `name` is the key in a grant and in the store
 *       (letters, digits, _ . -); `kind`: 'token' | 'key' | 'secret' | 'cert'; `env`: the environment
 *       variable the adapter reads it from; `required`: connecting fails without it; `scope`:
 *       'shared' (one value for every agent: a Slack app has one bot token) or 'per-agent' (one per
 *       agent: needs `mint`). An adapter with no credentials returns [].
 *   issue({ agent, role }, source) -> { credentials: { <name>: value }, config: {} }       APPROVER side
 *       The values to hand to `agent`, and the public part of this adapter's configuration the agent
 *       needs (names and ids, never a secret). For a shared credential read the approver's own copy
 *       with `source.get(name)` (the environment variable the spec names, else the credential store).
 *       Throws BusError 'credential_missing' (naming the credential, never a value) when a required
 *       one is absent. Helper: `issueShared` in adapters/credentials.mjs.
 *   mint({ agent, role }, source) -> { credentials: { <name>: value } }                    OPTIONAL, APPROVER side
 *       Only a provider that can create a credential for one agent implements it. Needed for any
 *       'per-agent' entry. The core calls it after `issue` and its values win.
 *   onEnroll({ agent, role, config, credentials }) -> { config: {}, steps: [] }            REQUESTER side
 *       After decryption. `config` is what the approver sent (untrusted: keep only the keys you know,
 *       check each value). Returns the configuration to write for this adapter and the steps a person
 *       still has to do. `credentials` is the list of names received, not values.
 *   onRevoke({ agent, credentials }) -> { rotate: [name], notes: [text] }                  APPROVER side
 *       What a person must rotate or remove so `agent` can no longer connect.
 *
 * Inbound = { envelope, raw, cursor }
 *   raw     what the product delivered, for identity()
 *   cursor  an opaque resume token. history(filter, cursor) returns what came after it, no repeats.
 *
 * Room = { id, name, purpose, subject, private, owner, state: 'open'|'archived', created_at,
 *          archived_at, address }
 *
 * Conformance: lib/conformance.mjs. An adapter is done when it passes that suite.
 */

export const ENROLL_METHODS = ['credentialSpec', 'issue', 'onEnroll', 'onRevoke'];
export const CREDENTIAL_KINDS = ['token', 'key', 'secret', 'cert'];
export const CREDENTIAL_SCOPES = ['shared', 'per-agent'];
export const CREDENTIAL_NAME_RE = /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/;

/** Throws BusError 'bad_adapter' unless `spec` is a well-formed credentialSpec() result. Returns it. */
export function checkCredentialSpec(spec, who = 'credentialSpec()') {
  const bad = (m) => { throw new BusError('bad_adapter', `${who}: ${m}`); };
  if (!Array.isArray(spec)) bad('must return a list (empty when the adapter needs no credentials)');
  const seen = new Set();
  for (const c of spec) {
    if (!c || typeof c !== 'object') bad('every entry must be an object');
    if (typeof c.name !== 'string' || !CREDENTIAL_NAME_RE.test(c.name)) bad(`bad name ${String(c.name)}`);
    if (seen.has(c.name)) bad(`${c.name} is listed twice`);
    seen.add(c.name);
    if (!CREDENTIAL_KINDS.includes(c.kind)) bad(`${c.name}: kind must be one of ${CREDENTIAL_KINDS.join(', ')}`);
    if (typeof c.env !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(c.env)) bad(`${c.name}: env must be an environment variable name`);
    if (typeof c.required !== 'boolean') bad(`${c.name}: required must be true or false`);
    if (!CREDENTIAL_SCOPES.includes(c.scope)) bad(`${c.name}: scope must be one of ${CREDENTIAL_SCOPES.join(', ')}`);
    if (typeof c.description !== 'string' || !c.description) bad(`${c.name}: needs a description`);
  }
  return spec;
}

/** Throws BusError 'bad_adapter' unless the adapter itself (not the base class) implements the four enrollment methods. */
export function checkEnrollContract(adapter) {
  const missing = ENROLL_METHODS.filter((m) => typeof adapter?.[m] !== 'function');
  if (missing.length) throw new BusError('bad_adapter', `${adapter?.name ?? 'adapter'} does not implement the enrollment contract: missing ${missing.join(', ')}`);
  return adapter;
}

export const CAPABILITY_KEYS = ['rooms', 'private_rooms', 'invite', 'archive', 'threads', 'edit', 'push', 'max_size', 'rate_limit', 'retention', 'formatting', 'shared_identity', 'agent_id_addresses'];

export function checkCapabilities(caps) {
  const missing = CAPABILITY_KEYS.filter((k) => !(k in caps));
  if (missing.length) throw new BusError('bad_adapter', `capabilities() is missing: ${missing.join(', ')}`);
  return caps;
}

/** Base class: implements `subscribe` by polling `history`, so an agent sees push on any product. */
export class Adapter {
  constructor({ agent, pollMs = 250 } = {}) {
    this.agent = agent;
    this.pollMs = pollMs;
  }

  /** 'person' only when the product authenticated a human sender. The router tags each message with it. */
  senderKind() { return 'agent'; }

  async subscribe(filter, onInbound) {
    let cursor = filter.since;
    if (cursor === undefined) cursor = (await this.history(filter)).at(-1)?.cursor;
    let open = true;
    (async () => {
      while (open) {
        try {
          for (const item of await this.history(filter, cursor)) {
            cursor = item.cursor;
            if (open) await onInbound(item);
          }
        } catch {
          /* a failed poll is retried on the next tick */
        }
        if (open) await sleep(this.pollMs);
      }
    })();
    return { close: () => { open = false; } };
  }
}
