/**
 * Public Adapters entrypoint (`agent-bus/adapters`).
 *
 * Exposes the Channel Adapter contract, capability/enrollment validators,
 * fixed registry table, and built-in adapter implementations.
 */

export {
  Adapter,
  CAPABILITY_KEYS,
  ENROLL_METHODS,
  CREDENTIAL_KINDS,
  CREDENTIAL_SCOPES,
  CREDENTIAL_NAME_RE,
  checkCapabilities,
  checkCredentialSpec,
  checkEnrollContract,
} from './base.mjs';

export { ADAPTER_TYPES, ADAPTER_REGISTRY, createAdapter } from './index.mjs';
export { LocalAdapter } from './local.mjs';
export { NatsAdapter } from './nats.mjs';
export { SlackAdapter } from './slack.mjs';
