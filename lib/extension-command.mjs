import path from 'node:path';
import { subjects } from './adapters/nats-subjects.mjs';
import { ADAPTER_NAME_RE } from './envelope.mjs';
import { BusError } from './errors.mjs';
import { createExtension } from './extensions/index.mjs';
import {
  ExtensionHost,
  FileExtensionStore,
  createNatsEventSource,
  selectNatsBackboneConfig,
} from './extensions/host.mjs';
import { redactDeep, scrubText } from './secrets.mjs';

const usage = (msg) => new BusError('usage', msg);
const MAIN_USAGE = 'usage: extension list|status [name]|health [name]|run [name]|pause <name|ALL>|resume <name|ALL>|dlq list [name]|dlq replay <name> [seq]|dlq purge <name>';

export function backboneSummary(config) {
  const nats = selectNatsBackboneConfig(config);
  const routes = [...(config?.routes ?? [])];
  if (nats) {
    const paths = subjects(nats.config.namespace);
    return redactDeep({
      type: 'nats',
      adapter: nats.name,
      namespace: paths.namespace,
      stream: paths.stream,
      servers: [...(nats.config.servers ?? ['nats://127.0.0.1:4222'])],
      primary_routes: routes,
    });
  }
  return redactDeep({
    type: routes[0] ?? 'local',
    adapter: routes[0] ?? null,
    namespace: null,
    stream: null,
    servers: null,
    primary_routes: routes,
  });
}

export async function extensionSummary(config, { stateDir, env = process.env, nameFilter = null } = {}) {
  const configured = config?.extensions ?? {};
  if (nameFilter && !Object.hasOwn(configured, nameFilter)) {
    throw new BusError('not_found', `unknown extension "${nameFilter}"`);
  }
  const store = new FileExtensionStore(stateDir, { readOnly: true });
  const entries = Object.entries(configured)
    .filter(([name]) => !nameFilter || name === nameFilter)
    .sort(([a], [b]) => a.localeCompare(b));

  const out = {};
  for (const [name, cfg] of entries) {
    const ext = createExtension(name, cfg, {
      env,
      agent: cfg.agent ?? config.agent,
      admins: config.rooms?.admins ?? [],
    });
    const checkpoint = await store.getCheckpoint(name);
    const paused = await store.isPaused(name);
    const dlq = await store.listDeadLetters(name);
    out[name] = redactDeep({
      type: ext.type,
      mode: ext.mode,
      enabled: ext.enabled,
      paused,
      backbone: cfg.backbone ?? selectNatsBackboneConfig(config)?.name ?? null,
      capabilities: ext.capabilities(),
      rooms: ext.rooms,
      markers: ext.markers,
      checkpoint,
      dlq_count: dlq.length,
    });
  }
  return out;
}

export async function extensionCommand({
  args = [],
  flags = {},
  config,
  env = process.env,
  identity = null,
  protocol = null,
  onError = () => {},
  EXIT = { OK: 0, ERROR: 1, USAGE: 2, TIMEOUT: 3, PARTIAL: 4 },
  positive = (v) => Number(v),
  nonnegative = (v) => Number(v),
} = {}) {
  const [sub, target, ...extra] = args;
  if (!sub) throw usage(MAIN_USAGE);
  const stateDir = path.join(config.root, 'state');

  switch (sub) {
    case 'list': {
      if (target !== undefined || extra.length) throw usage('usage: extension list');
      const map = await extensionSummary(config, { stateDir, env });
      const items = Object.entries(map).map(([name, info]) => ({ name, ...info }));
      const text = items.length
        ? items.map((i) => `${i.name}  type=${i.type}  mode=${i.mode}  enabled=${i.enabled}  paused=${i.paused}  seq=${i.checkpoint.seq}  dlq=${i.dlq_count}`).join('\n')
        : 'no extensions configured';
      return { data: items, text, code: EXIT.OK };
    }

    case 'status': {
      if (extra.length) throw usage('usage: extension status [name]');
      if (target !== undefined && !ADAPTER_NAME_RE.test(target)) {
        throw usage(`invalid extension name "${target}"`);
      }
      const extensions = await extensionSummary(config, { stateDir, env, nameFilter: target ?? null });
      const backbone = backboneSummary(config);
      const lines = [
        `backbone:  ${backbone.type}${backbone.adapter ? ` (${backbone.adapter})` : ''}${backbone.stream ? ` stream=${backbone.stream}` : ''}`,
        ...Object.entries(extensions).map(
          ([name, info]) => `extension: ${name}  type=${info.type}  mode=${info.mode}  enabled=${info.enabled}${info.paused ? ' (PAUSED)' : ''}  seq=${info.checkpoint.seq}  dlq=${info.dlq_count}`,
        ),
      ];
      if (!Object.keys(extensions).length) lines.push('extensions: none configured');
      return { data: { backbone, extensions }, text: lines.join('\n'), code: EXIT.OK };
    }

    case 'health': {
      if (extra.length) throw usage('usage: extension health [name]');
      if (target !== undefined && !ADAPTER_NAME_RE.test(target)) {
        throw usage(`invalid extension name "${target}"`);
      }
      const configured = config.extensions ?? {};
      if (target !== undefined && !Object.hasOwn(configured, target)) {
        throw new BusError('not_found', `unknown extension "${target}"`);
      }
      const selectedEntries = Object.entries(configured)
        .filter(([name]) => !target || name === target)
        .sort(([a], [b]) => a.localeCompare(b));
      const extensions = selectedEntries.map(([name, cfg]) =>
        createExtension(name, cfg, {
          env,
          agent: cfg.agent ?? config.agent,
          admins: config.rooms?.admins ?? [],
        }),
      );
      const preferredBackbone = selectedEntries.find(([, cfg]) => cfg.backbone)?.[1]?.backbone ?? null;
      const nats = selectNatsBackboneConfig(config, preferredBackbone);
      const eventSource = nats
        ? createNatsEventSource({ config: nats.config, name: nats.name, env, agent: config.agent, identity })
        : null;
      const host = new ExtensionHost({
        config,
        extensions,
        eventSource,
        store: new FileExtensionStore(stateDir, { readOnly: true }),
        pollMs: 0,
        backboneName: nats?.name ?? null,
        identity,
        env,
      });
      try {
        const report = await host.health();
        const lines = [
          `backbone:  ${report.backbone.ok ? 'ok' : 'unhealthy'}${report.backbone.detail ? ` (${report.backbone.detail})` : ''}`,
          ...Object.entries(report.extensions).map(
            ([name, info]) => `extension: ${name}  ${info.skipped ? `skipped (${info.reason})` : info.ok ? 'ok' : `unhealthy (${info.code ?? 'error'})`}  dlq=${info.dlq_count ?? 0}`,
          ),
        ];
        if (!Object.keys(report.extensions).length) lines.push('extensions: none configured');
        return { data: report, text: lines.join('\n'), code: report.ok ? EXIT.OK : EXIT.ERROR };
      } finally {
        await host.close();
      }
    }

    case 'pause':
    case 'resume': {
      if (!target || extra.length) throw usage(`usage: extension ${sub} <name|ALL>`);
      if (target !== 'ALL' && !Object.hasOwn(config.extensions ?? {}, target)) {
        throw new BusError('not_found', `unknown extension "${target}"`);
      }
      const on = sub === 'pause';
      await new FileExtensionStore(stateDir).setPaused(target, on);
      return { data: { name: target, paused: on }, text: `${target} ${on ? 'paused' : 'resumed'}`, code: EXIT.OK };
    }

    case 'dlq': {
      const configured = config.extensions ?? {};
      const action = target;
      const [nameArg, seqArg, ...rest] = extra;
      if (!action || rest.length) {
        throw usage('usage: extension dlq list [name]|replay <name> [seq]|purge <name>');
      }

      if (action === 'list') {
        if (seqArg !== undefined) throw usage('usage: extension dlq list [name]');
        if (nameArg !== undefined) {
          if (!ADAPTER_NAME_RE.test(nameArg)) throw usage(`invalid extension name "${nameArg}"`);
          if (!Object.hasOwn(configured, nameArg)) throw new BusError('not_found', `unknown extension "${nameArg}"`);
        }
        const store = new FileExtensionStore(stateDir, { readOnly: true });
        const names = nameArg ? [nameArg] : Object.keys(configured).sort();
        const byExtension = {};
        const items = [];
        for (const name of names) {
          const list = await store.listDeadLetters(name);
          byExtension[name] = list;
          items.push(...list);
        }
        const lines = items.length
          ? items.map((d) => `${d.extension}  id=${d.id}  seq=${d.seq ?? '-'}  code=${d.error?.code ?? 'error'}  attempts=${d.attempts}  at=${d.at}`)
          : ['dead-letter queue is empty'];
        return {
          data: redactDeep({ total: items.length, extensions: byExtension, items }),
          text: lines.join('\n'),
          code: EXIT.OK,
        };
      }

      if (action === 'replay') {
        if (!nameArg) throw usage('usage: extension dlq replay <name> [seq]');
        if (!Object.hasOwn(configured, nameArg)) {
          throw new BusError('not_found', `unknown extension "${nameArg}"`);
        }
        let seq = null;
        let id = null;
        if (seqArg !== undefined) {
          if (/^\d+$/.test(seqArg)) seq = Number(seqArg);
          else id = seqArg;
        }
        const cfg = configured[nameArg];
        const ext = createExtension(nameArg, cfg, {
          env,
          agent: cfg.agent ?? config.agent,
          admins: config.rooms?.admins ?? [],
        });
        const host = new ExtensionHost({
          config,
          extensions: [ext],
          eventSource: null,
          stateDir,
          pollMs: 0,
          identity,
          onError: (e) => onError(`agent-bus extension ${e.extension ?? e.phase}: ${scrubText(e.message)}`),
          env,
        });
        try {
          await host.start();
          const result = await host.replayDeadLetters(nameArg, { seq, id });
          const text = `${nameArg}: replayed=${result.replayed} failed=${result.failed}`;
          return { data: redactDeep(result), text, code: result.failed > 0 ? EXIT.PARTIAL : EXIT.OK };
        } finally {
          await host.close();
        }
      }

      if (action === 'purge') {
        if (!nameArg || seqArg !== undefined) throw usage('usage: extension dlq purge <name>');
        if (!Object.hasOwn(configured, nameArg)) {
          throw new BusError('not_found', `unknown extension "${nameArg}"`);
        }
        const purged = await new FileExtensionStore(stateDir).clearDeadLetters(nameArg);
        return {
          data: { extension: nameArg, purged },
          text: `${nameArg}: purged ${purged} dead-letter event(s)`,
          code: EXIT.OK,
        };
      }

      throw usage('usage: extension dlq list [name]|replay <name> [seq]|purge <name>');
    }

    case 'run': {
      if (extra.length) throw usage('usage: extension run [name]');
      const configured = config.extensions ?? {};
      if (target !== undefined && !Object.hasOwn(configured, target)) {
        throw new BusError('not_found', `unknown extension "${target}"`);
      }
      const selectedEntries = Object.entries(configured).filter(([name]) => !target || name === target);
      if (!selectedEntries.length) {
        throw new BusError('bad_config', 'no extensions configured');
      }
      const enabledExtensions = selectedEntries
        .filter(([, cfg]) => cfg.enabled !== false)
        .map(([name, cfg]) =>
          createExtension(name, cfg, {
            env,
            agent: cfg.agent ?? config.agent,
            admins: config.rooms?.admins ?? [],
          }),
        );
      if (!enabledExtensions.length) {
        throw new BusError('bad_config', 'selected extension(s) are disabled');
      }

      const preferredBackbone = selectedEntries.find(([, cfg]) => cfg.backbone)?.[1]?.backbone ?? null;
      const nats = selectNatsBackboneConfig(config, preferredBackbone);
      if (!nats) {
        throw new BusError('bad_config', 'extension run requires a configured NATS backbone adapter under "adapters"');
      }

      const once = Boolean(flags.once);
      const pollMs = once
        ? 0
        : flags.interval !== undefined
          ? positive(flags.interval, 'interval')
          : 500;
      const timeoutMs = flags.timeout !== undefined ? nonnegative(flags.timeout, 'timeout') * 1000 : null;

      let ownedProtocol = null;
      let effectiveProtocol = protocol;
      const hasBridge = enabledExtensions.some((e) => e.mode === 'bridge');
      if (!effectiveProtocol && hasBridge) {
        const { protocolRuntime } = await import('./protocol-runtime.mjs');
        let opened;
        const openProto = () => (opened ??= protocolRuntime({ config, env, identity }).catch((err) => {
          opened = undefined;
          throw err;
        }));
        effectiveProtocol = {
          prepare: async (...a) => (await openProto()).prepare(...a),
          readyForWork: async (...a) => (await openProto()).readyForWork(...a),
        };
        ownedProtocol = { close: () => opened?.then((p) => p.close()) };
      }

      const eventSource = createNatsEventSource({
        config: nats.config,
        name: nats.name,
        env,
        agent: config.agent,
        identity,
      });
      const host = new ExtensionHost({
        config,
        extensions: enabledExtensions,
        eventSource,
        stateDir,
        pollMs,
        backboneName: nats.name,
        identity,
        protocol: effectiveProtocol,
        onError: (e) => onError(`agent-bus extension ${e.extension ?? e.phase}: ${scrubText(e.message)}`),
        env,
      });

      const controller = new AbortController();
      const stop = () => controller.abort();
      process.once('SIGTERM', stop);
      process.once('SIGINT', stop);
      let timer = null;
      try {
        await host.start();
        if (!once) {
          await new Promise((resolve) => {
            if (controller.signal.aborted) {
              resolve();
              return;
            }
            controller.signal.addEventListener('abort', resolve, { once: true });
            if (timeoutMs !== null) {
              timer = setTimeout(resolve, timeoutMs);
            }
          });
        }
        const status = await host.status();
        const unhealthy = Object.values(status.extensions).some((e) => e.enabled && !e.paused && !e.healthy);
        const lines = [
          `backbone: ${status.backbone}`,
          ...Object.entries(status.extensions).map(
            ([name, info]) => `${name}: delivered=${info.stats.delivered} bridged=${info.stats.bridged_inbound} errors=${info.stats.errors} dlq=${info.dlq_count ?? 0} seq=${info.checkpoint.seq}`,
          ),
        ];
        return { data: status, text: lines.join('\n'), code: unhealthy ? EXIT.PARTIAL : EXIT.OK };
      } finally {
        clearTimeout(timer);
        process.removeListener('SIGTERM', stop);
        process.removeListener('SIGINT', stop);
        await host.close();
        await ownedProtocol?.close?.();
      }
    }

    default:
      throw usage(MAIN_USAGE);
  }
}
