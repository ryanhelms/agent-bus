import path from 'node:path';
import { BusError } from './errors.mjs';
import { COLLISION_POLICY_NAMES } from './identity-policy.mjs';
import { isPlainObject } from './util.mjs';
import { validateNatsConfig } from './nats-client.mjs';

export function validateIdentityConfig(cfg) {
  const identity = cfg.identity ?? {};
  const reject = (message) => {
    throw new BusError('bad_config', message);
  };
  if (!isPlainObject(identity) || Object.keys(identity).some((k) => !['collision_policy', 'directory', 'session_ttl_days'].includes(k))) {
    reject('Unknown identity configuration setting.');
  }
  if (!COLLISION_POLICY_NAMES.includes(identity.collision_policy ?? 'separate')) {
    reject('identity.collision_policy must be separate, shared, ask or name.');
  }
  const ttl = identity.session_ttl_days;
  if (ttl !== undefined && !(Number.isFinite(ttl) && ttl >= 0 && ttl <= 3650)) {
    reject('identity.session_ttl_days must be a number of days from 0 (keep all) to 3650.');
  }
  if (identity.directory !== undefined) {
    if (typeof identity.directory === 'string') {
      if (!path.isAbsolute(identity.directory)) {
        reject('identity.directory must be an absolute shared directory.');
      }
    } else {
      if (!isPlainObject(identity.directory) || identity.directory.type !== 'nats') {
        reject('Expected a shared directory or a NATS identity directory.');
      }
      validateNatsConfig(identity.directory);
    }
  }
  for (const entry of Object.values(cfg.registry?.agents ?? {})) {
    const devices = entry.identity_devices;
    if (
      devices !== undefined
      && (
        !Array.isArray(devices)
        || devices.length > 256
        || devices.some((k) => typeof k !== 'string' || !/^[0-9a-f]{64}$/.test(k))
      )
    ) {
      reject('identity_devices must be a list of public device fingerprints.');
    }
  }
}
