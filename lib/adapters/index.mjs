import path from 'node:path';
import { BusError } from '../errors.mjs';
import { LocalAdapter } from './local.mjs';

/**
 * The adapter types the command line can build. This is a fixed table on purpose: a config
 * file (which a project folder can supply) selects a type, it never names code to load.
 * To add a product, add its file here (see README, "Adding an adapter").
 */
export const ADAPTER_TYPES = {
  local: (name, cfg, { agent, root, admins }) =>
    new LocalAdapter({ agent, name, root: cfg.root ?? path.join(root, 'local'), maxSize: cfg.max_size, admins, pollMs: cfg.poll_ms }),
};

export function createAdapter(name, cfg, ctx) {
  const type = cfg.type ?? name;
  const make = ADAPTER_TYPES[type];
  if (!make) throw new BusError('bad_config', `adapter "${name}" has unknown type "${type}" (known: ${Object.keys(ADAPTER_TYPES).join(', ')})`);
  return make(name, cfg, ctx);
}
