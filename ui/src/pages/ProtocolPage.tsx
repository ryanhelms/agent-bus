import { Badge } from '../atoms/Badge';
import { Button } from '../atoms/Button';
import { Mono } from '../atoms/Mono';
import { EmptyCell } from '../atoms/Primitives';
import { Time } from '../atoms/Time';
import { plural, resolveActors } from '../domain/selectors';
import type { ProtocolVersion } from '../domain/types';
import { ActorName } from '../molecules/ActorName';
import { AsyncRegion } from '../molecules/AsyncRegion';
import { CopyField } from '../molecules/CopyField';
import { DataTable, type TableColumn } from '../molecules/DataTable';
import { Disclosure } from '../molecules/Disclosure';
import { KeyValueList } from '../molecules/KeyValueList';
import { StateLine } from '../molecules/StateLine';
import { ViewHeader } from '../molecules/ViewHeader';
import {
  isBusy,
  loadErrorSignal,
  loadStatusSignal,
  modeSignal,
  refreshSnapshot,
  routeSignal,
  runOperatorAction,
  setQueryParam,
  snapshotSignal,
} from '../state/store';
import { BusViewTemplate } from '../templates/BusViewTemplate';

/** Protocol: the signed revision in force, its history, and which identities hold it. */
export function ProtocolPage() {
  const snap = snapshotSignal.value;
  const status = loadStatusSignal.value;
  const error = loadErrorSignal.value;
  const route = routeSignal.value;
  const mode = modeSignal.value;

  const head = snap?.protocol.head ?? null;
  const versions = snap?.protocol.versions ?? [];
  const adoption = snap?.protocol.adoption ?? [];
  const lagging = adoption.filter((a) => a.lagging);
  const showAll = route.params['adoption'] === 'all';
  const fleet = showAll ? adoption : lagging;
  const actors = resolveActors(
    [...versions.flatMap((v) => (v.publishedBy ? [v.publishedBy] : [])), ...fleet.map((a) => a.identity)],
    snap?.identities ?? [],
  );

  const versionColumns: readonly TableColumn<ProtocolVersion>[] = [
    { key: 'seq', header: 'Sequence', numeric: true, render: (v) => String(v.sequence) },
    { key: 'rev', header: 'Revision', render: (v) => <Mono value={v.revision} truncate={24} /> },
    {
      key: 'by',
      header: 'Published by',
      render: (v) => {
        if (!v.publishedBy) return <EmptyCell />;
        const a = actors.get(v.publishedBy);
        return (
          <ActorName
            displayName={a?.displayName ?? v.publishedBy}
            actorKind={a?.actorKind ?? 'agent'}
            operator={a?.operator ?? null}
            host={a?.host ?? null}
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
      render: (v) => (v.state === 'active' ? <Badge tone="ok">active</Badge> : <Badge>superseded</Badge>),
    },
  ];

  return (
    <BusViewTemplate
      header={
        <ViewHeader
          title="Protocol"
          subtitle="The signed protocol revision in force, its history, and fleet adoption."
          actions={
            mode === 'operator' ? (
              <Button
                size="sm"
                loading={isBusy('protocol_reload')}
                onClick={() =>
                  void runOperatorAction('protocol_reload', {}, { success: 'Protocol reloaded.', failure: 'Could not reload the protocol' })
                }
              >
                Reload
              </Button>
            ) : null
          }
        />
      }
    >
      <AsyncRegion
        status={status}
        data={head}
        isEmpty={(h) => h === null}
        error={error}
        onRetry={() => void refreshSnapshot()}
        empty={{
          title: 'No active protocol',
          description: 'Publish a signed protocol bundle from the CLI to govern markers and routes.',
          command: 'agent-bus protocol show',
        }}
      >
        {(h) => (
          <section className="ck-block" style={{ '--i': '0' }}>
            <dl className="ck-stats">
              <div>
                <dt>Active id</dt>
                <dd>{h!.id}</dd>
              </div>
              <div>
                <dt>Revision</dt>
                <dd>{h!.revision ? <CopyField value={h!.revision} label="Copy the full revision digest" truncate={18} /> : 'none'}</dd>
              </div>
              <div>
                <dt>Sequence</dt>
                <dd>{h!.sequence}</dd>
              </div>
              {h!.activatedAt ? (
                <div>
                  <dt>Activated</dt>
                  <dd>
                    <Time iso={h!.activatedAt} />
                  </dd>
                </div>
              ) : null}
            </dl>
            {h!.rules.length > 0 ? (
              <Disclosure summary={`Rules and markers (${h!.rules.length})`}>
                <KeyValueList items={h!.rules.map((r) => ({ term: r.marker, value: r.summary }))} />
              </Disclosure>
            ) : null}
          </section>
        )}
      </AsyncRegion>

      <section className="ck-block" style={{ '--i': '1' }}>
        <div className="ck-block-h">
          <h2>Versions</h2>
          <span className="ck-meta">{plural(versions.length, 'version', 'versions')}</span>
        </div>
        <DataTable
          caption="Protocol versions"
          columns={versionColumns}
          rows={versions}
          getKey={(v) => `${v.sequence}-${v.revision}`}
          status={status}
          error={error}
          onRetry={() => void refreshSnapshot()}
          empty={{ title: 'No published protocol versions', command: 'agent-bus protocol show' }}
        />
      </section>

      <section className="ck-block" style={{ '--i': '2' }}>
        <div className="ck-block-h">
          <h2>Fleet adoption</h2>
          {lagging.length > 0 ? (
            <StateLine state="warn" word={`${plural(lagging.length, 'identity', 'identities')} lagging`} />
          ) : adoption.length > 0 ? (
            <StateLine state="ok" word="every identity is current" />
          ) : null}
        </div>
        {fleet.length > 0 ? (
          <ul className="ck-fleet">
            {fleet.map((row, n) => {
              const a = actors.get(row.identity);
              return (
                <li key={row.identity} style={{ '--i': String(Math.min(n, 12)) }}>
                  <span className="ck-f-t">
                    <ActorName
                      displayName={a?.displayName ?? row.identity}
                      actorKind={a?.actorKind ?? 'agent'}
                      operator={a?.operator ?? null}
                      host={a?.host ?? null}
                      addressTitle={row.identity}
                    />
                  </span>
                  <span className="ck-meta">
                    {row.sequenceHeld !== null ? `holds sequence ${row.sequenceHeld}` : 'sequence unknown'}
                  </span>
                  <StateLine state={row.lagging ? 'warn' : 'ok'} word={row.lagging ? 'lagging' : 'current'} />
                </li>
              );
            })}
          </ul>
        ) : (
          <p className="muted">
            {showAll ? 'No identity reports its protocol sequence yet.' : 'Every tracked identity holds the active sequence.'}
          </p>
        )}
        {adoption.length > 0 && adoption.length !== lagging.length ? (
          <div className="actions">
            <Button size="sm" variant="quiet" onClick={() => setQueryParam('adoption', showAll ? '' : 'all')}>
              {showAll ? 'Show lagging only' : `Show all (${adoption.length})`}
            </Button>
          </div>
        ) : null}
      </section>
    </BusViewTemplate>
  );
}
