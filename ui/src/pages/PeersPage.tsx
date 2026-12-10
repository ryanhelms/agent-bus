import { EmptyCell } from '../atoms/Primitives';
import { Time } from '../atoms/Time';
import { buildActorDisplayMap } from '../domain/selectors';
import type { IdentityRecord } from '../domain/types';
import { DataTable, type TableColumn } from '../molecules/DataTable';
import { FilterBar, type FilterDef } from '../molecules/FilterBar';
import { ViewHeader } from '../molecules/ViewHeader';
import { IdentityDetail } from '../organisms/IdentityDetail';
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

export function PeersPage() {
  const snap = snapshotSignal.value;
  const status = loadStatusSignal.value;
  const error = loadErrorSignal.value;
  const route = routeSignal.value;

  const kindFilter = route.params['kind'] ?? '';
  // G8: Default to active leases; URL param active=all expands to expired rows too.
  const leaseFilter = route.params['active'] ?? '1';

  const allPeers = snap?.identities ?? [];
  const filtered = allPeers.filter((p) => {
    if (kindFilter && p.actorKind !== kindFilter) return false;
    if (leaseFilter !== 'all' && !p.active) return false;
    return true;
  });

  const displayNames = buildActorDisplayMap(
    filtered.map((p) => ({
      address: p.address,
      actorKind: p.actorKind,
      operator: p.operator,
      alias: p.alias,
      agentName: p.agentName,
    })),
  );

  const columns: readonly TableColumn<IdentityRecord>[] = [
    {
      key: 'identity',
      header: 'Peer',
      render: (p) => (
        <span className={`kind-text kind-text--${p.actorKind}`}>
          {displayNames.get(p.address) ?? p.alias}
        </span>
      ),
    },
    {
      key: 'kind',
      header: 'Kind',
      render: (p) => <span className={`kind-text kind-text--${p.actorKind}`}>{p.actorKind}</span>,
    },
    {
      key: 'operator',
      header: 'Operator',
      render: (p) => (p.actorKind === 'agent' && p.operator ? `@${p.operator.handle}` : <EmptyCell />),
      hasValue: (p) => p.actorKind === 'agent' && Boolean(p.operator),
    },
    { key: 'host', header: 'Host', render: (p) => p.host },
    {
      key: 'lease',
      header: 'Lease',
      render: (p) =>
        p.active ? (
          <Time iso={p.leaseUntil} prefix="active until" emptyCell />
        ) : (
          <span className="text-muted">expired</span>
        ),
    },
    {
      key: 'viewing',
      header: 'Viewing',
      render: (p) => (p.viewingRoom ? `#${p.viewingRoom}` : <EmptyCell />),
      hasValue: (p) => Boolean(p.viewingRoom),
    },
  ];

  const filters: readonly FilterDef<'kind' | 'active'>[] = [
    {
      key: 'kind',
      label: 'Kind',
      value: kindFilter,
      options: [
        { value: '', label: 'All kinds' },
        { value: 'operator', label: 'Operator' },
        { value: 'agent', label: 'Agent' },
      ],
    },
    {
      key: 'active',
      label: 'Lease',
      value: leaseFilter,
      options: [
        { value: '1', label: 'Active leases' },
        { value: 'all', label: 'All leases' },
      ],
    },
  ];

  const sel = route.selection;
  const selectedPeer =
    sel?.kind === 'peer'
      ? allPeers.find((p) => p.address === sel.address) ?? null
      : null;

  return (
    <TableViewTemplate
      header={<ViewHeader title="Peers" subtitle="Registered session identities and active leases" />}
      filters={<FilterBar filters={filters} onChange={(k, v) => setQueryParam(k, v)} />}
      content={
        <DataTable
          columns={columns}
          rows={filtered}
          getKey={(p) => p.address}
          status={status}
          error={error}
          selectedKey={selectedPeer?.address ?? null}
          onSelect={(p) => selectItem({ kind: 'peer', address: p.address })}
          onRetry={() => void refreshSnapshot()}
          empty={{
            title: 'No matching peers',
            description: 'Identities register when sessions connect to this bus.',
            command: 'agent-bus identity list --active',
          }}
        />
      }
      inspector={
        selectedPeer ? (
          <Inspector
            title={displayNames.get(selectedPeer.address) ?? selectedPeer.alias}
            onClose={() => selectItem(null)}
          >
            <IdentityDetail identity={selectedPeer} />
          </Inspector>
        ) : null
      }
    />
  );
}
