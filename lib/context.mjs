import path from 'node:path';
import { createAdapter } from './adapters/index.mjs';
import { RecordSink } from './records.mjs';
import { Router } from './router.mjs';
import { FileState } from './state.mjs';
import { asArray } from './util.mjs';
import { pluginVersion } from './version.mjs';

/** Wire a router from a loaded config: adapters bound to one agent, the state directory, the record sink. */
export function createContext({ config, agent = config.agent, now = () => new Date(), adapters: injected, env, readOnly = false, version = pluginVersion({ env: env ?? process.env }) } = {}) {
  const root = config.root;
  const roomAdmins = asArray(config.rooms.admins).flatMap((a) => (a in (config.registry.roles ?? {}) ? asArray(config.registry.roles[a]) : [a]));
  // Registry agents (not people) a person may address with @agent. An entry with no `kind` is an agent. Empty registry: any valid id.
  const agentIds = Object.entries(config.registry.agents ?? {}).filter(([, a]) => a.kind !== 'person').map(([id]) => id);
  const adapters = injected ?? new Map(Object.entries(config.adapters).map(([name, cfg]) => [name, createAdapter(name, cfg, { agent: agent ?? undefined, root, admins: roomAdmins, markers: config.markers, agentIds, env })]));
  const state = new FileState(path.join(root, 'state'), { readOnly });
  const sink = new RecordSink({ dir: config.record.queue_dir, ticketPattern: config.record.ticket_pattern, now, owner: agent ?? 'local', readOnly });
  const router = new Router({ config, adapters, self: agent ?? null, state, sink, now, version });
  return { config, router, state, sink, adapters, agent };
}
