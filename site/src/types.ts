export interface HarnessInstall {
  id: string;
  label: string;
  command: string;
  note?: string;
}

export interface PluginCapability {
  kind: string;
  name: string;
  summary: string;
}

export interface QuickstartStep {
  title: string;
  command: string;
}

export interface ReleaseNote {
  version: string;
  date: string;
  summary: string;
}

export interface PluginSiteConfig {
  name: string;
  displayName: string;
  version: string;
  headline: string;
  summary: string;
  marketplace: string;
  marketplaceAlias: string;
  repository: string;
  license: string;
  customDomain?: string;
  harnesses: HarnessInstall[];
  capabilities: PluginCapability[];
  quickstart: QuickstartStep[];
  releases: ReleaseNote[];
}

export interface PluginVersionMeta {
  name: string;
  version: string;
  tag: string;
  commit: string;
  builtAt: string;
  marketplace: string;
  source: string;
}
