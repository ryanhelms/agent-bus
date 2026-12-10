/**
 * Public Node.js SDK entrypoint (`agent-bus`).
 *
 * Exposes the high-level `createBus()` facade alongside curated transport,
 * envelope, error taxonomy, EventBus, interceptor, registry, SPI, scrubber,
 * doctor, MCP server, and multi-harness primitives.
 */

import path from 'node:path';
import { DEFAULTS, defaultRoot, loadConfig, validateConfig } from './config.mjs';
import { createContext } from './context.mjs';
import { DoctorRegistry, createDefaultDoctorRegistry, formatReport, runDoctor } from './doctor.mjs';
import {
  FIELDS,
  LIMITS,
  NEEDS,
  OPTIONAL_FIELDS,
  bodyBytes,
  createEnvelope,
  defaultThread,
  isValid,
  parseText,
  problems,
  toText,
  validate,
  validateRefs,
  withChanges,
} from './envelope.mjs';
import {
  BusError,
  ERROR_CATEGORIES,
  ERROR_CODES,
  classifyError,
  isRetryableError,
} from './errors.mjs';
import {
  BusEventBus,
  EVENT_SCHEMA,
  EVENT_TIERS,
  SECURITY_EVENT_TYPES,
  createBusEvent,
  matchesEventPattern,
} from './events.mjs';
import { ExtensionHost, createAdapterEventSource, selectNatsBackboneConfig } from './extensions/host.mjs';
import { ensureIdentity } from './identity.mjs';
import {
  HARNESS_ADAPTERS,
  checkHarnessAdapter,
  collectHarnessEnvVars,
  createHarnessRegistry,
  normalizedHost,
  registerHarnessAdapter,
  resolveHarnessAdapter,
} from './identity-host.mjs';
import {
  AskCollisionPolicy,
  COLLISION_POLICIES,
  COLLISION_POLICY_NAMES,
  IdentityCollisionPolicy,
  NameCollisionPolicy,
  SeparateCollisionPolicy,
  SharedCollisionPolicy,
  getCollisionPolicy,
} from './identity-policy.mjs';
import {
  ChronologicalInboxStrategy,
  PriorityInboxStrategy,
  defaultInboxStrategy,
  waitMetadata,
} from './inbox-policy.mjs';
import {
  EXTENSION_INBOUND_SLOTS,
  EXTENSION_OUTBOUND_SLOTS,
  InterceptorPipeline,
  ROUTER_INBOUND_SLOTS,
  ROUTER_OUTBOUND_SLOTS,
} from './interceptors.mjs';
import { createMcpServer, serveMcp } from './mcp.mjs';
import { RECORD_SINK_METHODS, RECORD_SINK_OPTIONAL_METHODS, RecordSinkBase, checkRecordSink } from './record-sink-base.mjs';
import { TypeRegistry, createTypeRegistry } from './registry-table.mjs';
import { flushAcks, queueAck } from './requests.mjs';
import { Router } from './router.mjs';
import { SecretScrubber, createScrubber } from './secrets-scrubber.mjs';
import { STATE_STORE_METHODS, STATE_STORE_OPTIONAL_METHODS, StateStore, checkStateStore } from './state-base.mjs';
import { deepMerge } from './util.mjs';
import { watchInbox } from './watch.mjs';

function normalizeAdaptersMap(adapters) {
  if (!adapters) return undefined;
  if (adapters instanceof Map) return adapters;
  if (typeof adapters === 'object' && !Array.isArray(adapters)) {
    return new Map(Object.entries(adapters));
  }
  throw new BusError('bad_config', 'adapters must be a Map or plain object of adapter instances');
}

function normalizeConfig(suppliedConfig, { cwd, env, scope, profile, adapterMap }) {
  if (!suppliedConfig) {
    return loadConfig({
      cwd,
      env,
      ...(scope !== undefined ? { scope } : {}),
      ...(profile !== undefined ? { profile } : {}),
    }).config;
  }
  const merged = deepMerge(structuredClone(DEFAULTS), suppliedConfig);
  merged.root = merged.root ?? defaultRoot(env);
  merged.record.queue_dir = merged.record.queue_dir ?? path.join(merged.root, 'records');
  merged.registry = { agents: {}, roles: {}, approvers: [], ...merged.registry };
  merged.project_ignored = merged.project_ignored ?? [];
  merged.project_files = merged.project_files ?? [];
  if (adapterMap && adapterMap.size > 0) {
    if (!suppliedConfig.routes) merged.routes = [...adapterMap.keys()];
    for (const name of adapterMap.keys()) {
      if (!merged.adapters[name]) merged.adapters[name] = { type: name };
    }
  }
  return validateConfig(merged);
}

/**
 * High-level Programmatic SDK Facade (`createBus`).
 *
 * Manages configuration loading, optional session identity resolution, core
 * context wiring, EventBus, composable interceptors, optional ExtensionHost,
 * protocol readiness, ACK claim wrapping, and clean shutdown via `close()`.
 */
export async function createBus({
  cwd = process.cwd(),
  env = process.env,
  scope,
  profile,
  config: suppliedConfig,
  agent,
  identity: suppliedIdentity,
  adapters: suppliedAdapters,
  extensions,
  extensionHost: suppliedExtensionHost,
  events: suppliedEvents,
  scrubber: suppliedScrubber,
  inboxStrategy,
  readOnly = false,
  now = () => new Date(),
  startExtensions = false,
  skipProtocolReady = false,
  state: suppliedState,
  sink: suppliedSink,
} = {}) {
  const adapterMap = normalizeAdaptersMap(suppliedAdapters);
  const config = normalizeConfig(suppliedConfig, { cwd, env, scope, profile, adapterMap });
  const requestedAgent = agent !== undefined ? agent : config.agent;

  const events = suppliedEvents ?? new BusEventBus();
  const scrubber = suppliedScrubber ?? createScrubber();

  let identity = suppliedIdentity ?? null;
  if (suppliedIdentity === undefined && !readOnly) {
    const needsSessionIdentity = (!requestedAgent && !adapterMap) || Boolean(config.identity?.directory);
    if (needsSessionIdentity) {
      identity = await ensureIdentity({ config, env, cwd, principal: requestedAgent ?? null, now, events });
    }
  }
  const ctx = createContext({
    config,
    agent: requestedAgent,
    identity,
    now,
    adapters: adapterMap,
    env,
    readOnly,
    events,
    scrubber,
    ...(inboxStrategy ? { inboxStrategy } : {}),
  });

  const busEvents = ctx.events ?? events;
  const busScrubber = ctx.scrubber ?? scrubber;
  const state = suppliedState ? checkStateStore(suppliedState) : ctx.state;
  const sink = suppliedSink ? checkRecordSink(suppliedSink) : ctx.sink;
  const router = (suppliedState || suppliedSink)
    ? new Router({
      config,
      adapters: ctx.adapters,
      self: ctx.router.self,
      identity,
      state,
      sink,
      now,
      version: ctx.router.version,
      ...(ctx.events ? { events: busEvents } : {}),
      ...(ctx.scrubber ? { scrubber: busScrubber } : {}),
      ...(inboxStrategy ? { inboxStrategy } : {}),
    })
    : ctx.router;

  if ((suppliedState || suppliedSink) && ctx.router.protocol) {
    router.protocol = ctx.router.protocol;
  }
  if (inboxStrategy && !router.inboxStrategy) {
    router.inboxStrategy = inboxStrategy;
  }

  const outboundInterceptors = router.outboundInterceptors
    ?? new InterceptorPipeline(ROUTER_OUTBOUND_SLOTS, { name: 'bus-outbound' });
  const inboundInterceptors = router.inboundInterceptors
    ?? new InterceptorPipeline(ROUTER_INBOUND_SLOTS, { name: 'bus-inbound' });

  if (!skipProtocolReady && !readOnly && config.protocol) {
    await router.protocol?.readyForWork?.();
  }

  let extensionHost = suppliedExtensionHost ?? null;
  let ownsExtensionHost = false;
  if (!extensionHost && (extensions || startExtensions)) {
    const hasNats = Boolean(selectNatsBackboneConfig(config));
    const fallbackAdapter = !hasNats ? [...ctx.adapters.values()][0] : null;
    const eventSource = !hasNats && fallbackAdapter
      ? createAdapterEventSource({ adapter: fallbackAdapter, address: router.self ?? fallbackAdapter.agent })
      : null;
    extensionHost = new ExtensionHost({
      config,
      extensions: extensions ?? null,
      eventSource,
      stateDir: path.join(config.root, 'state'),
      env,
      identity,
      events: busEvents,
      scrubber: busScrubber,
      protocol: router.protocol,
    });
    ownsExtensionHost = true;
  }
  if (extensionHost && startExtensions) {
    await extensionHost.start();
  }

  const emitIfUnwired = (type, data, actor = router.self) => {
    if (ctx.events) return;
    busEvents.emit({
      type,
      tier: EVENT_TIERS.RUNTIME,
      source: 'router',
      actor: actor ?? null,
      data,
    });
  };

  async function send(opts) {
    const runSend = async () => {
      const result = await router.send(opts);
      emitIfUnwired('message.sent', {
        id: result.envelope.id,
        to: result.envelope.to,
        room: result.envelope.room,
        thread: result.envelope.thread,
        marker: result.envelope.marker,
        delivered: result.delivered.map((d) => d.adapter),
      });
      return result;
    };
    if (router.outboundInterceptors) {
      return runSend();
    }
    const pipelineCtx = { phase: 'outbound', input: opts, meta: {} };
    return outboundInterceptors.execute(pipelineCtx, runSend);
  }

  async function receive(opts = {}) {
    const runReceive = () => router.receive(opts);
    if (router.inboundInterceptors) {
      return runReceive();
    }
    const pipelineCtx = { phase: 'inbound', options: opts, meta: {} };
    return inboundInterceptors.execute(pipelineCtx, runReceive);
  }

  async function settleChosen(chosen, { noReply = false } = {}) {
    const sent = [];
    const failed = [];
    if (chosen.length && !noReply) {
      for (const m of chosen) {
        if (m.envelope.needs === 'ack') await queueAck(router, m.envelope);
      }
      const flushed = await flushAcks(router);
      sent.push(...flushed.sent);
      failed.push(...flushed.failed);
    }
    await router.markHandled(chosen);
    emitIfUnwired('message.handled', { ids: chosen.map((m) => m.envelope.id) });
    return { acked: chosen.map((m) => m.envelope.id), sent, failed };
  }

  async function reply(idOrOpts, bodyArg, extraOpts = {}) {
    const opts = typeof idOrOpts === 'object' && idOrOpts !== null && !idOrOpts.envelope
      ? idOrOpts
      : { ...(typeof bodyArg === 'object' && bodyArg !== null ? bodyArg : { body: bodyArg, ...extraOpts }), target: idOrOpts };
    const ref = opts.id ?? opts.target;
    const body = opts.body;
    if (!ref || typeof body !== 'string') {
      throw new BusError('usage', 'reply requires a message id (or inbound message) and body string');
    }

    let original;
    if (typeof ref === 'object' && ref.envelope) {
      original = ref;
    } else {
      const { messages } = await router.receive({ includeHandled: true, unhandled: true, dryRun: true });
      const hits = messages.filter((m) => m.envelope.id === ref || m.envelope.id.startsWith(ref));
      if (hits.length !== 1) {
        throw new BusError('not_found', `${ref} matches ${hits.length} messages in inbox`);
      }
      original = hits[0];
    }

    const e = original.envelope;
    const inRoom = Boolean(e.room && e.to === e.room);
    const shouldClose = !original.handled && !opts.keep;

    const perform = async (held) => {
      if (shouldClose && !held.length) {
        throw new BusError('claimed_elsewhere', 'Another session of this agent is handling this message. Nothing was sent.');
      }
      const result = await send({
        submission_id: opts.submission_id,
        to: inRoom ? e.room : e.from,
        room: inRoom ? e.room : undefined,
        marker: (opts.marker ?? 'ANSWER').toUpperCase(),
        subject: e.subject,
        body,
        thread: e.thread,
        reply_to: e.id,
        needs: opts.needs,
        ttl: opts.ttl,
        refs: opts.refs ?? [],
        protocol_fields: opts.protocol_fields,
      });
      const whole = !result.missing?.length && !result.failed?.length;
      let settlement = { acked: [], sent: [], failed: [] };
      if (whole && held.length) {
        settlement = await settleChosen(held, { noReply: Boolean(opts.noReply) });
      }
      return { ...result, acked: settlement.acked, ack_sent: settlement.sent, ack_failed: settlement.failed };
    };

    if (shouldClose && identity && typeof identity.withAckClaims === 'function') {
      return identity.withAckClaims([original], perform);
    }
    return perform(shouldClose ? [original] : []);
  }

  async function ack(idsOrOpts = {}, extraOpts = {}) {
    let ids = [];
    let opts = extraOpts;
    if (typeof idsOrOpts === 'string') {
      ids = [idsOrOpts];
    } else if (Array.isArray(idsOrOpts)) {
      ids = idsOrOpts;
    } else if (idsOrOpts && typeof idsOrOpts === 'object') {
      opts = idsOrOpts;
      if (typeof opts.id === 'string') ids = [opts.id];
      else if (Array.isArray(opts.ids)) ids = opts.ids;
    }

    const selective = Boolean(opts.markers?.length || opts.needs?.length || opts.infoOnly || opts.thread || opts.room);
    if (!ids.length && !opts.all && !selective) {
      throw new BusError('usage', 'ack requires message id(s), { all: true }, or selective filters');
    }
    if (ids.length && (opts.all || selective)) {
      throw new BusError('usage', 'cannot combine message ids with all or selective filters');
    }

    const { messages } = await router.receive({
      unhandled: ids.length > 0,
      ...(ids.length
        ? {}
        : {
          thread: opts.thread,
          room: opts.room,
          markers: opts.markers,
          needs: opts.needs,
          infoOnly: Boolean(opts.infoOnly),
        }),
    });

    let chosen = messages;
    if (ids.length) {
      chosen = ids.map((id) => {
        if (typeof id === 'object' && id?.envelope) return id;
        const hits = messages.filter((m) => m.envelope.id === id || m.envelope.id.startsWith(id));
        if (hits.length !== 1) {
          throw new BusError('not_found', `${id} matches ${hits.length} unhandled messages`);
        }
        return hits[0];
      });
    }

    const runAck = (held) => settleChosen(held, { noReply: Boolean(opts.noReply) });
    if (identity && typeof identity.withAckClaims === 'function') {
      return identity.withAckClaims(chosen, runAck);
    }
    return runAck(chosen);
  }

  async function watch(opts = {}) {
    return watchInbox(router, opts);
  }

  async function doctor(opts = {}) {
    return runDoctor({
      cwd,
      env,
      scope,
      profile,
      agent: requestedAgent ?? undefined,
      ...opts,
    });
  }

  let closed = false;
  async function close() {
    if (closed) return;
    closed = true;
    const tasks = [ctx.close?.()];
    if (extensionHost && (ownsExtensionHost || startExtensions)) {
      tasks.push(extensionHost.close?.() ?? extensionHost.stop?.());
    }
    await Promise.allSettled(tasks);
  }

  const bus = {
    config,
    agent: identity?.agent ?? router.self,
    identity,
    router,
    state,
    sink,
    adapters: ctx.adapters,
    events: busEvents,
    scrubber: busScrubber,
    extensionHost,
    outboundInterceptors,
    inboundInterceptors,
    useOutbound(slot, fn, opts) {
      outboundInterceptors.use(slot, fn, opts);
      return bus;
    },
    useInbound(slot, fn, opts) {
      inboundInterceptors.use(slot, fn, opts);
      return bus;
    },
    send,
    receive,
    reply,
    ack,
    watch,
    doctor,
    close,
  };
  return bus;
}

export {
  Router,
  createContext,
  loadConfig,
  validateConfig,
  DEFAULTS,
  FIELDS,
  OPTIONAL_FIELDS,
  NEEDS,
  LIMITS,
  createEnvelope,
  parseText,
  toText,
  validate,
  isValid,
  problems,
  withChanges,
  defaultThread,
  bodyBytes,
  validateRefs,
  BusError,
  ERROR_CODES,
  ERROR_CATEGORIES,
  classifyError,
  isRetryableError,
  BusEventBus,
  createBusEvent,
  matchesEventPattern,
  EVENT_SCHEMA,
  EVENT_TIERS,
  SECURITY_EVENT_TYPES,
  InterceptorPipeline,
  ROUTER_OUTBOUND_SLOTS,
  ROUTER_INBOUND_SLOTS,
  EXTENSION_OUTBOUND_SLOTS,
  EXTENSION_INBOUND_SLOTS,
  TypeRegistry,
  createTypeRegistry,
  StateStore,
  STATE_STORE_METHODS,
  STATE_STORE_OPTIONAL_METHODS,
  checkStateStore,
  RecordSinkBase,
  RECORD_SINK_METHODS,
  RECORD_SINK_OPTIONAL_METHODS,
  checkRecordSink,
  IdentityCollisionPolicy,
  SeparateCollisionPolicy,
  SharedCollisionPolicy,
  AskCollisionPolicy,
  NameCollisionPolicy,
  COLLISION_POLICIES,
  COLLISION_POLICY_NAMES,
  getCollisionPolicy,
  watchInbox,
  PriorityInboxStrategy,
  ChronologicalInboxStrategy,
  defaultInboxStrategy,
  waitMetadata,
  SecretScrubber,
  createScrubber,
  createMcpServer,
  serveMcp,
  runDoctor,
  DoctorRegistry,
  createDefaultDoctorRegistry,
  formatReport,
  HARNESS_ADAPTERS,
  checkHarnessAdapter,
  collectHarnessEnvVars,
  createHarnessRegistry,
  registerHarnessAdapter,
  resolveHarnessAdapter,
  normalizedHost,
};
