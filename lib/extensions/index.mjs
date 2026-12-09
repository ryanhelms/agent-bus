import { BusError } from '../errors.mjs';
import { checkExtension } from './base.mjs';
import { FakeExtension } from './fake.mjs';
import { SlackExtension } from './slack.mjs';
import { WiretapExtension } from './wiretap.mjs';

/**
 * Fixed registry table of supported Backbone Extensions (GoF Factory).
 * Configuration files select a registered type name; arbitrary module paths are never loaded.
 */
export const EXTENSION_TYPES = Object.freeze({
  slack: (name, cfg, ctx) => new SlackExtension({
    name,
    mode: cfg.mode ?? 'replicate',
    channel: cfg.channel,
    users: cfg.users,
    display_names: cfg.display_names,
    icon_emoji: cfg.icon_emoji,
    human_to: cfg.human_to,
    max_size: cfg.max_size,
    poll_ms: cfg.poll_ms,
    min_interval_ms: cfg.min_interval_ms,
    lookback_hours: cfg.lookback_hours,
    api_base: cfg.api_base,
    watch_agents: cfg.watch_agents,
    debug: cfg.debug,
    rooms: cfg.rooms,
    markers: cfg.markers,
    enabled: cfg.enabled,
    agent: cfg.agent ?? ctx.agent,
    admins: ctx.admins,
    agentIds: ctx.agentIds,
    env: ctx.env,
    adapter: ctx.adapter,
    adapterFactory: ctx.adapterFactory,
  }),
  wiretap: (name, cfg, ctx) => new WiretapExtension({
    name,
    mode: cfg.mode ?? 'tap',
    path: cfg.path,
    include_kinds: cfg.include_kinds,
    max_events: cfg.max_events,
    rooms: cfg.rooms,
    markers: cfg.markers,
    enabled: cfg.enabled,
    onRecord: ctx.onRecord,
  }),
  fake: (name, cfg, ctx) => new FakeExtension({
    name,
    mode: cfg.mode ?? 'replicate',
    rooms: cfg.rooms,
    markers: cfg.markers,
    enabled: cfg.enabled,
    max_events: cfg.max_events,
    onReceive: ctx.onReceive,
    failOn: ctx.failOn,
    failStart: ctx.failStart,
    failHealth: ctx.failHealth,
    failInbound: ctx.failInbound,
  }),
});

/**
 * Instantiate and validate a configured BackboneExtension from EXTENSION_TYPES.
 */
export function createExtension(name, cfg = {}, ctx = {}) {
  const type = cfg?.type ?? name;
  const make = Object.hasOwn(EXTENSION_TYPES, type) ? EXTENSION_TYPES[type] : undefined;
  if (!make) {
    throw new BusError('bad_config', `extension "${name}" has unknown type "${type}" (known: ${Object.keys(EXTENSION_TYPES).join(', ')})`);
  }
  return checkExtension(make(name, cfg, ctx));
}
