import { useEffect, useState } from 'preact/hooks';
import { Badge } from '../atoms/Badge';
import { Mono } from '../atoms/Mono';
import { EmptyCell } from '../atoms/Primitives';
import { Time } from '../atoms/Time';
import { extensionMatchesFilter } from '../domain/selectors';
import type { ExtensionRecord, ExtensionState, SupervisorNodeRecord } from '../domain/types';
import { DataTable, type TableColumn } from '../molecules/DataTable';
import { Disclosure } from '../molecules/Disclosure';
import { FilterBar, type FilterDef } from '../molecules/FilterBar';
import { StatusBadge, type StatusTone } from '../molecules/StatusBadge';
import { ViewHeader } from '../molecules/ViewHeader';
import { ExtensionDetail } from '../organisms/ExtensionDetail';
import { Inspector } from '../organisms/Inspector';
import {
  extensionDetailSignal,
  extensionLogsSignal,
  loadErrorSignal,
  loadExtensionDetail,
  loadExtensionLogs,
  loadStatusSignal,
  modeSignal,
  refreshSnapshot,
  resetExtensionLogs,
  routeSignal,
  runOperatorAction,
  selectItem,
  setQueryParam,
  snapshotSignal,
} from '../state/store';
import { TableViewTemplate } from '../templates/TableViewTemplate';

const EXT_TONES: Readonly<Record<ExtensionState, StatusTone>> = {
  discovered: 'plain',
  hydrating: 'plain',
  verifying: 'plain',
  starting: 'plain',
  handshaking: 'plain',
  ready: 'plain',
  draining: 'plain',
  running: 'plain',
  idle: 'plain',
  stopped: 'muted',
  paused: 'warn',
  degraded: 'warn',
  backoff: 'warn',
  quarantined: 'bad',
  unsupported: 'bad',
  failing: 'bad',
};

const EXT_COLUMNS: readonly TableColumn<ExtensionRecord>[] = [
  { key: 'name', header: 'Name', render: (e) => <Mono value={e.name} ellipsis /> },
  { key: 'runtime', header: 'Runtime', render: (e) => e.runtime ?? e.type },
  { key: 'mode', header: 'Mode', render: (e) => e.mode },
  {
    key: 'state',
    header: 'State',
    render: (e) => <StatusBadge<ExtensionState> value={e.state} tones={EXT_TONES} />,
  },
  { key: 'checkpoint', header: 'Checkpoint', render: (e) => <Mono value={String(e.checkpoint)} /> },
  {
    key: 'lag',
    header: 'Lag',
    render: (e) => (e.lag !== null ? <Mono value={String(e.lag)} /> : <EmptyCell />),
    hasValue: (e) => e.lag !== null,
  },
  {
    key: 'dlq',
    header: 'DLQ',
    render: (e) =>
      e.dlqCount > 0 ? <Badge tone="bad">{e.dlqCount}</Badge> : <Mono value="0" />,
  },
];

const SUPERVISOR_COLUMNS: readonly TableColumn<SupervisorNodeRecord>[] = [
  { key: 'supervisor', header: 'Supervisor', render: (n) => <Mono value={n.supervisorId} ellipsis /> },
  { key: 'version', header: 'Version', render: (n) => (n.version ? <Mono value={n.version} /> : <EmptyCell />) },
  {
    key: 'runtimes',
    header: 'Runtimes',
    render: (n) => (n.runtimes.length > 0 ? n.runtimes.join(', ') : <EmptyCell />),
  },
  {
    key: 'leases',
    header: 'Leases',
    render: (n) => (n.activeLeases.length > 0 ? <Mono value={n.activeLeases.join(', ')} /> : <EmptyCell />),
  },
  {
    key: 'updated',
    header: 'Updated',
    render: (n) => <Time iso={n.updatedAt} emptyCell />,
    hasValue: (n) => Boolean(n.updatedAt),
  },
];

export function ExtensionsPage() {
  const snap = snapshotSignal.value;
  const status = loadStatusSignal.value;
  const error = loadErrorSignal.value;
  const route = routeSignal.value;
  const mode = modeSignal.value;
  const detailState = extensionDetailSignal.value;
  const logsState = extensionLogsSignal.value;
  const [busy, setBusy] = useState(false);

  const stateFilter = route.params['state'] ?? '';
  const allExtensions = snap?.extensions ?? [];
  const supervisors = snap?.supervisors ?? [];
  const filtered = allExtensions.filter((e) => extensionMatchesFilter(e, stateFilter));

  const sel = route.selection;
  const selectedExt =
    sel?.kind === 'extension'
      ? allExtensions.find((e) => e.name === sel.name) ?? null
      : null;

  useEffect(() => {
    resetExtensionLogs();
    if (selectedExt) {
      void loadExtensionDetail(selectedExt.name);
    }
  }, [selectedExt?.name]);

  const filters: readonly FilterDef<'state'>[] = [
    {
      key: 'state',
      label: 'State',
      value: stateFilter,
      options: [
        { value: '', label: 'All states' },
        { value: 'attention', label: 'Needs attention' },
        { value: 'paused', label: 'Paused or stopped' },
        { value: 'ready', label: 'Ready' },
      ],
    },
  ];

  const runExtAction = (action: string, name: string): void => {
    setBusy(true);
    void runOperatorAction(action, { name })
      .then((ok) => {
        if (ok) void loadExtensionDetail(name);
      })
      .finally(() => setBusy(false));
  };

  return (
    <TableViewTemplate
      header={<ViewHeader title="Extensions" subtitle="Backbone bridges, wiretaps, checkpoints, and dead-letter queues" />}
      filters={<FilterBar filters={filters} onChange={(k, v) => setQueryParam(k, v)} />}
      content={
        <div>
          <DataTable
            columns={EXT_COLUMNS}
            rows={filtered}
            getKey={(e) => e.name}
            status={status}
            error={error}
            selectedKey={selectedExt?.name ?? null}
            onSelect={(e) => selectItem({ kind: 'extension', name: e.name })}
            onRetry={() => void refreshSnapshot()}
            empty={{
              title: 'No backbone extensions configured',
              description: 'Configured bridges and wiretaps report checkpoints and DLQ depth here.',
              command: 'agent-bus extension list',
            }}
          />
          {supervisors.length > 0 ? (
            <section className="page-section page-section--disclosure">
              <Disclosure summary={`Supervisors (${supervisors.length})`}>
                <DataTable
                  columns={SUPERVISOR_COLUMNS}
                  rows={supervisors}
                  getKey={(n) => n.supervisorId}
                  fit
                  empty={{ title: 'No active supervisors', description: '' }}
                />
              </Disclosure>
            </section>
          ) : null}
        </div>
      }
      inspector={
        selectedExt ? (
          <Inspector title={selectedExt.name} onClose={() => selectItem(null)}>
            <ExtensionDetail
              key={selectedExt.name}
              extension={selectedExt}
              supervisorCount={supervisors.length}
              detailStatus={detailState.status}
              detail={detailState.data}
              detailError={detailState.error}
              logsState={logsState}
              mode={mode}
              busy={busy}
              onRetry={() => void loadExtensionDetail(selectedExt.name)}
              onLoadLogs={(name) => void loadExtensionLogs(name)}
              onPause={(name) => runExtAction('extension_pause', name)}
              onResume={(name) => runExtAction('extension_resume', name)}
              onRestart={(name) => runExtAction('extension_restart', name)}
              onUnquarantine={(name) => runExtAction('extension_unquarantine', name)}
            />
          </Inspector>
        ) : null
      }
    />
  );
}
