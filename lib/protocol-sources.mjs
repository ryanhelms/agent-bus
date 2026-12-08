import {BusError} from './errors.mjs';
import {checkProtocolSource} from './protocol-source.mjs';
import {ConfluenceProtocolSource} from './protocol-confluence.mjs';

/** The sources `protocol compile --source` can name. A fixed table on purpose, as for adapters and stores. */
export const PROTOCOL_SOURCE_TYPES={
  confluence:()=>new ConfluenceProtocolSource(),
};

export const DEFAULT_SOURCE='confluence';

export function createProtocolSource(type=DEFAULT_SOURCE) {
  const make=Object.hasOwn(PROTOCOL_SOURCE_TYPES,type)?PROTOCOL_SOURCE_TYPES[type]:undefined;
  if(!make) throw new BusError('usage','Unknown protocol source "'+type+'" (known: '+Object.keys(PROTOCOL_SOURCE_TYPES).join(', ')+')');
  return checkProtocolSource(make());
}
