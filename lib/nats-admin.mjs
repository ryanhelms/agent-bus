import { BusError } from './errors.mjs';
import { AGENT_RE } from './envelope.mjs';
import { mailboxBuckets } from './mailbox.mjs';
import { openJetStream } from './nats-client.mjs';

export async function natsCommand({args, flags, config, env}) {
  const [action, adapterName, ...extra] = args;
  if (action === 'provision-mailbox' && !adapterName && config.mailbox.type === 'nats') {
    if (!AGENT_RE.test(flags.agent ?? '')) throw new BusError('bad_agent', 'Supply --agent with the mailbox owner');
    const buckets = mailboxBuckets(config.mailbox, flags.agent);
    const connection = await openJetStream(config.mailbox, {env, name: 'agent-bus-provision'});
    try {
      for (const name of Object.values(buckets)) await connection.kv(name, {create:true});
      return {agent:flags.agent, buckets};
    } finally { await connection.close(); }
  }
  if (action === 'provision' && adapterName && !extra.length) {
    const cfg = config.adapters[adapterName];
    if (!cfg || (cfg.type ?? adapterName) !== 'nats') throw new BusError('bad_config', 'Select a configured NATS adapter');
    const {provisionNatsStreams} = await import('./adapters/nats-authority.mjs');
    return provisionNatsStreams({config: cfg, env});
  }
  if (action !== 'serve' || !adapterName || extra.length) {
    throw new BusError('bad_config', 'Use nats serve <adapter>, nats provision <adapter>, or nats provision-mailbox --agent ID with a NATS mailbox');
  }
  const cfg = config.adapters[adapterName];
  if (!cfg || (cfg.type ?? adapterName) !== 'nats') throw new BusError('bad_config', 'Select a configured NATS adapter');
  const {serveNatsAuthority} = await import('./adapters/nats-authority.mjs');
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
  const expand = values => (Array.isArray(values) ? values : [values]).flatMap(v => config.registry.roles?.[v] ?? v);
  try {
    const policy = {
      ...cfg,
      admins: expand(cfg.admins ?? config.rooms.admins),
      create_by: expand(cfg.create_by ?? config.rooms.create_by),
    };
    await serveNatsAuthority({config:policy, busConfig:config, env, signal:controller.signal});
  } finally {
    process.removeListener('SIGTERM', stop);
    process.removeListener('SIGINT', stop);
  }
}
