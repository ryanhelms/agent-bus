import { createAdapter } from './adapters/index.mjs';
import { createMailbox } from './mailbox.mjs';
import { Router } from './router.mjs';
import { asArray } from './util.mjs';
import { pluginVersion } from './version.mjs';
import { protocolRuntime } from './protocol-runtime.mjs';

/** Wire a router from a loaded config: adapters bound to one agent, the state directory, the record sink. */
export function createContext({ config, agent = config.agent, identity = null, now = () => new Date(), adapters: injected, connectMailbox, env, readOnly = false, version = pluginVersion({ env: env ?? process.env }) } = {}) {
  const root = config.root;
  const endpoint = identity ? (identity.legacy ? identity.principal : identity.mailbox) : agent;
  const roomAdmins = asArray(config.rooms.admins).flatMap((a) => (a in (config.registry.roles ?? {}) ? asArray(config.registry.roles[a]) : [a]));
  // Registry agents (not people) a person may address with @agent. An entry with no `kind` is an agent. Empty registry: any valid id.
  const agentIds = Object.entries(config.registry.agents ?? {}).filter(([, a]) => a.kind !== 'person').map(([id]) => id);
  const adapters = injected ?? new Map(Object.entries(config.adapters).map(([name, cfg]) => [name, createAdapter(name, cfg, { agent: endpoint ?? undefined, principal:identity?.principal ?? agent, identity, root, admins: roomAdmins, markers: config.markers, agentIds, env })]));
  const mailbox = createMailbox({config, agent:endpoint, principal: identity?.principal ?? agent, now, env, readOnly, connect: connectMailbox});
  const {state, sink} = mailbox;
  const router = new Router({ config, adapters, self: endpoint ?? null, identity, state, sink, now, version });
  // Context construction stays synchronous for embedding callers. Opening a
  // registry connection is deferred until a protocol-aware operation needs it.
  let opened;
  const runtime = () => opened ??= protocolRuntime({config,env,identity,now}).catch(err => {opened=undefined;throw err;});
  const invoke = op => async (...args) => (await runtime())[op](...args);
  router.protocol = {
    prepare:invoke('prepare'), accept:invoke('accept'), admit:invoke('admit'),
    readyForWork:invoke('readyForWork'),reload:invoke('reload'), routes:invoke('routes'), watch:invoke('watch'),
    registry:{versions:async () => (await runtime()).registry.versions(),get:async rev => (await runtime()).registry.get(rev)},
  };
  return {
    config,
    router,
    state,
    sink,
    adapters,
    agent,
    mailbox,
    close: async () => {
      await Promise.allSettled([
        opened?.then((p) => p.close()),
        mailbox.close?.(),
        ...[...adapters.values()].map((a) => a.close?.()),
      ]);
    },
  };
}
