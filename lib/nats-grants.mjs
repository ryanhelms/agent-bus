import { agentToken, subjects } from './adapters/nats-subjects.mjs';
import { mailboxBuckets } from './mailbox.mjs';

// Broker permissions for each Agent Bus role, as the `publish` and `subscribe` allow-lists a NATS user takes.
// test/nats-broker-grants.test.mjs runs every role against a real broker, so a grant here is proven, not assumed.
// An empty allow-list means "no restriction" to the broker, so no role may end up with one.

const kvRead = bucket => ['$JS.API.STREAM.INFO.KV_' + bucket, '$JS.API.STREAM.MSG.GET.KV_' + bucket, '$JS.API.DIRECT.GET.KV_' + bucket + '.>'];
const kvWrite = bucket => ['$KV.' + bucket + '.>'];
const streamRead = stream => ['$JS.API.STREAM.INFO.' + stream, '$JS.API.STREAM.MSG.GET.' + stream];
const inbox = prefix => prefix + '.>';

/** An ordinary agent's messaging login: it talks to the authority and hears only its own replies and wake-ups. */
export function messagingGrants({ namespace, agent }) {
  const s = subjects(namespace), who = agentToken(agent);
  return { publish: { allow: [s.rpc + who] }, subscribe: { allow: [s.reply + who + '.*', s.wake + who] } };
}

/**
 * The messaging authority. It reads its two streams, appends to them, answers every agent and wakes every agent.
 * Streams are created by the operator in advance, so it gets no create or delete rights.
 */
export function authorityGrants({ namespace, inboxPrefix = '_INBOX.authority' }) {
  const s = subjects(namespace), nonce = 'ABNONCE_' + namespace;
  return {
    publish: { allow: [...streamRead(s.stream), ...streamRead(nonce), s.events, namespace + '.nonces.*', s.reply + '>', s.wake + '>'] },
    subscribe: { allow: [s.rpc + '*', inbox(inboxPrefix)] },
  };
}

/** One agent's mailbox, plus the shared record queue for agents that file tickets. */
export function mailboxGrants({ bucket = 'AGENT_BUS_MAILBOX', agent, records = false, inboxPrefix }) {
  const names = mailboxBuckets({ bucket }, agent);
  const own = [names.mailbox, ...(records ? [names.records] : [])];
  return {
    publish: { allow: own.flatMap(b => [...kvRead(b), ...kvWrite(b)]) },
    subscribe: { allow: [inbox(inboxPrefix ?? '_INBOX.' + agent)] },
  };
}

/** The identity directory is one bucket every session reads and records in. */
export function directoryGrants({ bucket = 'AGENT_BUS_IDENTITIES', inboxPrefix = '_INBOX.session', write = true }) {
  return { publish: { allow: [...kvRead(bucket), ...(write ? kvWrite(bucket) : [])] }, subscribe: { allow: [inbox(inboxPrefix)] } };
}

/** A session's view of the protocol registry: read it, hear activations, write only its own receipts. */
export function protocolReaderGrants({ bucket, session, inboxPrefix = '_INBOX.session' }) {
  return {
    publish: { allow: [...kvRead(bucket), '$KV.' + bucket + '.receipts.' + session + '.*'] },
    subscribe: { allow: [inbox(inboxPrefix), '$KV.' + bucket + '.versions.*'] },
  };
}

/** The publisher also stages and publishes versions. It keeps the signing key; this only lets it write. */
export function protocolPublisherGrants({ bucket, inboxPrefix = '_INBOX.publisher' }) {
  return {
    publish: { allow: [...kvRead(bucket), ...kvWrite(bucket)] },
    subscribe: { allow: [inbox(inboxPrefix), '$KV.' + bucket + '.versions.*'] },
  };
}
