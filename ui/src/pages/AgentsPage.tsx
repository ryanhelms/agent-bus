import { Badge } from '../atoms/Badge';
import { Time } from '../atoms/Time';
import { buildActorDisplayMap, plural, scopePath } from '../domain/selectors';
import type { IdentityRecord } from '../domain/types';
import { ActorName } from '../molecules/ActorName';
import { DataTable, type TableColumn } from '../molecules/DataTable';
import { SegmentedControl } from '../molecules/SegmentedControl';
import { StateLine } from '../molecules/StateLine';
import { ViewHeader } from '../molecules/ViewHeader';
import {
  loadErrorSignal,
  loadStatusSignal,
  navigateTrace,
  refreshSnapshot,
  routeSignal,
  selectItem,
  setQueryParam,
  snapshotSignal,
} from '../state/store';
import { BusViewTemplate } from '../templates/BusViewTemplate';

type KindFilter = 'all' | 'agent' | 'operator';
type LeaseFilter = 'active' | 'all';

/** Agents and operators: every session identity on the bus, with its lease and what it is viewing. */
export function AgentsPage() {
  const snap = snapshotSignal.value;
  const status = loadStatusSignal.value;
  const error = loadErrorSignal.value;
  const route = routeSignal.value;

  const rawKind = route.params['kind'];
  const kind: KindFilter = rawKind === 'agent' || rawKind === 'operator' ? rawKind : 'all';
  const lease: LeaseFilter = route.params['active'] === 'all' ? 'all' : 'active';
  const self = snap?.status.identity ?? null;

  const all = snap?.identities ?? [];
  const leased = lease === 'all' ? all : all.filter((p) => p.active);
  const labels = buildActorDisplayMap(
    all.map((p) => ({ address: p.address, actorKind: p.actorKind, operator: p.operator, alias: p.alias, agentName: p.agentName })),
  );
  const selected = route.selection?.kind === 'peer' ? route.selection.address : null;

  const columns = (group: 'agent' | 'operator'): readonly TableColumn<IdentityRecord>[] => [
    {
      key: 'identity',
      header: 'Identity',
      render: (p) => (
        <>
          <ActorName
            displayName={labels.get(p.address) ?? p.alias}
            actorKind={p.actorKind}
            operator={p.operator}
            host={p.host}
            leaseActive={p.active}
            addressTitle={p.address}
          />
          {p.address === self ? <Badge tone="accent">You</Badge> : null}
        </>
      ),
    },
    { key: 'host', header: 'Host', render: (p) => <Badge>{p.host || 'unknown'}</Badge> },
    {
      key: 'lease',
      header: 'Lease',
      render: (p) =>
        p.active ? (
          <span className="ck-state" data-state="ok">
            <i className="led" data-state="ok" aria-hidden="true" />
            {p.leaseUntil ? <Time iso={p.leaseUntil} prefix="active until" /> : 'active'}
          </span>
        ) : (
          <StateLine state="idle" word="ended" />
        ),
    },
    {
      key: 'viewing',
      header: 'Viewing',
      render: (p) =>
        p.viewingRoom ? (
          <a
            href={scopePath({ kind: 'room', name: p.viewingRoom })}
            onClick={(e) => {
              e.preventDefault();
              navigateTrace({ kind: 'room', name: p.viewingRoom! });
            }}
          >
            #{p.viewingRoom}
          </a>
        ) : (
          <span className="ck-meta">not viewing a room</span>
        ),
    },
    ...(group === 'agent'
      ? [
          {
            key: 'act',
            header: 'Actions',
            srHeader: true,
            render: (p: IdentityRecord) =>
              p.address !== self ? (
                <a
                  className="ck-mini"
                  href={scopePath({ kind: 'direct', peer: p.address })}
                  onClick={(e) => {
                    e.preventDefault();
                    navigateTrace({ kind: 'direct', peer: p.address });
                  }}
                >
                  Message
                </a>
              ) : null,
          },
        ]
      : []),
  ];

  const block = (group: 'agent' | 'operator', title: string, index: number) => {
    const rows = leased.filter((p) => p.actorKind === group);
    return (
      <section className="ck-block" style={{ '--i': String(index) }} key={group}>
        <div className="ck-block-h">
          <h2>{title}</h2>
          <span className="ck-meta">{plural(rows.length, 'session', 'sessions')}</span>
        </div>
        <DataTable
          caption={title}
          columns={columns(group)}
          rows={rows}
          getKey={(p) => p.address}
          status={status}
          error={error}
          selectedKey={selected}
          onSelect={(p) => selectItem({ kind: 'peer', address: p.address })}
          onRetry={() => void refreshSnapshot()}
          empty={
            lease === 'active'
              ? {
                  title: group === 'agent' ? 'No agent holds a lease' : 'No operator holds a lease',
                  description: 'Choose “All leases” to see sessions whose lease ended.',
                  command: 'agent-bus identity list --active',
                }
              : {
                  title: group === 'agent' ? 'No agents registered' : 'No operators registered',
                  description: 'Identities register when sessions connect to this bus.',
                }
          }
        />
      </section>
    );
  };

  return (
    <BusViewTemplate
      header={
        <ViewHeader
          title="Agents and operators"
          subtitle="Every session on the bus, its harness, its lease and the room it is viewing."
          actions={
            <>
              <SegmentedControl<KindFilter>
                label="Show sessions"
                value={kind}
                options={[
                  { value: 'all', label: 'All' },
                  { value: 'agent', label: 'Agents' },
                  { value: 'operator', label: 'Operators' },
                ]}
                onChange={(v) => setQueryParam('kind', v === 'all' ? '' : v)}
              />
              <SegmentedControl<LeaseFilter>
                label="Lease"
                value={lease}
                options={[
                  { value: 'active', label: 'Active leases' },
                  { value: 'all', label: 'All leases' },
                ]}
                onChange={(v) => setQueryParam('active', v === 'all' ? 'all' : '')}
              />
            </>
          }
        />
      }
    >
      {kind !== 'operator' ? block('agent', 'Agents', 0) : null}
      {kind !== 'agent' ? block('operator', 'Operators', 1) : null}
    </BusViewTemplate>
  );
}
