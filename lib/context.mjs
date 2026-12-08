import { createAdapter } from './adapters/index.mjs';
import { createMailbox } from './mailbox.mjs';
import { Router } from './router.mjs';
import { asArray } from './util.mjs';
import { pluginVersion } from './version.mjs';

/** Wire a router from a loaded config: adapters bound to one agent, the state directory, the record sink. */
export function createContext({ config, agent = config.agent, now = () => new Date(), adapters: injected, connectMailbox, env, readOnly = false, version = pluginVersion({ env: env ?? process.env }) } = {}) {
  const root = config.root;
  const roomAdmins = asArray(config.rooms.admins).flatMap((a) => (a in (config.registry.roles ?? {}) ? asArray(config.registry.roles[a]) : [a]));
  // Registry agents (not people) a person may address with @agent. An entry with no `kind` is an agent. Empty registry: any valid id.
  const agentIds = Object.entries(config.registry.agents ?? {}).filter(([, a]) => a.kind !== 'person').map(([id]) => id);
  const adapters = injected ?? new Map(Object.entries(config.adapters).map(([name, cfg]) => [name, createAdapter(name, cfg, { agent: agent ?? undefined, root, admins: roomAdmins, markers: config.markers, agentIds, env })]));
  const mailbox = createMailbox({config, agent, now, env, readOnly, connect: connectMailbox});
  const {state, sink} = mailbox;
  const router = new Router({ config, adapters, self: agent ?? null, state, sink, now, version });
  return { config, router, state, sink, adapters, agent, mailbox,
    close: async () => { await Promise.all([mailbox.close?.(), ...[...adapters.values()].map(a => a.close?.())]); }};
}
