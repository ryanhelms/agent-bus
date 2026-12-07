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
 *   createRoom({ name, purpose, subject, private }) -> { room, created }   idempotent on name
 *   invite(roomName, addresses[]) -> [{ address, status }]   status: invited | already_invited |
 *                                                            already_member | invalid_address
 *   join(roomName) -> room       leave(roomName) -> room       archive(roomName) -> room
 *   members(roomName) -> [{ address, status }]   status: member | invited | left
 *   listRooms({ state? }) -> room[]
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
