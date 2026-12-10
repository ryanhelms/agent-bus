import path from 'node:path';
import { BusError } from './errors.mjs';
import { PERSON_MARKERS } from './person.mjs';
import { builtinProtocol, checkCapabilities, enforceBundle, bootstrapMarkers, validateBundle } from './protocol-bundle.mjs';
import { openProtocolRegistry } from './protocol-registry.mjs';
import { hash, canonical } from './protocol-keys.mjs';
import { readJson, writeJsonAtomic } from './util.mjs';

const stampOf = ({ bundle, revision, sequence, digest }) => Object.freeze({ id: bundle.id, sequence, revision, digest });

function verifyStamp(envelope, snapshot) {
  if (canonical(envelope.protocol) !== canonical(stampOf(snapshot))) {
    throw new BusError('protocol_revision', 'The message protocol metadata does not match its signed revision.', { permanent: true });
  }
}

export async function protocolRuntime({ config, env = process.env, identity, now, beforeActivate, store, barriers, events = null, scrubber = null }) {
  const registry = await openProtocolRegistry({
    config,
    env,
    builtin: builtinProtocol,
    validateBundle,
    identity,
    now,
    beforeActivate,
    store,
    barriers,
    events,
    scrubber,
  });
  const state = identity?.address && path.join(config.root, 'protocol-delivery', hash(identity.address));
  const hasIdentity = Boolean(state && identity.writable && identity.signProtocolReceipt);
  const localFile = (revision, status = 'delivered') => path.join(state, revision + '.' + status + '.json');

  // A CLI command is a fresh process. An authenticated per-endpoint receipt keeps
  // delivery of the written instructions distinct from merely loading the rules.
  function delivered(snapshot) {
    if (!state || !identity.verifyProtocolReceipt) return false;
    const mark = readJson(localFile(snapshot.revision), null);
    return (
      mark?.data?.revision === snapshot.revision &&
      mark.data.status === 'delivered' &&
      mark.data.session === identity.address &&
      mark.data.agent === identity.agent &&
      identity.verifyProtocolReceipt(mark.data, mark.proof)
    );
  }

  async function observe(snapshot, status, detail) {
    if (!hasIdentity || !snapshot?.revision) return;
    const revision = snapshot.revision;
    const old = readJson(localFile(revision, status), null);
    if (
      old?.data?.session === identity.address &&
      old.data.revision === revision &&
      (old.data.status === status || (old.data.status === 'delivered' && status === 'loaded')) &&
      identity.verifyProtocolReceipt(old.data, old.proof)
    ) {
      await registry.flushReceipts();
      return;
    }
    const data = { session: identity.address, agent: identity.agent, revision, status };
    if (detail) data.detail = String(detail).slice(0, 256);
    await registry.receipt(data);
    if (status === 'loaded' || status === 'delivered') {
      // Store delivered and loaded separately so a concurrent load cannot
      // downgrade a delivery confirmed by another process on this endpoint.
      writeJsonAtomic(localFile(revision, status), { data, proof: identity.signProtocolReceipt(data) });
    }
  }

  async function reload({ deliver = false } = {}) {
    let head;
    try {
      head = await registry.current();
      checkCapabilities(head.bundle);
    } catch (e) {
      const bad = head ?? e.details;
      if (bad?.revision) await observe(bad, e.code === 'unsupported_protocol' ? 'unsupported' : 'failed', e.code);
      if (events) {
        const actor = typeof identity?.agent === 'string' && identity.agent.trim() ? identity.agent : null;
        const data = {
          code: e?.code ?? 'error',
          message: e?.message ?? String(e),
          revision: bad?.revision ?? null,
          sequence: bad?.sequence ?? null,
        };
        events.emit({
          type: 'protocol.reload_failed',
          source: 'protocol',
          actor,
          data: scrubber ? scrubber.redactDeep(data) : data,
        });
      }
      throw e;
    }
    await observe(head, deliver ? 'delivered' : 'loaded');
    return head;
  }

  function gate(head, envelope = {}) {
    if (state && head.bundle.instructions && !bootstrapMarkers.has(envelope.marker) && !delivered(head)) {
      throw new BusError('protocol_context_required', 'Read this revision with agent-bus protocol reload or the protocol_reload tool.', stampOf(head));
    }
  }

  function verifyRules(head, envelope, { nativePerson = false } = {}) {
    checkCapabilities(head.bundle);
    if (
      !(nativePerson && PERSON_MARKERS.includes(envelope.marker)) &&
      config.markers &&
      !config.markers.includes(envelope.marker) &&
      !bootstrapMarkers.has(envelope.marker) &&
      !Object.hasOwn(head.bundle.rules, envelope.marker)
    ) {
      throw new BusError('invalid_envelope', 'Unknown marker ' + envelope.marker);
    }
    enforceBundle(head.bundle, envelope);
  }

  async function readyForWork() {
    const head = await reload();
    gate(head);
    return head;
  }

  async function prepare(envelope, { original } = {}) {
    const head = await reload();
    if (original?.protocol) {
      if (original.protocol.revision === head.revision) gate(head, envelope);
      const previous = await registry.get(original.protocol.revision);
      verifyStamp(original, previous);
      verifyRules(previous, envelope);
      return Object.freeze({ ...envelope, protocol: stampOf(previous) });
    }
    gate(head, envelope);
    verifyRules(head, envelope);
    return Object.freeze({ ...envelope, protocol: stampOf(head) });
  }

  async function accept(envelope, { legacy = false, nativePerson = false } = {}) {
    if (!envelope.protocol) {
      const active = await registry.current();
      if (active.sequence && !legacy) {
        throw new BusError('protocol_unversioned', 'An unversioned message needs verified pre-activation history.');
      }
      return;
    }
    const snap = await registry.get(envelope.protocol.revision);
    verifyStamp(envelope, snap);
    verifyRules(snap, envelope, { nativePerson });
    return snap;
  }

  async function admit(envelope, { retry = false } = {}) {
    const current = await reload();
    if (!envelope.protocol) {
      throw new BusError('protocol_stale', 'This message was prepared for a different active protocol.', stampOf(current));
    }
    if (envelope.protocol.revision !== current.revision) {
      if (!retry) {
        throw new BusError('protocol_stale', 'This message was prepared for a different active protocol.', stampOf(current));
      }
      // Reconcile with prepare(): retries of already-prepared outbox submissions or shared ACKs
      // keep their verified historical protocol revision rather than failing with protocol_stale.
      const previous = await registry.get(envelope.protocol.revision);
      verifyStamp(envelope, previous);
      verifyRules(previous, envelope);
      return previous;
    }
    gate(current, envelope);
    verifyStamp(envelope, current);
    verifyRules(current, envelope);
    return current;
  }

  /** The routes the active signed revision asks for, or null when it names none. Reads the head without recording receipts. */
  async function routes() {
    const head = await registry.current();
    checkCapabilities(head.bundle);
    return head.bundle.routes ?? null;
  }

  async function watch(onChange, options = {}) {
    return registry.watch(async (head) => {
      try {
        checkCapabilities(head.bundle);
      } catch (e) {
        await observe(head, 'unsupported', e.code);
        if (events) {
          const actor = typeof identity?.agent === 'string' && identity.agent.trim() ? identity.agent : null;
          const data = {
            code: e?.code ?? 'error',
            message: e?.message ?? String(e),
            revision: head?.revision ?? null,
            sequence: head?.sequence ?? null,
          };
          events.emit({
            type: 'protocol.reload_failed',
            source: 'protocol',
            actor,
            data: scrubber ? scrubber.redactDeep(data) : data,
          });
        }
        throw e;
      }
      await observe(head, 'loaded');
      await onChange(head);
      if (options.deliver) await observe(head, 'delivered');
    }, options);
  }

  return { registry, reload, readyForWork, prepare, accept, admit, routes, watch, close: () => registry.close() };
}
