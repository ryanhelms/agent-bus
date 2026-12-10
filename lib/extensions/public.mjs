/**
 * Public Backbone Extensions entrypoint (`agent-bus/extensions`).
 *
 * Exposes the BackboneExtension SPI, ExtensionHost facade, extension stores,
 * event-source factories, loop/scrubbing helpers, and built-in extensions.
 */

export {
  BackboneExtension,
  EXTENSION_MODES,
  EXTENSION_CAPABILITY_KEYS,
  checkExtension,
  checkExtensionCapabilities,
  hasVia,
  stampVia,
  scrubEnvelope,
  scrubEvent,
  ExtensionStore,
  EXTENSION_STORE_METHODS,
  checkExtensionStore,
} from './base.mjs';

export {
  ExtensionHost,
  MemoryExtensionStore,
  FileExtensionStore,
  selectNatsBackboneConfig,
  createNatsEventSource,
  createAdapterEventSource,
} from './host.mjs';

export { EXTENSION_TYPES, EXTENSION_REGISTRY, createExtension } from './index.mjs';
export {
  KVExtensionStore,
  EXTENSION_STORE_REGISTRY,
  EXTENSION_STORE_TYPES,
  createExtensionStore,
} from './store-kv.mjs';
export { WiretapExtension } from './wiretap.mjs';
export { SlackExtension } from './slack.mjs';
export { SubprocessExtension, SUBPROCESS_PROTOCOL_VERSION } from './subprocess.mjs';
export { WebhookExtension, WEBHOOK_KINDS, verifyWebhookSignature } from './webhook.mjs';
