import { ID_RE, createEnvelope, problems } from './envelope.mjs';
import { BusError } from './errors.mjs';
import { defaultInboxStrategy } from './inbox-policy.mjs';
import { CONTROL_MARKERS, ENROLL_MARKERS } from './markers.mjs';

const protocolTimeline = Symbol('verified provider ingress revisions');
const TRANSIENT_REJECTIONS = new Set(['no_room', 'not_member', 'sender_not_member', 'unknown_sender']);

/**
 * InboundPipeline (GoF Chain of Responsibility / EIP Idempotent Receiver & Dead Letter Channel).
 *
 * Runs ordered admission checks on inbound envelopes (schema, session signature, transport
 * identity, registry allowlist, expiry, addressing, room membership, protocol enforcement),
 * caches permanent rejections, separates transient races, and advances contiguous floors.
 */
export class InboundPipeline {
  #acceptState = new WeakMap();

  constructor(router) {
    this.router = router;
  }

  coreHandlers() {
    return {
      core_validate: { name: 'core_validate', handler: (ctx, next) => this.#coreValidate(ctx, next) },
      core_auth: { name: 'core_auth', handler: (ctx, next) => this.#coreAuth(ctx, next) },
      core_protocol: { name: 'core_protocol', handler: (ctx, next) => this.#coreProtocol(ctx, next) },
    };
  }

  itemKey(adapter, item) {
    const id = item.envelope?.id;
    return typeof id === 'string' && ID_RE.test(id) ? id : `bad-${adapter.name}-${item.cursor}`;
  }

  addressedToMe(env) {
    const { router } = this;
    if (router.identity && !env.room && env.to !== router.self) {
      try {
        if (router.identity.lookup(env.to)?.mailbox === router.identity.mailbox) return true;
      } catch (err) {
        if (err.code === 'ambiguous_address') return false;
        throw err;
      }
    }
    return env.to === router.self
      || router.holdsRole(router.self, env.to)
      || (env.room !== null && env.to === env.room);
  }

  async #coreValidate(ctx, next) {
    const { router } = this;
    const { item, adapter } = ctx;
    const env = item.envelope;
    ctx.envelope = env;
    const sender = env && router.agents[router.principalOf(env.from)];
    const person = adapter.senderKind?.(item.raw) === 'person' || adapter.nativePerson?.(item.raw, sender) === true;
    const errs = problems(env, { markers: router.protocol && (env?.protocol || person) ? undefined : router.markers });
    if (errs.length) return { reason: 'invalid' };
    const state = this.#acceptState.get(ctx);
    state.sender = sender;
    state.person = person;
    return next();
  }

  async #coreAuth(ctx, next) {
    const { router } = this;
    const { item, adapter, acknowledged } = ctx;
    const state = this.#acceptState.get(ctx);
    const { cache, sender, person } = state;
    const env = item.envelope;

    if (router.identity && !router.identity.verifyEnvelope(env)) return { reason: 'invalid_session_signature' };
    if (env.from === router.self && env.to !== router.self) return { reason: 'own' };

    const caps = adapter.capabilities();
    const ident = adapter.identity(item.raw);
    const intake = (env.marker === 'ENROLL-REQUEST' && router.isApprover())
      || (env.marker === 'ENROLL-GRANT' && await router.state.hasEnrollPending(router.self));

    if (caps.shared_identity) {
      if (router.config.gate_markers.includes(env.marker)) return { reason: 'gate_marker_over_shared_login' };
    } else {
      const who = router.agentForIdentity(ident, adapter);
      if (!who && !intake) return { reason: 'unauthenticated' };
      if (who && who !== env.from && (!env.session_auth || who !== router.principalOf(env.from))) {
        return { reason: 'identity_mismatch' };
      }
      // Preserve transport-level sender authentication during enrollment intake whenever supplied.
      if (!who && intake && ident !== null && ident !== undefined) {
        if (caps.agent_id_addresses && ident !== env.from && (!env.session_auth || ident !== router.principalOf(env.from))) {
          return { reason: 'identity_mismatch' };
        }
        if (env.marker === 'ENROLL-GRANT' && router.agents[router.principalOf(env.from)]) {
          return { reason: 'unauthenticated' };
        }
      }
    }

    if (person && sender && sender.kind !== 'person') return { reason: 'person_claims_agent' };
    if (router.closed && !intake) {
      const entry = router.agents[router.principalOf(env.from)];
      if (!entry) return { reason: 'unknown_sender' };
      const may = entry.may_send ?? [];
      if (!CONTROL_MARKERS.includes(env.marker) && !ENROLL_MARKERS.includes(env.marker) && may !== '*' && !may.includes(env.marker)) {
        return { reason: 'not_allowed' };
      }
      if (env.marker === 'ENROLL-GRANT' && !router.isApprover(env.from)) return { reason: 'not_approver' };
    }

    if (!acknowledged && env.ttl !== null && env.needs !== 'answer' && Date.parse(env.ts) + env.ttl * 1000 < router.now().getTime()) {
      return { reason: 'expired' };
    }
    if (!this.addressedToMe(env)) return { reason: 'not_for_me' };

    if (env.room && !CONTROL_MARKERS.includes(env.marker)) {
      const key = `${adapter.name}:${env.room}`;
      if (!cache.has(key)) {
        try {
          cache.set(key, await adapter.members(env.room));
        } catch (err) {
          if (err.code !== 'no_room') throw err;
          cache.set(key, null);
        }
      }
      const members = cache.get(key);
      if (!members) return { reason: 'no_room' };
      const mine = router.addressFor(router.self, adapter);
      const theirs = router.addressFor(env.from, adapter);
      if (members.find((m) => m.address === mine)?.status !== 'member') return { reason: 'not_member' };
      const st = members.find((m) => m.address === theirs)?.status;
      if (st !== 'member' && st !== 'left') return { reason: 'sender_not_member' };
    }

    return next();
  }

  async #coreProtocol(ctx, next) {
    const { router } = this;
    const { item, adapter } = ctx;
    const state = this.#acceptState.get(ctx);
    const { cache, person } = state;
    const env = item.envelope;

    if (router.protocol) {
      try {
        let legacy = false;
        const native = person && (!env.session_auth || !router.identity);
        if (native || !env.protocol) {
          if (adapter.verifiedLegacy?.(item.raw)) {
            legacy = true;
          } else {
            const admitted = adapter.admittedAt?.(item.raw);
            if (Number.isFinite(admitted)) {
              if (!cache.has(protocolTimeline)) cache.set(protocolTimeline, await router.protocol.registry.versions());
              const versions = cache.get(protocolTimeline);
              const first = versions.find((row) => row.sequence === 1);
              legacy = Boolean(first && admitted < Date.parse(first.at));
              if (native) {
                const matched = versions.find((row) => row.sequence === 0 || Date.parse(row.at) <= admitted);
                if (!matched) throw new BusError('protocol_revision', 'No verified protocol covers this provider message');
                const snap = await router.protocol.registry.get(matched.revision);
                item.envelope = createEnvelope({
                  ...env,
                  protocol: { id: snap.bundle.id, sequence: snap.sequence, revision: snap.revision, digest: snap.digest },
                });
                item.protocol_source = 'provider';
              }
            }
          }
        }
        await router.protocol.accept(item.envelope, { legacy, nativePerson: person });
      } catch (err) {
        if (
          ['protocol_rule', 'invalid_envelope', 'invalid_protocol', 'protocol_unversioned'].includes(err.code)
          || (err.code === 'protocol_revision' && err.details?.permanent)
        ) {
          return { reason: err.code };
        }
        throw err;
      }
    }

    if (person) item.kind = 'person';
    ctx.envelope = item.envelope;
    ctx.kind = item.kind ?? 'agent';
    state.acceptedEnvelope = item.envelope;
    return next();
  }

  async accept(item, adapter, cache, acknowledged = false) {
    const ctx = {
      phase: 'inbound',
      item,
      adapter,
      envelope: item.envelope,
      acknowledged,
      kind: item.kind ?? 'agent',
      meta: {},
    };
    const state = { cache, sender: null, person: false, acceptedEnvelope: null };
    this.#acceptState.set(ctx, state);
    try {
      const outcome = await this.router.inboundInterceptors.execute(ctx, () => {
        if (ctx.item.envelope !== state.acceptedEnvelope || ctx.envelope !== state.acceptedEnvelope) {
          throw new BusError(
            'interceptor_bypass',
            'inbound interceptors after core_protocol cannot replace the accepted envelope',
          );
        }
        return { reason: null };
      });
      if (outcome && outcome.veto === true) {
        return String(outcome.reason || 'vetoed');
      }
      return outcome?.reason ?? null;
    } finally {
      this.#acceptState.delete(ctx);
    }
  }

  async receive({
    includeHandled = false,
    unhandled = false,
    thread,
    room,
    since,
    sinceTime,
    markers,
    needs,
    infoOnly = false,
    limit = Infinity,
    dryRun = false,
    strategy = this.router.inboxStrategy ?? defaultInboxStrategy,
  } = {}) {
    const { router } = this;
    const self = router._needSelf();
    if (router.identity) await router.identity.refresh({ write: !dryRun });
    const messages = new Map();
    const rejected = [];
    const errors = [];
    const cache = new Map();
    const adapters = await router._activeAdapters(await router.activeRoutes(), null, []);
    const selective = Boolean(markers?.length || needs?.length || infoOnly);
    const earlyLimit = Boolean(strategy.preservesTransportOrder && !selective && Number.isFinite(limit));
    let successful = 0;
    let firstError;

    for (const adapter of adapters) {
      const address = router.addressFor(self, adapter);
      if (!address) continue;
      const baseline = await router.state.floor(self, adapter.name);
      let cursor = since ?? (includeHandled || unhandled ? undefined : baseline);
      const canAdvance = !dryRun && !includeHandled && !unhandled && !thread && room === undefined && since === undefined;
      let contiguous = canAdvance;
      let prefix = baseline;
      let collected = 0;
      try {
        while (!earlyLimit || collected < limit) {
          const take = earlyLimit ? Math.max(1, limit - collected) : undefined;
          const page = await adapter.history({ address, box: 'inbox', thread, room, limit: take, dryRun }, cursor);
          for (const stored of page) {
            const item = { envelope: stored.envelope, cursor: stored.cursor, raw: stored.raw };
            cursor = item.cursor;
            const id = this.itemKey(adapter, item);
            const how = await router.state.handledHow(self, id)
              ?? (router.identity && await router.identity.handled(id) ? 'ack' : null);
            const known = await router.state.rejection(self, adapter.name, cursor)
              ?? (how?.startsWith('rejected:') ? how.slice(9) : null);
            let reason = known;
            if (!reason && (includeHandled || how !== 'ack')) {
              try {
                reason = await this.accept(item, adapter, cache, how === 'ack');
              } catch (err) {
                if (err instanceof BusError && ['protocol_rewind', 'protocol_invalid', 'interceptor_bypass'].includes(err.code)) throw err;
                errors.push({ adapter: adapter.name, id, code: err.code ?? 'error' });
                contiguous = false;
                continue;
              }
            }
            const transient = TRANSIENT_REJECTIONS.has(reason);
            if (reason) {
              if (!known && !dryRun && !transient) await router.state.rejection(self, adapter.name, cursor, reason);
              if (!known || includeHandled) rejected.push({ adapter: adapter.name, id, reason });
              if (!known && !dryRun) {
                router.emitEvent({
                  type: 'message.rejected',
                  source: 'router',
                  actor: self,
                  data: {
                    adapter: adapter.name,
                    id,
                    cursor,
                    reason,
                    transient,
                    from: item.envelope?.from ?? null,
                    to: item.envelope?.to ?? null,
                    room: item.envelope?.room ?? null,
                    marker: item.envelope?.marker ?? null,
                  },
                });
              }
            }
            if (contiguous && ((reason && !transient) || how === 'ack')) prefix = cursor;
            else contiguous = false;
            if (reason || (how === 'ack' && !includeHandled)) continue;
            if (sinceTime && Date.parse(item.envelope.ts) <= Date.parse(sinceTime)) continue;
            const record = {
              adapter: adapter.name,
              cursor,
              envelope: item.envelope,
              handled: how === 'ack',
              held: router.isHeld(item.envelope),
              kind: item.kind ?? 'agent',
              ...(item.protocol_source ? { protocol_source: item.protocol_source } : {}),
            };
            if (selective && !strategy.matches(record, { markers, needs, infoOnly })) continue;
            if (!messages.has(id)) {
              messages.set(id, record);
              collected++;
              if (!dryRun && how !== 'ack') {
                router.emitEvent({
                  type: 'message.received',
                  source: 'router',
                  actor: self,
                  data: {
                    adapter: adapter.name,
                    id,
                    cursor,
                    from: item.envelope.from,
                    to: item.envelope.to,
                    room: item.envelope.room,
                    thread: item.envelope.thread,
                    marker: item.envelope.marker,
                    subject: item.envelope.subject,
                    needs: item.envelope.needs,
                    held: record.held,
                    kind: record.kind,
                  },
                });
              }
            }
            if (earlyLimit && collected >= limit) break;
          }
          if (!page.length || (take !== undefined && page.length < take) || (earlyLimit && collected >= limit)) break;
        }
        successful++;
      } catch (err) {
        if (err instanceof BusError && err.code === 'interceptor_bypass') throw err;
        firstError ??= err;
        errors.push({ adapter: adapter.name, code: err.code ?? 'error', message: err.message });
      }
      if (prefix !== baseline) await router.state.advanceFloor(self, adapter.name, baseline, prefix);
    }

    if (!successful && firstError) throw firstError;
    const ordered = strategy.order(messages.values());
    return { messages: ordered.slice(0, limit), rejected, errors };
  }

  async markHandled(messages) {
    const { router } = this;
    if (router.identity) await router.identity.refresh({ write: true });
    const self = router._needSelf();
    for (const { envelope } of messages) {
      const marked = await router.state.markHandled(self, envelope.id, 'ack');
      if (marked) {
        router.emitEvent({
          type: 'message.handled',
          source: 'router',
          actor: self,
          data: {
            id: envelope.id,
            from: envelope.from,
            to: envelope.to,
            room: envelope.room,
            thread: envelope.thread,
            marker: envelope.marker,
            how: 'ack',
          },
        });
      }
    }

    const errors = [];
    for (const adapter of await router._activeAdapters(await router.activeRoutes(), null, [])) {
      const address = router.addressFor(self, adapter);
      if (!address) continue;
      const baseline = await router.state.floor(self, adapter.name);
      let floor = baseline;
      try {
        for (const item of await adapter.history({ address, box: 'inbox' }, baseline)) {
          const key = this.itemKey(adapter, item);
          const handled = (await router.state.isHandled(self, key))
            || Boolean(router.identity && await router.identity.handled(key));
          if (!handled && !await router.state.rejection(self, adapter.name, item.cursor)) break;
          floor = item.cursor;
        }
        await router.state.advanceFloor(self, adapter.name, baseline, floor);
      } catch (err) {
        errors.push({ adapter: adapter.name, code: err.code ?? 'error' });
      }
    }
    return errors;
  }
}
