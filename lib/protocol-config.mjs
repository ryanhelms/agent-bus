import path from 'node:path';
import { BusError } from './errors.mjs';
import { isPlainObject } from './util.mjs';
import { AGENT_RE } from './envelope.mjs';
import { validateNatsConfig } from './nats-client.mjs';
import { PROTOCOL_STORE_REGISTRY } from './protocol-storage.mjs';

export function validateProtocolConfig(config) {
  if (config.protocol === undefined) return;
  const spec = config.protocol;
  const fail = (msg) => {
    throw new BusError('bad_config', msg);
  };
  if (!isPlainObject(spec) || Object.keys(spec).some((k) => !['registry', 'publishers', 'public_key_file', 'signing_key_file'].includes(k))) {
    fail('Unknown protocol configuration setting.');
  }
  for (const k of ['public_key_file', 'signing_key_file']) {
    if (spec[k] !== undefined && (typeof spec[k] !== 'string' || !path.isAbsolute(spec[k]))) {
      fail(`Use an absolute path for protocol.${k}.`);
    }
  }
  if (
    spec.publishers !== undefined
    && (
      !Array.isArray(spec.publishers)
      || spec.publishers.length > 1024
      || spec.publishers.some((x) => typeof x !== 'string' || !AGENT_RE.test(x))
      || new Set(spec.publishers).size !== spec.publishers.length
    )
  ) {
    fail('protocol.publishers must list distinct principal names.');
  }
  const registry = spec.registry ?? {};
  const registryType = registry.type ?? 'filesystem';
  if (!isPlainObject(registry) || !PROTOCOL_STORE_REGISTRY.has(registryType)) {
    fail('Use a filesystem, nats, or memory protocol registry.');
  }
  if (registry.id !== undefined && (typeof registry.id !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(registry.id))) {
    fail('Invalid protocol registry ID.');
  }
  if (registryType === 'nats') {
    validateNatsConfig(registry);
    if (registry.bucket !== undefined && (typeof registry.bucket !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(registry.bucket))) {
      fail('Invalid protocol registry bucket.');
    }
    if (registry.directory !== undefined) fail('A NATS protocol registry uses a bucket.');
  } else if (registryType === 'memory') {
    if (Object.keys(registry).some((k) => !['type', 'id'].includes(k))) {
      fail('A memory protocol registry only accepts type and id.');
    }
  } else if (
    Object.keys(registry).some((k) => !['type', 'id', 'directory'].includes(k))
    || (registry.directory !== undefined && (typeof registry.directory !== 'string' || !path.isAbsolute(registry.directory)))
  ) {
    fail('A filesystem protocol registry uses an absolute directory.');
  }
  if ((registry.directory || registryType === 'nats') && !spec.public_key_file) {
    fail('Configure the trusted public_key_file for a shared protocol registry.');
  }
}
