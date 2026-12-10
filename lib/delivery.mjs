import { createHash } from 'node:crypto';
import { ROOM_RE, bodyBytes, createEnvelope, defaultThread } from './envelope.mjs';
import { BusError } from './errors.mjs';
import { ENROLL_MARKERS, NEVER_RECORD_MARKERS } from './markers.mjs';
import { scanFields } from './secrets.mjs';

/**
 * DeliveryCoordinator (EIP Content-Based Router, Recipient List, and Command Outbox).
 *
 * Handles outbound validation, secret scanning, protocol preparation, session signing,
 * durable outbox journaling, multi-adapter fan-out, and crash-safe delivery reconciliation.
 */
export class DeliveryCoordinator {
  #sendState = new WeakMap();

  constructor(router) {
    this.router = router;
  }

  coreHandlers() {
    return {
      core_validate: { name: 'core_validate', handler: (ctx, next) => this.#coreValidate(ctx, next) },
      core_secret_scan: { name: 'core_secret_scan', handler: (ctx, next) => this.#coreSecretScan(ctx, next) },
      core_protocol: { name: 'core_protocol', handler: (ctx, next) => this.#coreProtocol(ctx, next) },
      core_deliver: { name: 'core_deliver', handler: (ctx, next) => this.#coreDeliver(ctx, next) },
    };
  }

  async #coreValidate(ctx, next) {
    const { router } = this;
    const self = ctx.self;
    const opts = ctx.opts;
    const {
      marker,
      subject,
      body = '',
      refs = [],
      reply_to = null,
      needs = 'none',
      via = [],
      internal = false,
      system = false,
    } = opts;

    const outbox = opts.enroll || internal ? null : router.state.outbox(self);
    const original = outbox && opts.submission_id != null ? await outbox.get(opts.submission_id) : null;
    // A retry keeps its original answer deadline, including an explicitly open-ended deadline.
    const defaultTtl = original ? original.envelope.ttl : needs === 'answer' ? router.config.ttl_defaults?.[marker] : null;
    const ttl = opts.ttl ?? defaultTtl ?? null;
    let { to, room = null } = opts;

    if (ENROLL_MARKERS.includes(marker)) {
      if (!opts.enroll) throw new BusError('enroll_only', `${marker} is sent by \`agent-bus enroll\`, not by hand`);
      if (!router.config.markers.includes(marker)) {
        throw new BusError('bad_config', `add ${ENROLL_MARKERS.join(', ')} to "markers" in your config: enrollment needs them`);
      }
    }
    if (NEVER_RECORD_MARKERS.includes(marker) && opts.record) {
      throw new BusError('not_recordable', `${marker} is never written to the record queue`);
    }
    if (!room && to && !router._isAgentOrRole(to) && ROOM_RE.test(to) && await router.state.getRoom(to)) {
      room = to;
    }
    if (room && (to === undefined || to === '-')) to = room;
    if (!room && router.identity && !(to in router.roles)) {
      const target = router.identity.lookup(to);
      if (target) to = target.legacy ? target.principal : target.mailbox;
    }

    const manualAck = marker === 'ACK'
      && reply_to
      && opts.submission_id === `ack-${createHash('sha256').update(reply_to).digest('hex')}`;
    const ackFields = manualAck && router.identity ? await router.identity.ackEnvelopeFields(reply_to) : {};

    // A reply stays in the conversation of the message it answers, unless the sender names another.
    let thread = opts.thread;
    let orphan = false;
    if (thread === undefined && reply_to && !internal) {
      const parent = await this.messageById(reply_to);
      if (parent) thread = parent.thread;
      else orphan = parent === null;
    }
    thread ??= defaultThread(subject ?? '', { keyPattern: router.config.record?.ticket_pattern });

    const env = createEnvelope(
      {
        ...ackFields,
        from: self,
        to,
        room,
        marker,
        subject,
        body,
        thread,
        refs,
        reply_to,
        needs,
        ttl,
        via,
        v: ackFields.v ?? router.version,
        protocol_fields: opts.protocol_fields,
      },
      { markers: router.protocol ? undefined : router.config.markers, now: router.now },
    );

    if (!internal) router._checkAllowed(env, opts);

    ctx.envelope = env;
    this.#sendState.set(ctx, {
      outbox,
      original,
      manualAck,
      ackFields,
      orphan,
      internal,
      system,
      reply_to,
      sealedEnvelope: null,
    });
    return next();
  }

  async #coreSecretScan(ctx, next) {
    const { router } = this;
    const env = ctx.envelope;
    const scanner = router.scrubber ? (fields) => router.scrubber.scanFields(fields) : scanFields;
    const hits = scanner({
      subject: env.subject,
      body: env.body,
      thread: env.thread,
      refs: env.refs,
      protocol_fields: Object.values(env.protocol_fields ?? {}),
    });
    if (hits.length) {
      const rules = [...new Set(hits.map((h) => h.rule))];
      const fields = [...new Set(hits.map((h) => h.field))];
      router.emitEvent({
        type: 'message.secret_blocked',
        source: 'router',
        actor: env.from,
        data: {
          rules,
          fields,
          marker: env.marker,
          to: env.to,
          room: env.room,
        },
      });
      throw new BusError(
        'secret_detected',
        `refused: the message looks like it contains a secret (${rules.join(', ')} in ${fields.join(', ')}). Nothing was sent; remove it and link to where it is kept.`,
        { hits },
      );
    }
    return next();
  }

  async #coreProtocol(ctx, next) {
    const { router } = this;
    const state = this.#sendState.get(ctx);
    let env = ctx.envelope;

    if (router.protocol) {
      env = await router.protocol.prepare(env, {
        original: state.original?.envelope ?? (state.ackFields.protocol ? state.ackFields : undefined),
      });
    }
    if (router.identity) env = router.identity.signEnvelope(env);
    if (state.manualAck && router.identity) env = await router.identity.bindAckProof(state.reply_to, env);

    ctx.envelope = env;
    state.sealedEnvelope = env;
    return next();
  }

  async #coreDeliver(ctx, next) {
    const { router } = this;
    const state = this.#sendState.get(ctx);
    const opts = ctx.opts;
    if (!state || ctx.envelope !== state.sealedEnvelope) {
      throw new BusError(
        'interceptor_bypass',
        'outbound interceptors after core_protocol cannot replace the validated envelope',
      );
    }
    const env = state.sealedEnvelope;
    const { outbox, original, ackFields, orphan, internal, system, reply_to } = state;

    let roomRec = null;
    if (env.room) {
      roomRec = await router._visibleRoom(env.room);
      if (!roomRec) throw new BusError('no_room', `no room ${env.room}`);
      if (roomRec.state !== 'open' && !system) throw new BusError('room_archived', `room ${env.room} is archived`);
    }
    const agentsToNotify = env.room ? [] : router.resolveAgents(env.to);

    const result = {
      envelope: env,
      delivered: [],
      skipped: [],
      failed: [],
      missing: [],
      record: null,
      notices: [],
      auto_archived: [],
    };
    if (orphan) {
      result.notices.push(`reply_to ${reply_to} is not a message you received or sent; the message went out in thread ${env.thread}`);
    }

    let names;
    if (roomRec) {
      names = Object.keys(roomRec.adapters).filter(
        (name) => roomRec.adapters[name].address && (!opts.adapters || opts.adapters.includes(name)),
      );
      const routeState = await router.routeState();
      if (routeState.source === 'protocol' && !opts.adapters && !names.some((n) => routeState.routes.includes(n))) {
        throw new BusError(
          'room_route_inactive',
          `room ${env.room} is on ${names.join(', ') || 'no adapter'}, but the active routes are ${routeState.routes.join(', ')}. Create the room again on the active route.`,
        );
      }
      if (routeState.source === 'protocol' && !opts.adapters) {
        names = names.filter((n) => routeState.routes.includes(n));
      }
    } else {
      names = opts.adapters ?? await router.activeRoutes();
    }

    const active = await router._activeAdapters(names, env, result.skipped);
    if (active.length === 0) {
      throw new BusError(
        'no_adapter',
        `no adapter can carry this message (${result.skipped.map((s) => `${s.adapter}: ${s.reason}`).join(', ') || 'none configured'})`,
        result,
      );
    }

    const limit = Math.min(router.config.limits.max_body_bytes, ...active.map((a) => a.capabilities().max_size));
    if (bodyBytes(env) > limit) {
      throw new BusError('too_large', `body is ${bodyBytes(env)} bytes; the limit is ${limit}. Shorten it or link to a document.`);
    }

    const plans = [];
    for (const adapter of active) {
      try {
        const recipients = await this.recipients(env, adapter, { system, result });
        plans.push({ adapter, recipients });
      } catch (err) {
        result.failed.push({ adapter: adapter.name, code: err.code ?? 'error', message: err.message });
      }
    }

    const isProtocolRetry = Boolean(original?.protocol || ackFields.protocol);
    if (plans.length) {
      if (!outbox) {
        await this.dispatch(env, opts, plans, result, undefined, () => {}, isProtocolRetry);
      } else {
        const { id, ts, v, session_auth, protocol, ...content } = env;
        const input = { ...content, record: !!opts.record, adapters: opts.adapters ?? null };
        const key = opts.submission_id ?? id;
        await outbox.submit(key, input, env, names, async (journal, save) => {
          result.submission_id = key;
          result.envelope = journal.envelope;
          await this.dispatch(
            journal.envelope,
            opts,
            plans,
            result,
            journal,
            save,
            isProtocolRetry || journal.envelope.id !== env.id || Boolean(original?.protocol),
          );
        });
      }
    }

    for (const agent of agentsToNotify) {
      const note = await router._quietNotice(agent, env);
      if (note) result.notices.push(note);
    }

    if (result.failed.length > 0) {
      router.emitEvent({
        type: 'message.delivery_failed',
        source: 'router',
        actor: result.envelope.from,
        data: {
          id: result.envelope.id,
          from: result.envelope.from,
          to: result.envelope.to,
          room: result.envelope.room,
          thread: result.envelope.thread,
          marker: result.envelope.marker,
          delivered: result.delivered.map((d) => d.adapter),
          failed: result.failed,
          complete_failure: result.delivered.length === 0,
        },
      });
    }

    const codes = new Set(result.failed.map((f) => f.code));
    if (result.delivered.length === 0 && codes.size === 1) {
      throw new BusError([...codes][0], result.failed[0].message, result);
    }
    if (result.delivered.length === 0) {
      throw new BusError(
        'delivery_failed',
        `no adapter accepted the message: ${result.failed.map((f) => `${f.adapter}: ${f.code}: ${f.message}`).join('; ')}`,
        result,
      );
    }
    if (env.room && !internal) await router.state.touchRoom(env.room, router.now().toISOString());
    if (!internal && router.config.rooms.archive_on_markers.includes(env.marker)) {
      await this.autoArchive(env, result);
    }

    router.emitEvent({
      type: 'message.sent',
      source: 'router',
      actor: result.envelope.from,
      data: {
        id: result.envelope.id,
        from: result.envelope.from,
        to: result.envelope.to,
        room: result.envelope.room,
        thread: result.envelope.thread,
        marker: result.envelope.marker,
        subject: result.envelope.subject,
        needs: result.envelope.needs,
        reply_to: result.envelope.reply_to,
        delivered: result.delivered.map((d) => ({
          adapter: d.adapter,
          ref: d.receipt?.ref ?? null,
          duplicate: Boolean(d.receipt?.duplicate),
        })),
        failed: result.failed,
        record: result.record
          ? {
              queued: Boolean(result.record.queued),
              duplicate: Boolean(result.record.duplicate),
              id: result.record.id,
            }
          : null,
      },
    });

    ctx.result = result;
    return next();
  }

  async send(opts) {
    const { router } = this;
    if (router.identity) await router.identity.refresh({ write: true });
    const self = router._needSelf();
    const ctx = {
      phase: 'outbound',
      self,
      opts: { ...opts },
      envelope: null,
      result: null,
      meta: {},
    };
    try {
      const outcome = await router.outboundInterceptors.execute(ctx, () => ctx.result);
      if (outcome && outcome.veto === true) {
        throw new BusError(
          'not_allowed',
          `send vetoed by interceptor "${outcome.interceptor}" (${outcome.slot}): ${outcome.reason}`,
          outcome,
        );
      }
      return outcome;
    } finally {
      this.#sendState.delete(ctx);
    }
  }

  async dispatch(env, opts, plans, result, journal, save = () => {}, retry = false) {
    const { router } = this;
    if (!NEVER_RECORD_MARKERS.includes(env.marker) && (opts.record || router.config.record.markers.includes(env.marker))) {
      if (journal?.record) {
        result.record = journal.record;
      } else {
        await router.protocol?.admit(env, { retry });
        result.record = await router.sink.write(env);
        if (journal && result.record) {
          journal.record = result.record;
          await save();
        }
      }
    }
    for (const { adapter, recipients } of plans) {
      if (journal && !journal.routes.includes(adapter.name)) continue;
      const outbound = Object.freeze({ ...env, via: Object.freeze([...env.via, adapter.name]) });
      try {
        const receipt = journal
          ? await this.sendJournaled(outbound, adapter, recipients, result, journal, save, retry)
          : await this.post(outbound, adapter, { recipients, system: !!opts.system }, { retry });
        result.delivered.push({ adapter: adapter.name, receipt });
      } catch (err) {
        result.failed.push({ adapter: adapter.name, code: err.code ?? 'error', message: err.message });
      }
    }
  }

  async post(envelope, adapter, options, { retry = false } = {}) {
    if (!adapter.capabilities().protocol_fence) {
      await this.router.protocol?.admit(envelope, { retry });
    }
    return adapter.send(envelope, options);
  }

  async sendJournaled(envelope, adapter, eligible, result, journal, save, retry = false) {
    const { router } = this;
    const name = adapter.name;
    const existing = journal.destinations[name];
    const entry = existing ?? {
      recipients: [...eligible],
      unresolved: result.missing.filter((m) => m.adapter === name).map((m) => m.agent),
    };
    entry.confirmed ??= entry.receipt ? [...entry.recipients] : [];
    const stillMissing = [];
    const originallyUnresolved = entry.unresolved ?? [];
    if (existing) {
      result.missing = result.missing.filter((m) => m.adapter !== name || originallyUnresolved.includes(m.agent));
    }
    for (const agent of originallyUnresolved) {
      const address = router.addressFor(agent, adapter);
      if (address && eligible.includes(address)) {
        if (!entry.recipients.includes(address)) entry.recipients.push(address);
      } else {
        stillMissing.push(agent);
        if (!result.missing.some((m) => m.adapter === name && m.agent === agent)) {
          result.missing.push({ agent, adapter: name, reason: 'no_longer_eligible' });
        }
      }
    }
    entry.unresolved = stillMissing;
    journal.destinations[name] = entry;

    const pending = () => entry.recipients.filter((a) => !entry.confirmed.includes(a));
    let targets = entry.inflight ?? pending();
    while (!entry.receipt || targets.length) {
      if (targets.some((a) => !eligible.includes(a))) {
        throw new BusError('recipients_changed', 'an original recipient is no longer eligible');
      }
      let receipt;
      if ((entry.uncertain || entry.receipt) && adapter.reconcileDelivery) {
        receipt = await adapter.reconcileDelivery(envelope, {
          recipients: targets,
          location: entry.location ?? entry.confirmed_location,
        });
        if (!receipt && entry.receipt) {
          throw new BusError('unconfirmed_recipient', 'the existing remote delivery could not confirm the additional recipients');
        }
      }
      if (!receipt) {
        if (adapter.deliveryLocation && !entry.location) {
          entry.location = await adapter.deliveryLocation(envelope);
        }
        Object.assign(entry, { inflight: targets, uncertain: true });
        await save();
        receipt = await this.post(envelope, adapter, { recipients: targets, location: entry.location }, { retry });
      }
      const confirmed = targets.filter((a) => receipt.delivered?.includes(a));
      entry.confirmed = [...new Set([...entry.confirmed, ...confirmed])];
      entry.receipt = { ...receipt, delivered: [...entry.confirmed] };
      delete entry.inflight;
      if (entry.location) entry.confirmed_location = entry.location;
      delete entry.location;
      entry.uncertain = false;
      await save();
      if (confirmed.length !== targets.length) {
        throw new BusError('unconfirmed_recipient', 'the transport did not confirm every requested recipient');
      }
      targets = pending();
    }
    return entry.receipt;
  }

  /**
   * Look up an envelope by ID across received or sent mail.
   * Returns envelope, null (confirmed absent), or undefined (read failed).
   */
  async messageById(id) {
    const { router } = this;
    try {
      const { messages } = await router.receive({ includeHandled: true, unhandled: true, dryRun: true });
      const got = messages.find((m) => m.envelope.id === id);
      if (got) return got.envelope;
      const sent = (await router.state.outbox(router._needSelf()).list()).find((s) => s.envelope?.id === id);
      return sent?.envelope ?? null;
    } catch {
      return undefined;
    }
  }

  async retrySubmission(key) {
    const { router } = this;
    const saved = await router.state.outbox(router._needSelf()).get(key);
    if (!saved) throw new BusError('not_found', 'no submission with that ID for this agent');
    return this.send({ ...saved.input, adapters: saved.input.adapters ?? undefined, submission_id: key });
  }

  /** Resolve recipient addresses on one adapter for `env`. */
  async recipients(env, adapter, { system, result }) {
    const { router } = this;
    const myAddress = router.addressFor(router.self, adapter);
    let members;
    if (env.room) {
      if (!adapter.capabilities().rooms) {
        throw new BusError('rooms_unsupported', `${adapter.name} has no rooms`);
      }
      if (!system || env.to === env.room) members = await adapter.members(env.room);
      if (!system && !members.some((m) => m.address === myAddress && m.status === 'member')) {
        throw new BusError('not_member', `${router.self} is not a member of ${env.room}`);
      }
      if (env.to === env.room) {
        return members.filter((m) => m.status === 'member' && m.address !== myAddress).map((m) => m.address);
      }
      if (!system && !members.some((m) => m.address === router.addressFor(env.to, adapter) && m.status === 'member')) {
        throw new BusError('not_member', `${env.to} is not a member of ${env.room}`);
      }
    }
    const agents = env.room ? [env.to] : router.resolveAgents(env.to);
    const out = [];
    for (const agent of agents) {
      const address = router.addressFor(agent, adapter);
      if (!address) {
        result.missing.push({ agent, adapter: adapter.name, reason: 'no_address' });
        continue;
      }
      out.push(address);
    }
    if (out.length === 0) {
      throw new BusError('no_recipient', `no address on ${adapter.name} for ${env.to}`);
    }
    return out;
  }

  async autoArchive(env, result) {
    const { router } = this;
    const openRooms = await router.listRooms({ state: 'open' });
    for (const room of openRooms.filter((r) => r.subject && r.subject === env.subject)) {
      try {
        await router.archive(room.name);
        result.auto_archived.push(room.name);
      } catch (err) {
        result.notices.push(`could not archive ${room.name}: ${err.code ?? ''} ${err.message}`);
      }
    }
  }
}
