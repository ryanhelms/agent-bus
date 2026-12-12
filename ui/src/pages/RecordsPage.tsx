import { Marker } from '../atoms/Marker';
import { Mono } from '../atoms/Mono';
import { EmptyCell } from '../atoms/Primitives';
import { Time } from '../atoms/Time';
import { plural, priorityOf, recordLight, resolveActors } from '../domain/selectors';
import type { BusRecordItem, RecordState } from '../domain/types';
import { ActorName } from '../molecules/ActorName';
import { DataTable, type TableColumn } from '../molecules/DataTable';
import { SegmentedControl } from '../molecules/SegmentedControl';
import { StateLine } from '../molecules/StateLine';
import { ViewHeader } from '../molecules/ViewHeader';
import {
  loadErrorSignal,
  loadStatusSignal,
  refreshSnapshot,
  routeSignal,
  selectItem,
  setQueryParam,
  snapshotSignal,
} from '../state/store';
import { BusViewTemplate } from '../templates/BusViewTemplate';

type StateFilter = '' | RecordState;
const STATES: readonly RecordState[] = ['pending', 'claimed', 'done', 'failed', 'skipped'];

/** Records: the claim-check queue. Read only. */
export function RecordsPage() {
  const snap = snapshotSignal.value;
  const status = loadStatusSignal.value;
  const error = loadErrorSignal.value;
  const route = routeSignal.value;

  const raw = route.params['state'] ?? '';
  const stateFilter: StateFilter = (STATES as readonly string[]).includes(raw) ? (raw as RecordState) : '';
  const all = snap?.records ?? [];
  const rows = stateFilter ? all.filter((r) => r.state === stateFilter) : all;
  const actors = resolveActors(
    rows.flatMap((r) => (r.claimedBy ? [r.claimedBy] : [])),
    snap?.identities ?? [],
  );
  const selected = route.selection?.kind === 'record' ? route.selection.id : null;
  const countOf = (s: RecordState): number => all.filter((r) => r.state === s).length;

  const columns: readonly TableColumn<BusRecordItem>[] = [
    { key: 'subject', header: 'Subject', render: (r) => <b>{r.subject || r.id.slice(0, 12)}</b> },
    { key: 'marker', header: 'Marker', render: (r) => <Marker marker={r.marker} priority={priorityOf({ marker: r.marker, needs: 'none', timedOut: false })} /> },
    {
      key: 'target',
      header: 'Target',
      render: (r) => (r.targetIssue ? <Mono value={r.targetIssue} /> : <EmptyCell />),
      hasValue: (r) => Boolean(r.targetIssue),
    },
    { key: 'state', header: 'State', render: (r) => <StateLine state={recordLight(r.state)} word={r.state} /> },
    {
      key: 'claimedBy',
      header: 'Claimed by',
      render: (r) => {
        if (!r.claimedBy) return <EmptyCell />;
        const a = actors.get(r.claimedBy);
        return (
          <ActorName
            displayName={a?.displayName ?? r.claimedBy}
            actorKind={a?.actorKind ?? 'agent'}
            operator={a?.operator ?? null}
            host={a?.host ?? null}
            addressTitle={r.claimedBy}
          />
        );
      },
      hasValue: (r) => Boolean(r.claimedBy),
    },
    { key: 'lease', header: 'Lease until', render: (r) => <Time iso={r.leaseUntil} emptyCell />, hasValue: (r) => Boolean(r.leaseUntil) },
    { key: 'updated', header: 'Updated', render: (r) => <Time iso={r.updatedAt} emptyCell />, hasValue: (r) => Boolean(r.updatedAt) },
  ];

  return (
    <BusViewTemplate
      header={
        <ViewHeader
          title="Records"
          subtitle="The claim-check queue and its leases. Read only."
          actions={
            <SegmentedControl<StateFilter>
              label="State"
              value={stateFilter}
              options={[
                { value: '', label: 'All' },
                ...STATES.map((s) => ({ value: s, label: s.charAt(0).toUpperCase() + s.slice(1), count: countOf(s) })),
              ]}
              onChange={(v) => setQueryParam('state', v)}
            />
          }
        />
      }
    >
      <section className="ck-block" style={{ '--i': '0' }}>
        <div className="ck-block-h">
          <h2>Queue</h2>
          <span className="ck-meta">{plural(rows.length, 'record', 'records')}</span>
        </div>
        <DataTable
          caption="Records"
          columns={columns}
          rows={rows}
          getKey={(r) => r.id}
          status={status}
          error={error}
          selectedKey={selected}
          onSelect={(r) => selectItem({ kind: 'record', id: r.id })}
          onRetry={() => void refreshSnapshot()}
          empty={
            stateFilter
              ? { title: `No ${stateFilter} records`, description: 'Choose “All” to see every record.' }
              : {
                  title: 'No queued records',
                  description: 'Claim-check records appear here when envelopes are queued with --record.',
                  command: 'agent-bus records list',
                }
          }
        />
      </section>
    </BusViewTemplate>
  );
}
