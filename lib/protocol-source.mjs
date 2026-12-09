import { BusError } from './errors.mjs';

/**
 * ProtocolSource (GoF Strategy).
 *
 * The contract for a place a protocol is written before it is published (for example,
 * a wiki page). A source turns content that a caller already read into a bundle for the
 * registry. It never fetches anything and never holds a credential.
 *
 * Conformance: test/helpers/protocol-conformance.mjs. To add a source, register its class
 * in PROTOCOL_SOURCE_TYPES in lib/protocol-sources.mjs.
 */
export const SOURCE_ERROR_CODES = Object.freeze(['usage', 'invalid_protocol', 'unsupported_protocol']);

export class ProtocolSource {
  get type() {
    throw new BusError('bad_source', `${this.constructor.name} does not name its type`);
  }

  compile() {
    throw new BusError('bad_source', `${this.constructor.name} does not implement compile`);
  }

  render() {
    throw new BusError('bad_source', `${this.constructor.name} does not implement render`);
  }
}

/** Throws BusError 'bad_source' unless the source itself (not the base class) implements the contract. */
export function checkProtocolSource(source) {
  const who = source?.constructor?.name ?? 'source';
  if (!(source instanceof ProtocolSource)) {
    throw new BusError('bad_source', `${who} does not extend ProtocolSource`);
  }
  const missing = ['compile', 'render'].filter(
    (m) => typeof source[m] !== 'function' || source[m] === ProtocolSource.prototype[m],
  );
  if (missing.length) {
    throw new BusError('bad_source', `${who} does not implement ${missing.join(', ')}`);
  }
  try {
    if (typeof source.type !== 'string' || !source.type) throw new Error('missing type');
  } catch {
    throw new BusError('bad_source', `${who} does not name its type`);
  }
  return source;
}
