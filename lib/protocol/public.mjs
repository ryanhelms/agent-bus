/**
 * Public Protocol Governance entrypoint (`agent-bus/protocol`).
 *
 * Exposes ProtocolStore & ProtocolSource SPIs, fixed registries, bundle
 * validation/enforcement, markdown codec utilities, and runtime wiring.
 */

export {
  ProtocolStore,
  STORE_METHODS,
  PROTOCOL_KEY,
  PROTOCOL_RECORD_LIMIT,
  checkProtocolKey,
  protocolRecordBytes,
  checkProtocolStore,
} from '../protocol-store.mjs';

export {
  FileProtocolStore,
  NatsProtocolStore,
  PROTOCOL_STORE_TYPES,
  PROTOCOL_STORE_REGISTRY,
  createProtocolStore,
  initSharedProtocolDirectory,
} from '../protocol-storage.mjs';

export {
  ProtocolSource,
  SOURCE_ERROR_CODES,
  checkProtocolSource,
} from '../protocol-source.mjs';

export {
  PROTOCOL_SOURCE_TYPES,
  PROTOCOL_SOURCE_REGISTRY,
  MarkdownProtocolSource,
  DEFAULT_SOURCE,
  createProtocolSource,
} from '../protocol-sources.mjs';

export { ConfluenceProtocolSource } from '../protocol-confluence.mjs';

export {
  INSTRUCTION_LIMIT,
  RULE_KEYS,
  normalizeBundleSource,
  extractProtocolYamlOrJson,
  parseProtocolMarkdown,
  verifyProtocolMarkdownRoundTrip,
  renderProtocolMarkdown,
} from '../protocol-markdown.mjs';

export {
  builtinProtocol,
  protocolCapabilities,
  bootstrapMarkers,
  validateBundle,
  validateProtocolFields,
  enforceBundle,
  checkCapabilities,
} from '../protocol-bundle.mjs';

export { protocolRuntime } from '../protocol-runtime.mjs';
