import { useEffect, useState } from 'preact/hooks';
import { activePausedAdapters, extensionAttentionCount } from './domain/selectors';
import type { NavTab, ThemePreference } from './domain/types';
import { CommandPalette, type PaletteItem } from './organisms/CommandPalette';
import { KillSwitchBanner } from './organisms/KillSwitchBanner';
import { TopBar } from './organisms/TopBar';
import { EnrollmentPage } from './pages/EnrollmentPage';
import { ExtensionsPage } from './pages/ExtensionsPage';
import { HealthPage } from './pages/HealthPage';
import { PeersPage } from './pages/PeersPage';
import { ProtocolPage } from './pages/ProtocolPage';
import { RecordsPage } from './pages/RecordsPage';
import { TracePage } from './pages/TracePage';
import {
  actingOperatorSignal,
  applyTheme,
  connectionSignal,
  modeSignal,
  navigate,
  navigateTab,
  navigateTrace,
  paletteOpenSignal,
  railOpenSignal,
  routeSignal,
  runOperatorAction,
  snapshotSignal,
  startStoreLifecycle,
} from './state/store';
import { ConsoleShell } from './templates/ConsoleShell';

const NAV_LABELS: readonly { readonly tab: NavTab; readonly label: string }[] = [
  { tab: 'trace', label: 'Trace' },
  { tab: 'peers', label: 'Peers' },
  { tab: 'records', label: 'Records' },
  { tab: 'protocol', label: 'Protocol' },
  { tab: 'extensions', label: 'Extensions' },
  { tab: 'enrollment', label: 'Enrollment' },
  { tab: 'health', label: 'Health' },
];

export function App() {
  const [resuming, setResuming] = useState(false);

  useEffect(() => startStoreLifecycle(), []);

  const snap = snapshotSignal.value;
  const route = routeSignal.value;
  const conn = connectionSignal.value;
  const mode = modeSignal.value;
  const operator = actingOperatorSignal.value;
  const railOpen = railOpenSignal.value;
  const paletteOpen = paletteOpenSignal.value;

  const pausedAdapters = activePausedAdapters(snap?.adapters ?? []);
  const extAttentionCount = extensionAttentionCount(snap);
  const pendingEnrollCount = snap?.enrollment.pending.length ?? 0;

  const paletteItems: PaletteItem[] = [
    ...NAV_LABELS.map((item) => ({
      id: `view:${item.tab}`,
      label: item.label,
      group: 'View',
      onSelect: () => navigateTab(item.tab),
    })),
    ...(snap?.rooms ?? []).map((room) => ({
      id: `room:${room.name}`,
      label: `#${room.name}`,
      group: room.state === 'archived' ? 'Archived room' : 'Room',
      keywords: room.purpose ?? '',
      onSelect: () => navigateTrace({ kind: 'room', name: room.name }),
    })),
    ...(snap?.envelopes ?? []).slice(-40).reverse().map((env) => ({
      id: `env:${env.id}`,
      label: `${env.marker} ${env.subject || env.id.slice(0, 8)}`,
      group: 'Envelope',
      keywords: `${env.id} ${env.from} ${env.room ?? ''}`,
      onSelect: () =>
        navigate({
          tab: 'trace',
          trace: env.room ? { kind: 'room', name: env.room } : { kind: 'inbox' },
          selection: { kind: 'env', id: env.id },
        }),
    })),
    ...(['system', 'dark', 'light'] as readonly ThemePreference[]).map((pref) => ({
      id: `theme:${pref}`,
      label: `Theme: ${pref}`,
      group: 'Appearance',
      onSelect: () => applyTheme(pref),
    })),
  ];

  let pageNode;
  switch (route.tab) {
    case 'peers':
      pageNode = <PeersPage />;
      break;
    case 'records':
      pageNode = <RecordsPage />;
      break;
    case 'protocol':
      pageNode = <ProtocolPage />;
      break;
    case 'extensions':
      pageNode = <ExtensionsPage />;
      break;
    case 'enrollment':
      pageNode = <EnrollmentPage />;
      break;
    case 'health':
      pageNode = <HealthPage />;
      break;
    case 'trace':
    default:
      pageNode = <TracePage />;
      break;
  }

  return (
    <ConsoleShell
      topBar={
        <TopBar
          activeTab={route.tab}
          connection={conn}
          mode={mode}
          actingOperator={operator}
          extensionAttentionCount={extAttentionCount}
          pendingEnrollCount={pendingEnrollCount}
          showRailToggle={route.tab === 'trace'}
          railOpen={railOpen}
          onSelectTab={navigateTab}
          onToggleRail={() => {
            railOpenSignal.value = !railOpenSignal.value;
          }}
        />
      }
      banner={
        <KillSwitchBanner
          pausedAdapters={pausedAdapters}
          mode={mode}
          busy={resuming}
          onResume={(adapter) => {
            setResuming(true);
            void runOperatorAction('adapter_resume', { adapter }).finally(() => setResuming(false));
          }}
        />
      }
      palette={
        <CommandPalette
          open={paletteOpen}
          items={paletteItems}
          onClose={() => {
            paletteOpenSignal.value = false;
          }}
        />
      }
    >
      {pageNode}
    </ConsoleShell>
  );
}
