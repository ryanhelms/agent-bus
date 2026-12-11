import { IconButton } from '../atoms/IconButton';
import type { ConnectionState, NavTab, OperatorAttribution, UiMode } from '../domain/types';
import { TabStrip, type TabDef } from '../molecules/TabStrip';

export interface TopBarProps {
  readonly activeTab: NavTab;
  readonly connection: ConnectionState;
  readonly mode: UiMode;
  readonly actingOperator: OperatorAttribution | null;
  readonly extensionAttentionCount: number;
  readonly pendingEnrollCount: number;
  readonly showRailToggle: boolean;
  readonly railOpen: boolean;
  readonly onSelectTab: (tab: NavTab) => void;
  readonly onToggleRail: () => void;
}

export function TopBar({
  activeTab,
  connection,
  mode,
  actingOperator,
  extensionAttentionCount,
  pendingEnrollCount,
  showRailToggle,
  railOpen,
  onSelectTab,
  onToggleRail,
}: TopBarProps) {
  const tabs: readonly TabDef<NavTab>[] = [
    { id: 'trace', label: 'Trace' },
    { id: 'peers', label: 'Peers' },
    { id: 'records', label: 'Records' },
    { id: 'protocol', label: 'Protocol' },
    {
      id: 'extensions',
      label: 'Extensions',
      ...(extensionAttentionCount > 0 ? { count: extensionAttentionCount, countTone: 'bad' as const } : {}),
    },
    {
      id: 'enrollment',
      label: 'Enrollment',
      ...(pendingEnrollCount > 0 ? { count: pendingEnrollCount, countTone: 'warn' as const } : {}),
    },
    { id: 'health', label: 'Health' },
  ];

  let statusText = 'Connected';
  let statusCls = 'topbar__status';
  if (connection.status === 'connecting') {
    statusText = 'Connecting';
  } else if (connection.status === 'reconnecting') {
    statusText = `Reconnecting, attempt ${connection.attempt}`;
    statusCls = 'topbar__status topbar__status--warn';
  } else if (connection.status === 'disconnected') {
    statusText = connection.reason ? `Disconnected: ${connection.reason}` : 'Disconnected';
    statusCls = 'topbar__status topbar__status--bad';
  }

  const modeText = mode === 'operator' && actingOperator ? `Operator @${actingOperator.handle}` : 'Read only';
  const modeCls = mode === 'operator' ? 'topbar__mode topbar__mode--operator' : 'topbar__mode';

  return (
    <header className="topbar">
      <div className="topbar__left">
        {showRailToggle ? (
          <IconButton
            icon="menu"
            label={railOpen ? 'Close rooms rail' : 'Open rooms rail'}
            className="topbar__menu-btn"
            aria-expanded={railOpen ? 'true' : 'false'}
            onClick={onToggleRail}
          />
        ) : null}
        <a
          className="topbar__wordmark"
          href="#/trace"
          onClick={(e) => {
            e.preventDefault();
            onSelectTab('trace');
          }}
        >
          Agent Bus
        </a>
        <TabStrip label="Primary views" tabs={tabs} activeId={activeTab} onSelect={onSelectTab} />
      </div>

      <div className="topbar__right">
        <span className={statusCls} role="status" aria-live="polite">
          {statusText}
        </span>
        <span className={modeCls}>{modeText}</span>
      </div>
    </header>
  );
}
