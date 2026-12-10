import { useEffect, useState } from 'preact/hooks';
import { Badge } from '../atoms/Badge';
import { Mono } from '../atoms/Mono';
import type { ExtensionRecord, ExtensionState } from '../domain/types';
import { DataTable, type TableColumn } from '../molecules/DataTable';
import { FilterBar, type FilterDef } from '../molecules/FilterBar';
import { StatusBadge, type StatusTone } from '../molecules/StatusBadge';
import { ViewHeader } from '../molecules/ViewHeader';
import { ExtensionDetail } from '../organisms/ExtensionDetail';
import { Inspector } from '../organisms/Inspector';
import {
  extensionDetailSignal,
  loadErrorSignal,
  loadExtensionDetail,
  loadStatusSignal,
  modeSignal,
  refreshSnapshot,
  routeSignal,
  runOperatorAction,
  selectItem,
  setQueryParam,
  snapshotSignal,
} from '../state/store';
import { TableViewTemplate } from '../templates/TableViewTemplate';

const EXT_TONES: Readonly<Record<ExtensionState, StatusTone>> = {
  running: 'plain',
  paused: 'warn',
  failing: 'bad',
  idle: 'plain',
};

const EXT_COLUMNS: readonly TableColumn<ExtensionRecord>[] = [
  { key: 'name', header: 'Name', render: (e) => <Mono value={e.name} ellipsis /> },
  { key: 'type', header: 'Type', render: (e) => e.type },
  { key: 'mode', header: 'Mode', render: (e) => e.mode },
  {
    key: 'state',
    header: 'State',
    render: (e) => <StatusBadge<ExtensionState> value={e.state} tones={EXT_TONES} />,
  },
  { key: 'checkpoint', header: 'Checkpoint', render: (e) => <Mono value={String(e.checkpoint)} /> },
  { key: 'lag', header: 'Lag', render: (e) => <Mono value={String(e.lag)} /> },
  {
    key: 'dlq',
    header: 'DLQ',
    render: (e) =>
      e.dlqCount > 0 ? <Badge tone="bad">{e.dlqCount}</Badge> : <Mono value="0" />,
  },
];

export function ExtensionsPage() {
  const snap = snapshotSignal.value;
  const status = loadStatusSignal.value;
  const error = loadErrorSignal.value;
  const route = routeSignal.value;
  const mode = modeSignal.value;
  const detailState = extensionDetailSignal.value;
  const [busy, setBusy] = useState(false);

  const stateFilter = route.params['state'] ?? '';
  const allExtensions = snap?.extensions ?? [];
  const filtered = stateFilter ? allExtensions.filter((e) => e.state === stateFilter) : allExtensions;

  const sel = route.selection;
  const selectedExt =
    sel?.kind === 'extension'
      ? allExtensions.find((e) => e.name === sel.name) ?? null
      : null;

  useEffect(() => {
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
        { value: 'running', label: 'Running' },
        { value: 'paused', label: 'Paused' },
        { value: 'failing', label: 'Failing' },
      ],
    },
  ];

  return (
    <TableViewTemplate
      header={<ViewHeader title="Extensions" subtitle="Backbone bridges, wiretaps, checkpoints, and dead-letter queues" />}
      filters={<FilterBar filters={filters} onChange={(k, v) => setQueryParam(k, v)} />}
      content={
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
      }
      inspector={
        selectedExt ? (
          <Inspector title={selectedExt.name} onClose={() => selectItem(null)}>
            <ExtensionDetail
              extension={selectedExt}
              detailStatus={detailState.status}
              detail={detailState.data}
              detailError={detailState.error}
              mode={mode}
              busy={busy}
              onRetry={() => void loadExtensionDetail(selectedExt.name)}
              onPause={(name) => {
                setBusy(true);
                void runOperatorAction('extension_pause', { name }).finally(() => setBusy(false));
              }}
              onResume={(name) => {
                setBusy(true);
                void runOperatorAction('extension_resume', { name }).finally(() => setBusy(false));
              }}
            />
          </Inspector>
        ) : null
      }
    />
  );
}
