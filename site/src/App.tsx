import { useEffect, useMemo, useState } from 'react';
import {
  Badge,
  Button,
  CommandBox,
  DataTable,
  FactList,
  LinkButton,
  StatusBar,
  Surface,
  TabRail,
  TabRailContainer,
  Tag,
  Timeline,
  type DataTableColumn,
  type Fact,
  type StatusBarItem,
  type TimelineItem,
} from '@ryanhelms/ui';
import rawConfig from '../plugin.site.json';
import type { PluginCapability, PluginSiteConfig, PluginVersionMeta } from './types';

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

function getInitialTheme(): 'dark' | 'light' {
  if (typeof document === 'undefined') return 'dark';
  return document.documentElement.dataset.theme === 'light' ? 'light' : 'dark';
}

function formatBuildDate(iso: string): string {
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) return iso;
  return parsed.toISOString().slice(0, 10);
}

export interface AppProps {
  config?: PluginSiteConfig;
  meta?: PluginVersionMeta;
}

export function App({ config = siteConfig, meta }: AppProps = {}) {
  const versionMeta: PluginVersionMeta =
    meta ?? (typeof __PLUGIN_META__ !== 'undefined' ? __PLUGIN_META__ : FALLBACK_META);

  const [theme, setTheme] = useState<'dark' | 'light'>(getInitialTheme);
  const [selectedHarness, setSelectedHarness] = useState<string>(config.harnesses[0]?.id ?? 'claude');

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    document.title = `${config.displayName} ${versionMeta.tag}`;
    try {
      localStorage.setItem('helms-plugin-theme', theme);
    } catch {
      // Ignore private browsing storage restrictions
    }
  }, [theme, config.displayName, versionMeta.tag]);

  const activeHarness =
    config.harnesses.find((h) => h.id === selectedHarness) ?? config.harnesses[0];

  const harnessTabs = useMemo(
    () => config.harnesses.map((h) => ({ id: h.id, label: h.label })),
    [config.harnesses],
  );

  const releaseFacts: Fact[] = useMemo(
    () => [
      { term: 'Version', value: versionMeta.tag, mono: true },
      { term: 'Commit', value: versionMeta.commit, mono: true },
      { term: 'Built', value: formatBuildDate(versionMeta.builtAt), mono: true },
      { term: 'Marketplace', value: config.marketplace, mono: true },
      { term: 'License', value: config.license, mono: true },
      {
        term: 'Version JSON',
        value: (
          <a className="inline-link" href="/version.json">
            /version.json
          </a>
        ),
        mono: true,
      },
    ],
    [versionMeta, config.marketplace, config.license],
  );

  const capabilityColumns: DataTableColumn<PluginCapability>[] = useMemo(
    () => [
      {
        key: 'kind',
        header: 'Type',
        accessor: 'kind',
        sortBy: true,
        width: '120px',
        render: (row) => <Tag tone="brand">{row.kind}</Tag>,
      },
      {
        key: 'name',
        header: 'Component',
        accessor: 'name',
        sortBy: true,
        mono: true,
        width: '260px',
      },
      {
        key: 'summary',
        header: 'Purpose',
        accessor: 'summary',
      },
    ],
    [],
  );

  const timelineItems: TimelineItem[] = useMemo(
    () =>
      config.releases.map((rel, idx) => ({
        id: `rel-${rel.version}`,
        title: `v${rel.version}`,
        timestamp: rel.date,
        body: rel.summary,
        tone: idx === 0 ? 'ok' : 'neutral',
      })),
    [config.releases],
  );

  const statusItems: StatusBarItem[] = useMemo(
    () => [
      { id: 'plugin', label: 'plugin', value: config.name, align: 'start' },
      { id: 'version', label: 'version', value: versionMeta.tag, tone: 'ok', align: 'start' },
      { id: 'commit', label: 'commit', value: versionMeta.commit, align: 'start' },
      { id: 'built', label: 'built', value: formatBuildDate(versionMeta.builtAt), align: 'end' },
      { id: 'theme', label: 'theme', value: theme, align: 'end' },
    ],
    [config.name, versionMeta, theme],
  );

  const versionJsonSample = useMemo(
    () =>
      JSON.stringify(
        {
          name: versionMeta.name,
          version: versionMeta.version,
          tag: versionMeta.tag,
          commit: versionMeta.commit,
          builtAt: versionMeta.builtAt,
          marketplace: versionMeta.marketplace,
        },
        null,
        2,
      ),
    [versionMeta],
  );

  return (
    <>
      <a className="skip-link" href="#main-content">
        Skip to content
      </a>

      <header className="site-header">
        <div className="site-frame header-inner">
          <div className="brand-group">
            <a className="brand-mark" href="/">
              {config.displayName}
            </a>
            <Badge tone="brand" title={`Deployed plugin version (${versionMeta.source})`}>
              {versionMeta.tag}
            </Badge>
          </div>

          <nav className="header-nav" aria-label="Primary">
            <a className="nav-link" href="#capabilities">
              Capabilities
            </a>
            <a className="nav-link" href="#quickstart">
              Quickstart
            </a>
            <a className="nav-link" href="#releases">
              Releases
            </a>
          </nav>

          <div className="header-actions">
            <Button
              type="button"
              size="sm"
              variant="secondary"
              aria-label="Toggle color theme"
              onClick={() => setTheme((prev) => (prev === 'dark' ? 'light' : 'dark'))}
            >
              {theme === 'dark' ? 'Light theme' : 'Dark theme'}
            </Button>
            <LinkButton
              href={config.repository}
              target="_blank"
              size="sm"
              variant="secondary"
              tone="brand"
            >
              GitHub
            </LinkButton>
          </div>
        </div>
      </header>

      <main id="main-content">
        <section className="hero-band" aria-labelledby="hero-heading">
          <div className="site-frame hero-grid">
            <div className="hero-copy">
              <h1 id="hero-heading" className="hero-title">
                {config.headline}
              </h1>
              <p className="hero-lede">{config.summary}</p>

              {activeHarness && (
                <div className="install-panel">
                  <TabRail
                    items={harnessTabs}
                    selectedId={activeHarness.id}
                    onSelect={setSelectedHarness}
                    orientation="horizontal"
                    label="Target harness"
                    idPrefix="install"
                  />
                  <TabRailContainer tabId={activeHarness.id} idPrefix="install">
                    <CommandBox
                      command={activeHarness.command}
                      label={`Install for ${activeHarness.label}`}
                      prompt="$"
                    />
                    {activeHarness.note && <p className="install-note">{activeHarness.note}</p>}
                  </TabRailContainer>
                </div>
              )}

              <div className="hero-actions">
                <LinkButton href="#quickstart" variant="primary" tone="brand" size="lg">
                  Read quickstart
                </LinkButton>
                <LinkButton
                  href={`https://github.com/${config.marketplace}`}
                  target="_blank"
                  variant="secondary"
                  size="lg"
                >
                  Open marketplace
                </LinkButton>
              </div>
            </div>

            <Surface as="aside" depth="flat" padding="md" className="facts-panel" aria-label="Release metadata">
              <h2 className="panel-heading">Deployed build</h2>
              <FactList facts={releaseFacts} dense />
            </Surface>
          </div>
        </section>

        <section id="capabilities" className="content-band" aria-labelledby="capabilities-heading">
          <div className="site-frame band-stack">
            <div className="section-header">
              <h2 id="capabilities-heading" className="section-heading">
                Capabilities
              </h2>
              <p className="section-subhead">
                Components shipped by this plugin.
              </p>
            </div>
            <DataTable
              rows={config.capabilities}
              columns={capabilityColumns}
              rowKey={(row) => `${row.kind}-${row.name}`}
              caption="Plugin capabilities"
            />
          </div>
        </section>

        <section id="quickstart" className="content-band content-band--tinted" aria-labelledby="quickstart-heading">
          <div className="site-frame band-stack">
            <div className="section-header">
              <h2 id="quickstart-heading" className="section-heading">
                Quickstart
              </h2>
              <p className="section-subhead">
                Local setup, rulebook verification, and static bundle commands.
              </p>
            </div>
            <div className="quickstart-list">
              {config.quickstart.map((step, index) => (
                <Surface key={step.title} as="article" depth="flat" padding="md" className="step-card">
                  <h3 className="step-title">
                    {index + 1}. {step.title}
                  </h3>
                  <CommandBox command={step.command} prompt="$" />
                </Surface>
              ))}
            </div>
          </div>
        </section>

        <section id="releases" className="content-band" aria-labelledby="releases-heading">
          <div className="site-frame release-grid">
            <div className="band-stack">
              <div className="section-header">
                <h2 id="releases-heading" className="section-heading">
                  Release ledger
                </h2>
                <p className="section-subhead">
                  Versioned deploys triggered automatically on every push to main.
                </p>
              </div>
              <Timeline items={timelineItems} label="Plugin release history" />
            </div>

            <Surface as="aside" depth="quiet" padding="md" className="facts-panel" aria-label="Version endpoint">
              <h3 className="panel-heading">Live /version.json</h3>
              <p className="install-note">
                Every Cloudflare static deploy publishes its resolved plugin version and commit hash at{' '}
                <a className="inline-link" href="/version.json">
                  /version.json
                </a>
                .
              </p>
              <pre className="json-preview">{versionJsonSample}</pre>
            </Surface>
          </div>
        </section>
      </main>

      <footer className="site-footer">
        <div className="site-frame">
          <StatusBar
            position="inline"
            label="Deployed build status"
            state={{ label: versionMeta.tag, tone: 'ok' }}
            items={statusItems}
          />
          <div className="footer-links">
            <a className="nav-link" href={config.repository} target="_blank" rel="noopener noreferrer">
              Source repository
            </a>
            <a
              className="nav-link"
              href={`https://github.com/${config.marketplace}`}
              target="_blank"
              rel="noopener noreferrer"
            >
              {config.marketplace}
            </a>
            <a className="nav-link" href="/version.json">
              version.json
            </a>
          </div>
        </div>
      </footer>
    </>
  );
}
