import { useState } from 'preact/hooks';
import { Badge } from '../atoms/Badge';
import { Button } from '../atoms/Button';
import { Mono } from '../atoms/Mono';
import { EmptyCell } from '../atoms/Primitives';
import { Time } from '../atoms/Time';
import { resolveActors } from '../domain/selectors';
import type { ProtocolAdoptionRow, ProtocolVersion } from '../domain/types';
import { ActorName } from '../molecules/ActorName';
import { CopyField } from '../molecules/CopyField';
import { DataTable, type TableColumn } from '../molecules/DataTable';
import { Disclosure } from '../molecules/Disclosure';
import { KeyValueList, type KeyValueItem } from '../molecules/KeyValueList';
import { StatusBadge } from '../molecules/StatusBadge';
import { ViewHeader } from '../molecules/ViewHeader';
import {
  loadErrorSignal,
  loadStatusSignal,
  modeSignal,
  refreshSnapshot,
  routeSignal,
  runOperatorAction,
  setQueryParam,
  snapshotSignal,
} from '../state/store';
import { TableViewTemplate } from '../templates/TableViewTemplate';

export function ProtocolPage() {
  const snap = snapshotSignal.value;
  const status = loadStatusSignal.value;
  const error = loadErrorSignal.value;
  const route = routeSignal.value;
  const mode = modeSignal.value;
  const [reloading, setReloading] = useState(false);

  const head = snap?.protocol.head ?? null;
  const versions = snap?.protocol.versions ?? [];
  const adoption = snap?.protocol.adoption ?? [];
  const identities = snap?.identities ?? [];
  const showAllAdoption = route.params['adoption'] === 'all';
  const visibleAdoption = showAllAdoption ? adoption : adoption.filter((a) => a.lagging);

  const actors = resolveActors(
    [
      ...versions.flatMap((v) => (v.publishedBy ? [v.publishedBy] : [])),
      ...visibleAdoption.map((a) => a.identity),
    ],
    identities,
  );

  const versionColumns: readonly TableColumn<ProtocolVersion>[] = [
    { key: 'seq', header: 'Sequence', render: (v) => <Mono value={String(v.sequence)} /> },
    { key: 'rev', header: 'Revision', render: (v) => <Mono value={v.revision} ellipsis /> },
    {
      key: 'by',
      header: 'Published by',
      render: (v) => {
        if (!v.publishedBy) return <EmptyCell />;
        const resolved = actors.get(v.publishedBy);
        return (
          <ActorName
            displayName={resolved?.displayName ?? v.publishedBy}
            actorKind={resolved?.actorKind ?? 'agent'}
            operator={resolved?.operator ?? null}
            addressTitle={v.publishedBy}
          />
        );
      },
      hasValue: (v) => Boolean(v.publishedBy),
    },
    { key: 'at', header: 'At', render: (v) => <Time iso={v.at} emptyCell />, hasValue: (v) => Boolean(v.at) },
    {
      key: 'state',
      header: 'State',
      render: (v) => <StatusBadge value={v.state} tones={{ active: 'plain', superseded: 'plain' }} />,
    },
  ];

  const adoptionColumns: readonly TableColumn<ProtocolAdoptionRow>[] = [
    {
      key: 'identity',
      header: 'Identity',
      render: (a) => {
        const resolved = actors.get(a.identity);
        return (
          <ActorName
            displayName={resolved?.displayName ?? a.identity}
            actorKind={resolved?.actorKind ?? 'agent'}
            operator={resolved?.operator ?? null}
            addressTitle={a.identity}
          />
        );
      },
    },
    {
      key: 'seq',
      header: 'Sequence held',
      render: (a) => (a.sequenceHeld !== null ? <Mono value={String(a.sequenceHeld)} /> : <EmptyCell />),
    },
    {
      key: 'status',
      header: 'Status',
      render: (a) => (a.lagging ? <Badge tone="warn">lagging</Badge> : <span className="text-plain">current</span>),
    },
  ];

  const headItems: KeyValueItem[] = head
    ? [
        { term: 'Active id', value: head.id, mono: true },
        {
          term: 'Revision',
          value: head.revision ? <CopyField value={head.revision} label="Copy full revision digest" truncate={18} /> : null,
        },
        { term: 'Sequence', value: String(head.sequence), mono: true },
        { term: 'Activated at', value: head.activatedAt ? <Time iso={head.activatedAt} /> : null },
      ]
    : [];

  return (
    <TableViewTemplate
      header={
        <ViewHeader
          title="Protocol"
          subtitle="Active signed protocol revision, history, and fleet adoption"
          actions={
            mode === 'operator' ? (
              <Button
                size="sm"
                loading={reloading}
                onClick={() => {
                  setReloading(true);
                  void runOperatorAction('protocol_reload').finally(() => setReloading(false));
                }}
              >
                Reload
              </Button>
            ) : null
          }
        />
      }
      content={
        <div>
          {headItems.length > 0 ? (
            <section className="page-section">
              <KeyValueList items={headItems} />
              {head && head.rules.length > 0 ? (
                <Disclosure summary={`Rules and markers (${head.rules.length})`}>
                  <KeyValueList
                    items={head.rules.map((r) => ({
                      term: r.marker,
                      value: r.summary,
                    }))}
                  />
                </Disclosure>
              ) : null}
            </section>
          ) : null}

          <section className="page-section">
            <h2>Versions</h2>
            <DataTable
              columns={versionColumns}
              rows={versions}
              getKey={(v) => `${v.sequence}-${v.revision}`}
              status={status}
              error={error}
              onRetry={() => void refreshSnapshot()}
              empty={{
                title: 'No published protocol versions',
                description: 'Publish signed protocol bundles from the CLI to govern markers and routes.',
                command: 'agent-bus protocol show',
              }}
            />
          </section>

          <section className="page-section">
            <h2>Fleet adoption</h2>
            <DataTable
              columns={adoptionColumns}
              rows={visibleAdoption}
              getKey={(a) => a.identity}
              status={status}
              error={error}
              onRetry={() => void refreshSnapshot()}
              empty={{
                title: showAllAdoption ? 'No tracked identities' : 'No lagging identities',
                description: showAllAdoption
                  ? 'Connected peers report their held protocol sequence here.'
                  : 'All tracked identities hold the active protocol sequence.',
              }}
            />
            {adoption.length > 0 ? (
              <div className="inline-form__actions">
                <Button
                  variant="quiet"
                  size="sm"
                  onClick={() => setQueryParam('adoption', showAllAdoption ? '' : 'all')}
                >
                  {showAllAdoption ? 'Show lagging only' : `Show all (${adoption.length})`}
                </Button>
              </div>
            ) : null}
          </section>
        </div>
      }
    />
  );
}
