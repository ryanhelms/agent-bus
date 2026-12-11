import { Mono } from '../atoms/Mono';
import { EmptyCell } from '../atoms/Primitives';
import { Time } from '../atoms/Time';
import { resolveActors } from '../domain/selectors';
import type { BusRecordItem, RecordState } from '../domain/types';
import { ActorName } from '../molecules/ActorName';
import { CopyField } from '../molecules/CopyField';
import { DataTable, type TableColumn } from '../molecules/DataTable';
import { FilterBar, type FilterDef } from '../molecules/FilterBar';
import { KeyValueList, type KeyValueItem } from '../molecules/KeyValueList';
import { StatusBadge, type StatusTone } from '../molecules/StatusBadge';
import { ViewHeader } from '../molecules/ViewHeader';
import { Inspector } from '../organisms/Inspector';
import {
  loadErrorSignal,
  loadStatusSignal,
  refreshSnapshot,
  routeSignal,
  selectItem,
  setQueryParam,
  snapshotSignal,
} from '../state/store';
import { TableViewTemplate } from '../templates/TableViewTemplate';

const RECORD_TONES: Readonly<Record<RecordState, StatusTone>> = {
  pending: 'plain',
  claimed: 'plain',
  done: 'plain',
  failed: 'bad',
  skipped: 'warn',
};

export function RecordsPage() {
  const snap = snapshotSignal.value;
  const status = loadStatusSignal.value;
  const error = loadErrorSignal.value;
  const route = routeSignal.value;

  const stateFilter = route.params['state'] ?? '';
  const allRecords = snap?.records ?? [];
  const identities = snap?.identities ?? [];
  const filtered = stateFilter ? allRecords.filter((r) => r.state === stateFilter) : allRecords;

  // Resolve claimed_by and from addresses through shared resolveActors helper
  const recordActors = resolveActors(
    [
      ...filtered.flatMap((r) => (r.claimedBy ? [r.claimedBy] : [])),
      ...filtered.flatMap((r) => (r.from ? [r.from] : [])),
    ],
    identities,
  );

  const columns: readonly TableColumn<BusRecordItem>[] = [
    { key: 'subject', header: 'Subject', render: (r) => r.subject || r.marker },
    { key: 'marker', header: 'Marker', render: (r) => <Mono value={r.marker} className="mono--nowrap" /> },
    {
      key: 'target',
      header: 'Target',
      render: (r) => (r.targetIssue ? <Mono value={r.targetIssue} /> : <EmptyCell />),
      hasValue: (r) => Boolean(r.targetIssue),
    },
    {
      key: 'state',
      header: 'State',
      render: (r) => <StatusBadge<RecordState> value={r.state} tones={RECORD_TONES} />,
    },
    {
      key: 'claimedBy',
      header: 'Claimed by',
      render: (r) => {
        if (!r.claimedBy) return <EmptyCell />;
        const resolved = recordActors.get(r.claimedBy);
        return (
          <ActorName
            displayName={resolved?.displayName ?? r.claimedBy}
            actorKind={resolved?.actorKind ?? 'agent'}
            operator={resolved?.operator ?? null}
            addressTitle={r.claimedBy}
          />
        );
      },
      hasValue: (r) => Boolean(r.claimedBy),
    },
    {
      key: 'leaseUntil',
      header: 'Lease until',
      render: (r) => <Time iso={r.leaseUntil} emptyCell />,
      hasValue: (r) => Boolean(r.leaseUntil),
    },
    {
      key: 'updated',
      header: 'Updated',
      render: (r) => <Time iso={r.updatedAt} emptyCell />,
      hasValue: (r) => Boolean(r.updatedAt),
    },
  ];

  const filters: readonly FilterDef<'state'>[] = [
    {
      key: 'state',
      label: 'State',
      value: stateFilter,
      options: [
        { value: '', label: 'All states' },
        { value: 'pending', label: 'Pending' },
        { value: 'claimed', label: 'Claimed' },
        { value: 'done', label: 'Done' },
        { value: 'failed', label: 'Failed' },
        { value: 'skipped', label: 'Skipped' },
      ],
    },
  ];

  const sel = route.selection;
  const selected =
    sel?.kind === 'record'
      ? allRecords.find((r) => r.id === sel.id) ?? null
      : null;

  const selectedFrom = selected?.from ? recordActors.get(selected.from) : null;

  const detailItems: KeyValueItem[] = selected
    ? [
        { term: 'Id', value: <CopyField value={selected.id} label="Copy record id" truncate={16} /> },
        {
          term: 'From',
          value: selected.from ? (
            <ActorName
              displayName={selectedFrom?.displayName ?? selected.from}
              actorKind={selectedFrom?.actorKind ?? 'agent'}
              operator={selectedFrom?.operator ?? null}
              addressTitle={selected.from}
            />
          ) : null,
        },
        { term: 'Target from', value: selected.targetFrom },
        {
          term: 'Claimed by',
          value: selected.claimedBy ? (
            <CopyField value={selected.claimedBy} label="Copy claimer address" truncate={16} />
          ) : null,
        },
        { term: 'Attempts', value: selected.attempts > 0 ? String(selected.attempts) : null },
        { term: 'Last error', value: selected.lastError },
        {
          term: 'Refs',
          value:
            selected.refs.length > 0 ? (
              <div className="inspector__section">
                {selected.refs.map((ref) => (
                  <CopyField key={ref} value={ref} label={`Copy ref ${ref}`} truncate={16} />
                ))}
              </div>
            ) : null,
        },
      ]
    : [];

  return (
    <TableViewTemplate
      header={<ViewHeader title="Records" subtitle="Claim-check queue and lease status (read only)" />}
      filters={<FilterBar filters={filters} onChange={(k, v) => setQueryParam(k, v)} />}
      content={
        <DataTable
          columns={columns}
          rows={filtered}
          getKey={(r) => r.id}
          status={status}
          error={error}
          selectedKey={selected?.id ?? null}
          onSelect={(r) => selectItem({ kind: 'record', id: r.id })}
          onRetry={() => void refreshSnapshot()}
          empty={{
            title: 'No queued records',
            description: 'Claim-check records appear here when envelopes are queued with --record.',
            command: 'agent-bus records list',
          }}
        />
      }
      inspector={
        selected ? (
          <Inspector title={selected.subject || selected.marker} onClose={() => selectItem(null)}>
            <KeyValueList items={detailItems} />
          </Inspector>
        ) : null
      }
    />
  );
}
