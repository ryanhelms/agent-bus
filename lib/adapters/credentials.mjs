import { BusError } from '../errors.mjs';

/**
 * Helper for an adapter whose credentials are shared by every agent: read the approver's own copy of
 * each one through `source.get(name)`. Returns { <name>: value } for every credential found, and
 * throws 'credential_missing' (naming the credential and where it is looked up, never a value) when a
 * required one is absent. Per-agent entries are left to `mint`.
 */
export function issueShared(adapterName, spec, source) {
  const credentials = {};
  for (const c of spec) {
    if (c.scope !== 'shared') continue;
    const value = source.get(c.name);
    if (value) credentials[c.name] = value;
    else if (c.required) throw new BusError('credential_missing', `${adapterName}: the approver has no value for ${c.name}: set ${c.env} in the environment, or keep it in the credential store as ${adapterName}/${c.name}`);
  }
  return credentials;
}

/** Keep only `keys` of `config` whose value is a string, a number or a plain object of strings. */
export function pick(config, keys) {
  const out = {};
  for (const k of keys) {
    const v = config?.[k];
    if (typeof v === 'string' || typeof v === 'number') out[k] = v;
    else if (v && typeof v === 'object' && !Array.isArray(v) && Object.values(v).every((x) => typeof x === 'string')) out[k] = { ...v };
  }
  return out;
}
