import { Mono } from '../atoms/Mono';
import { EmptyCell } from '../atoms/Primitives';
import { Time } from '../atoms/Time';
import { buildActorDisplayMap } from '../domain/selectors';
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

  // H2: Resolve claimed_by addresses through G3 collision-aware ActorName
  const idByAddr = new Map(identities.map((i) => [i.address, i]));
  const claimActorLabels = buildActorDisplayMap(
    filtered
      .filter((r) => Boolean(r.claimedBy))
      .map((r) => {
        const addr = r.claimedBy!;
        const id = idByAddr.get(addr);
        return {
          address: addr,
          actorKind: id?.actorKind ?? 'agent',
          operator: id?.operator ?? null,
          alias: id?.alias ?? null,
          agentName: id?.agentName ?? null,
        };
      }),
  );

  const columns: readonly TableColumn<BusRecordItem>[] = [
    { key: 'id', header: 'Id', render: (r) => <Mono value={r.id} ellipsis /> },
    { key: 'sink', header: 'Sink', render: (r) => r.sink },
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
        const id = idByAddr.get(r.claimedBy);
        return (
          <ActorName
            displayName={claimActorLabels.get(r.claimedBy) ?? r.claimedBy}
            actorKind={id?.actorKind ?? 'agent'}
            operator={id?.operator ?? null}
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

  const detailItems: KeyValueItem[] = selected
    ? [
        { term: 'Id', value: <CopyField value={selected.id} label="Copy record id" truncate={22} /> },
        {
          term: 'Claimed by',
          value: selected.claimedBy ? (
            <CopyField value={selected.claimedBy} label="Copy claimer address" truncate={22} />
          ) : null,
        },
        { term: 'Attempts', value: String(selected.attempts) },
        { term: 'Last error', value: selected.lastError },
        {
          term: 'Refs',
          value:
            selected.refs.length > 0 ? (
              <div className="inspector__section">
                {selected.refs.map((ref) => (
                  <CopyField key={ref} value={ref} label={`Copy ref ${ref}`} truncate={24} />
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
          <Inspector title={selected.id.slice(0, 12)} onClose={() => selectItem(null)}>
            <KeyValueList items={detailItems} />
          </Inspector>
        ) : null
      }
    />
  );
}
