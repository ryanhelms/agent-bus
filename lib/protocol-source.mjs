import {BusError} from './errors.mjs';

/**
 * The contract for a place a protocol is written before it is published (a wiki page, for
 * example). A source turns content that a caller already read into a bundle for the registry.
 * It never fetches anything and never holds a credential: the caller reads the page with its
 * own access and passes the text in. Publishing stays a separate, signed step.
 *
 *   compile({address, id, version, title, content, bundleId})
 *     address   where the content lives, as the person gave it (a URL)
 *     id        the source's own identifier, when the address does not carry one
 *     version   the source's version number of that content
 *     title     the title the source shows for it
 *     content   the text read from the source
 *     bundleId  an explicit bundle ID (optional)
 *   returns {bundle, digest, ...} where bundle passes validateBundle and records where it
 *   came from in bundle.source. It throws BusError 'usage' for a bad request and
 *   'invalid_protocol' for content that cannot become a bundle.
 *
 *   render(head)
 *     head      the active revision as the registry returns it: {bundle, revision, sequence, digest, actor, at}
 *   returns {markdown, revision, sequence, digest, title, bytes}: a page that compile() reads back into the
 *   same bundle (apart from `source`), so a copy kept in the source can be restored. It throws 'invalid_protocol'
 *   when the bundle's text would not survive that.
 *
 * A bundle's `source` field is the page reference that validateBundle accepts
 * ({page_id, page_version, title}). A source that cannot express its provenance that way
 * needs that schema widened first, as a signed-protocol change.
 *
 * Conformance: lib/protocol-conformance.mjs. To add a source, add its class to
 * PROTOCOL_SOURCE_TYPES in protocol-sources.mjs.
 */

export const SOURCE_ERROR_CODES=Object.freeze(['usage','invalid_protocol','unsupported_protocol']);

export class ProtocolSource {
  /** The name this source has in `protocol compile --source`. */
  get type() {throw new BusError('bad_source',this.constructor.name+' does not name its type');}
  compile() {throw new BusError('bad_source',this.constructor.name+' does not implement compile');}
  render() {throw new BusError('bad_source',this.constructor.name+' does not implement render');}
}

/** Throws BusError 'bad_source' unless the source itself (not the base class) implements the contract. Returns it. */
export function checkProtocolSource(source) {
  const who=source?.constructor?.name??'source';
  if(!(source instanceof ProtocolSource)) throw new BusError('bad_source',who+' does not extend ProtocolSource');
  const missing=['compile','render'].filter(m=>typeof source[m]!=='function' || source[m]===ProtocolSource.prototype[m]);
  if(missing.length) throw new BusError('bad_source',who+' does not implement '+missing.join(', '));
  try {
    if(typeof source.type!=='string' || !source.type) throw 0;
  } catch {throw new BusError('bad_source',who+' does not name its type');}
  return source;
}
