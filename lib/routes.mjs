/**
 * The adapters an agent sends and reads on. The local config's `routes` is the default. A signed protocol revision
 * may name other routes (`bundle.routes`), but only from adapters this machine's own trusted config defines, with
 * the credentials the user already set up there. A revision naming no adapter configured here changes nothing, and
 * the `unmet` list says why.
 */
export function effectiveRoutes(config, bundleRoutes) {
  if (!bundleRoutes) return { routes: config.routes, source: 'config', missing: [], unmet: false };
  const present = bundleRoutes.filter(name => config.adapters[name]);
  const missing = bundleRoutes.filter(name => !config.adapters[name]);
  if (!present.length) return { routes: config.routes, source: 'config', missing, unmet: true };
  return { routes: present, source: 'protocol', missing, unmet: false };
}
