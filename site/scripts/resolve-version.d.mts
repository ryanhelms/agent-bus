export interface ResolvedVersionMeta {
  name: string;
  version: string;
  tag: string;
  commit: string;
  builtAt: string;
  marketplace: string;
  source: string;
}

export function resolveVersionMeta(
  siteRoot?: string,
  env?: Record<string, string | undefined>,
): ResolvedVersionMeta;
