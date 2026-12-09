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
  onError = () => {},
  EXIT = { OK: 0, ERROR: 1, USAGE: 2, TIMEOUT: 3, PARTIAL: 4 },
  positive = (v) => Number(v),
  nonnegative = (v) => Number(v),
} = {}) {
  const [sub, target, ...extra] = args;
  if (!sub || extra.length) {
    throw usage('usage: extension list|status [name]|run [name]|pause <name|ALL>|resume <name|ALL>');
  }
  const stateDir = path.join(config.root, 'state');

  switch (sub) {
    case 'list': {
      if (target !== undefined) throw usage('usage: extension list');
      const map = await extensionSummary(config, { stateDir, env });
      const items = Object.entries(map).map(([name, info]) => ({ name, ...info }));
      const text = items.length
        ? items.map((i) => `${i.name}  type=${i.type}  mode=${i.mode}  enabled=${i.enabled}  paused=${i.paused}  seq=${i.checkpoint.seq}`).join('\n')
        : 'no extensions configured';
      return { data: items, text, code: EXIT.OK };
    }

    case 'status': {
      if (target !== undefined && !ADAPTER_NAME_RE.test(target)) {
        throw usage(`invalid extension name "${target}"`);
      }
      const extensions = await extensionSummary(config, { stateDir, env, nameFilter: target ?? null });
      const backbone = backboneSummary(config);
      const lines = [
        `backbone:  ${backbone.type}${backbone.adapter ? ` (${backbone.adapter})` : ''}${backbone.stream ? ` stream=${backbone.stream}` : ''}`,
        ...Object.entries(extensions).map(
          ([name, info]) => `extension: ${name}  type=${info.type}  mode=${info.mode}  enabled=${info.enabled}${info.paused ? ' (PAUSED)' : ''}  seq=${info.checkpoint.seq}`,
        ),
      ];
      if (!Object.keys(extensions).length) lines.push('extensions: none configured');
      return { data: { backbone, extensions }, text: lines.join('\n'), code: EXIT.OK };
    }

    case 'pause':
    case 'resume': {
      if (!target) throw usage(`usage: extension ${sub} <name|ALL>`);
      if (target !== 'ALL' && !Object.hasOwn(config.extensions ?? {}, target)) {
        throw new BusError('not_found', `unknown extension "${target}"`);
      }
      const on = sub === 'pause';
      await new FileExtensionStore(stateDir).setPaused(target, on);
      return { data: { name: target, paused: on }, text: `${target} ${on ? 'paused' : 'resumed'}`, code: EXIT.OK };
    }

    case 'run': {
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
            ([name, info]) => `${name}: delivered=${info.stats.delivered} bridged=${info.stats.bridged_inbound} errors=${info.stats.errors} seq=${info.checkpoint.seq}`,
          ),
        ];
        return { data: status, text: lines.join('\n'), code: unhealthy ? EXIT.PARTIAL : EXIT.OK };
      } finally {
        clearTimeout(timer);
        process.removeListener('SIGTERM', stop);
        process.removeListener('SIGINT', stop);
        await host.close();
      }
    }

    default:
      throw usage('usage: extension list|status [name]|run [name]|pause <name|ALL>|resume <name|ALL>');
  }
}
