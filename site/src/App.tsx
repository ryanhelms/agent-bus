import { useEffect, useState } from 'react';
import { PluginSiteTemplate } from '@ryanhelms/ui';
import {
  DocsBrowser,
  DocsSearchModal,
  useDocsRouter,
  type DocsVirtualModule,
} from '@ryanhelms/docs';
import docsBundle from 'virtual:plugin-docs';
import rawConfig from '../plugin.site.json';
import type { PluginSiteConfig, PluginVersionMeta } from './types';

const siteConfig = rawConfig as PluginSiteConfig;

const FALLBACK_META: PluginVersionMeta = {
  name: siteConfig.name,
  version: siteConfig.version,
  tag: `v${siteConfig.version}`,
  commit: 'dev',
  builtAt: '2026-12-10T00:00:00Z',
  marketplace: siteConfig.marketplace,
  source: 'plugin.site.json',
};

export interface AppProps {
  config?: PluginSiteConfig;
  meta?: PluginVersionMeta;
  docs?: DocsVirtualModule;
}

export function App({ config = siteConfig, meta, docs = docsBundle }: AppProps = {}) {
  const versionMeta: PluginVersionMeta =
    meta ?? (typeof __PLUGIN_META__ !== 'undefined' ? __PLUGIN_META__ : FALLBACK_META);

  const { route, isDocs, navigate } = useDocsRouter();
  const [searchOpen, setSearchOpen] = useState(false);

  // Support Cmd/Ctrl+K search shortcut even while browsing the landing page
  useEffect(() => {
    if (isDocs) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setSearchOpen(true);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isDocs]);

  const hasDocs = docs.manifest.conceptCount > 0;

  return (
    <>
      <PluginSiteTemplate
        config={config}
        meta={versionMeta}
        hasDocs={hasDocs}
        docsConceptCount={docs.manifest.conceptCount}
        isDocsView={isDocs}
        onNavigate={navigate}
        onSearchClick={hasDocs ? () => setSearchOpen(true) : undefined}
        extraNavLinks={[{ label: 'Marketplace', href: '/marketplace', reload: true }]}
        extraFooterLinks={[
          { label: 'Extension Marketplace', href: '/marketplace', reload: true },
          { label: 'Signed Extension Index', href: '/marketplace/index.json', reload: true },
        ]}
        heroExtraAction={{ label: 'Extension Marketplace', href: '/marketplace' }}
        docsView={
          <DocsBrowser
            manifest={docs.manifest}
            route={route}
            onNavigate={navigate}
            inlineConcepts={docs.inlineConcepts}
            initialSearchIndex={docs.searchIndex}
            searchOpen={searchOpen}
            onSearchOpenChange={setSearchOpen}
          />
        }
      />
      {!isDocs && hasDocs && (
        <DocsSearchModal
          open={searchOpen}
          onClose={() => setSearchOpen(false)}
          manifest={docs.manifest}
          initialSearchIndex={docs.searchIndex}
          onNavigate={navigate}
        />
      )}
    </>
  );
}
