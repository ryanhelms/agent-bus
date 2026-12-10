import path from 'node:path';
import { BusError } from '../errors.mjs';
import { checkCapabilities } from './base.mjs';
import { NatsAdapter } from './nats.mjs';
import { LocalAdapter } from './local.mjs';
import { SlackAdapter } from './slack.mjs';

/**
 * The adapter types the command line can build. This is a fixed table on purpose: a config
 * file (which a project folder can supply) selects a type, it never names code to load.
 * To add a product, add its file here (see README, "Adding an adapter").
 */
export const ADAPTER_TYPES = Object.freeze({
  nats: (name, config, { agent, principal, identity, env }) => new NatsAdapter({name, config, agent, principal, identity, env}),
  local: (name, cfg, { agent, root, admins }) =>
    new LocalAdapter({ agent, name, root: cfg.root ?? path.join(root, 'local'), maxSize: cfg.max_size, admins, pollMs: cfg.poll_ms }),
  // Tokens come only from SLACK_BOT_TOKEN and SLACK_APP_TOKEN in the environment; the config holds names and ids.
  slack: (name, cfg, { agent, admins, markers, agentIds, env }) =>
    new SlackAdapter({
      agent, name, admins, markers, env, channel: cfg.channel, users: cfg.users, displayNames: cfg.display_names, iconEmoji: cfg.icon_emoji,
      humanTo: cfg.human_to, agentIds, maxSize: cfg.max_size, pollMs: cfg.poll_ms, minIntervalMs: cfg.min_interval_ms, lookbackHours: cfg.lookback_hours,
      apiBase: cfg.api_base, debug: cfg.debug ? (m) => console.error(`agent-bus slack: ${m}`) : undefined,
    }),
});

export function createAdapter(name, cfg, ctx) {
  const type = cfg.type ?? name;
  if (!Object.hasOwn(ADAPTER_TYPES, type)) {
    throw new BusError('bad_config', `adapter "${name}" has unknown type "${type}" (known: ${Object.keys(ADAPTER_TYPES).join(', ')})`);
  }
  const adapter = ADAPTER_TYPES[type](name, cfg, ctx);
  checkCapabilities(adapter.capabilities());
  return adapter;
}
