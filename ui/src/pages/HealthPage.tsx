import { useState } from 'preact/hooks';
import { Badge } from '../atoms/Badge';
import { Button } from '../atoms/Button';
import { Mono } from '../atoms/Mono';
import { EmptyCell } from '../atoms/Primitives';
import { Select } from '../atoms/Select';
import { Time } from '../atoms/Time';
import { resolveActors } from '../domain/selectors';
import type {
  AdapterState,
  ConfigExplainRow,
  DoctorCheck,
  DoctorLevel,
  NatsBucket,
  NatsGrant,
  ThemePreference,
} from '../domain/types';
import { ActorName } from '../molecules/ActorName';
import { AsyncRegion } from '../molecules/AsyncRegion';
import { DataTable, type TableColumn } from '../molecules/DataTable';
import { Disclosure } from '../molecules/Disclosure';
import { Field } from '../molecules/Field';
import { KeyValueList, type KeyValueItem } from '../molecules/KeyValueList';
import { StatusBadge, type StatusTone } from '../molecules/StatusBadge';
import { ViewHeader } from '../molecules/ViewHeader';
import {
  applyTheme,
  configStateSignal,
  doctorStateSignal,
  loadConfigAndTopology,
  loadDoctor,
  loadErrorSignal,
  loadStatusSignal,
  modeSignal,
  refreshSnapshot,
  runOperatorAction,
  snapshotSignal,
  themeSignal,
  topologyStateSignal,
} from '../state/store';
import { TableViewTemplate } from '../templates/TableViewTemplate';

const DOCTOR_TONES: Readonly<Record<DoctorLevel, StatusTone>> = {
  ok: 'plain',
  warn: 'warn',
  fail: 'bad',
};

const DOCTOR_COLUMNS: readonly TableColumn<DoctorCheck>[] = [
  { key: 'id', header: 'Check', render: (c) => <Mono value={c.id} ellipsis /> },
  {
    key: 'level',
    header: 'Result',
    render: (c) => <StatusBadge<DoctorLevel> value={c.level} tones={DOCTOR_TONES} />,
  },
  { key: 'detail', header: 'Detail', render: (c) => c.detail },
];

const CONFIG_COLUMNS: readonly TableColumn<ConfigExplainRow>[] = [
  { key: 'key', header: 'Key', render: (r) => <Mono value={r.key} /> },
  { key: 'value', header: 'Value', render: (r) => <Mono value={r.value} /> },
  { key: 'source', header: 'Source', render: (r) => r.source },
];

const BUCKET_COLUMNS: readonly TableColumn<NatsBucket>[] = [
  { key: 'name', header: 'Name', render: (b) => <Mono value={b.name} /> },
  { key: 'kind', header: 'Kind', render: (b) => b.kind },
];

const GRANT_COLUMNS: readonly TableColumn<NatsGrant>[] = [
  {
    key: 'subject',
    header: 'Subject',
    render: (g) => (
      <span className="copy-field">
        <Mono value={g.subject} />
        {g.broad ? <Badge tone="warn">broad</Badge> : null}
      </span>
    ),
  },
  { key: 'publish', header: 'Publish', render: (g) => (g.publish ? 'yes' : 'no') },
  { key: 'subscribe', header: 'Subscribe', render: (g) => (g.subscribe ? 'yes' : 'no') },
];

export function HealthPage() {
  const snap = snapshotSignal.value;
  const status = loadStatusSignal.value;
  const error = loadErrorSignal.value;
  const mode = modeSignal.value;
  const theme = themeSignal.value;
  const doctorState = doctorStateSignal.value;
  const configState = configStateSignal.value;
  const topoState = topologyStateSignal.value;

  const [busyAdapter, setBusyAdapter] = useState<string | null>(null);
  const [showAllDoctor, setShowAllDoctor] = useState(false);
  const [configLoaded, setConfigLoaded] = useState(false);

  const summary = snap?.status;
  const adapters = snap?.adapters ?? [];
  const identities = snap?.identities ?? [];
  const service = snap?.service;
  const updates = snap?.updates;

  // H2 + K5: Resolve paused_by and status.identity addresses through shared resolveActors helper
  const resolvedActors = resolveActors(
    [
      ...adapters.filter((a) => !a.pausedViaAll && Boolean(a.pausedBy)).map((a) => a.pausedBy!),
      ...(summary?.identity ? [summary.identity] : []),
    ],
    identities,
  );

  const identityActor = summary?.identity ? resolvedActors.get(summary.identity) : null;
  const statusItems: KeyValueItem[] = [
    { term: 'Version', value: summary?.version, mono: true },
    { term: 'Mode', value: summary?.busMode },
    { term: 'Routes', value: summary && summary.routes.length > 0 ? summary.routes.join(', ') : null },
    { term: 'Endpoint', value: summary?.endpointHost ?? 'local', mono: true },
    {
      term: 'Identity',
      value: summary?.identity ? (
        <ActorName
          displayName={identityActor?.displayName ?? summary.identity}
          actorKind={identityActor?.actorKind ?? 'agent'}
          operator={identityActor?.operator ?? null}
          addressTitle={summary.identity}
        />
      ) : null,
    },
  ];

  const adapterColumns: readonly TableColumn<AdapterState>[] = [
    { key: 'adapter', header: 'Adapter', render: (a) => <Mono value={a.adapter} /> },
    {
      key: 'state',
      header: 'State',
      render: (a) =>
        a.pausedViaAll ? (
          <span className="text-muted">paused via ALL</span>
        ) : a.paused ? (
          <Badge tone="bad">paused</Badge>
        ) : (
          <span className="text-plain">active</span>
        ),
    },
    {
      key: 'since',
      header: 'Paused since',
      render: (a) => (a.pausedViaAll ? <EmptyCell /> : <Time iso={a.pausedSince} emptyCell />),
      hasValue: (a) => !a.pausedViaAll && Boolean(a.pausedSince),
    },
    {
      key: 'by',
      header: 'Paused by',
      render: (a) => {
        if (a.pausedViaAll || !a.pausedBy) return <EmptyCell />;
        const resolved = resolvedActors.get(a.pausedBy);
        return (
          <ActorName
            displayName={resolved?.displayName ?? a.pausedBy}
            actorKind={resolved?.actorKind ?? 'agent'}
            operator={resolved?.operator ?? null}
            addressTitle={a.pausedBy}
          />
        );
      },
      hasValue: (a) => !a.pausedViaAll && Boolean(a.pausedBy),
    },
    {
      key: 'reason',
      header: 'Reason',
      render: (a) => (!a.pausedViaAll && a.reason ? a.reason : <EmptyCell />),
      hasValue: (a) => !a.pausedViaAll && Boolean(a.reason),
    },
    ...(mode === 'operator'
      ? [
          {
            key: 'action',
            header: 'Action',
            // H1: When ALL is paused, the banner is the sole place for Resume ALL.
            // Hide Action on ALL-paused and pausedViaAll rows; auto-hide column if no row has an action.
            hasValue: (a: AdapterState) => !(a.pausedViaAll || (a.adapter === 'ALL' && a.paused)),
            render: (a: AdapterState) =>
              a.pausedViaAll || (a.adapter === 'ALL' && a.paused) ? (
                <EmptyCell />
              ) : a.paused ? (
                <Button
                  size="sm"
                  variant="primary"
                  loading={busyAdapter === a.adapter}
                  onClick={() => {
                    setBusyAdapter(a.adapter);
                    void runOperatorAction('adapter_resume', { adapter: a.adapter }).finally(() =>
                      setBusyAdapter(null),
                    );
                  }}
                >
                  Resume
                </Button>
              ) : (
                <Button
                  size="sm"
                  variant="quiet"
                  loading={busyAdapter === a.adapter}
                  onClick={() => {
                    setBusyAdapter(a.adapter);
                    void runOperatorAction('adapter_pause', { adapter: a.adapter }).finally(() =>
                      setBusyAdapter(null),
                    );
                  }}
                >
                  Pause
                </Button>
              ),
          },
        ]
      : []),
  ];

  const doctorReport = doctorState.data;
  const doctorChecks = doctorReport?.checks ?? [];
  const visibleDoctorChecks = showAllDoctor
    ? doctorChecks
    : doctorChecks.filter((c) => c.level !== 'ok');

  return (
    <TableViewTemplate
      header={<ViewHeader title="Health" subtitle="Transport status, adapter kill switches, diagnostics, and NATS grants" />}
      content={
        <div>
          <section className="page-section">
            <h2>Status</h2>
            <KeyValueList items={statusItems} />
          </section>

          <section className="page-section">
            <h2>Adapters</h2>
            <DataTable
              columns={adapterColumns}
              rows={adapters}
              getKey={(a) => a.adapter}
              status={status}
              error={error}
              onRetry={() => void refreshSnapshot()}
              empty={{
                title: 'No adapters reported',
                description: 'Configured transport adapters appear here once the bus responds.',
                command: 'agent-bus status',
              }}
            />
          </section>

          <section className="page-section page-section--disclosure">
            <Disclosure summary="Service and updates">
              <KeyValueList
                items={[
                  { term: 'Service state', value: service?.state },
                  { term: 'Supervisor', value: service?.supervisorId, mono: true },
                  { term: 'Started', value: service?.startedAt ? <Time iso={service.startedAt} /> : null },
                  { term: 'Uptime', value: service?.uptime },
                  { term: 'Current version', value: updates?.currentVersion ?? summary?.version, mono: true },
                  {
                    term: 'Latest version',
                    value: updates?.latestVersion ? (
                      <span className="copy-field">
                        <Mono value={updates.latestVersion} />
                        {updates.updateAvailable ? <Badge tone="warn">update available</Badge> : null}
                      </span>
                    ) : null,
                  },
                  {
                    term: 'Failed extensions',
                    value:
                      service && service.failedExtensions.length > 0 ? (
                        <ul className="failed-ext-list">
                          {service.failedExtensions.map((item) => (
                            <li key={item.name} className="failed-ext-list__item">
                              <Mono value={item.name} />
                              <span>{item.reason}</span>
                            </li>
                          ))}
                        </ul>
                      ) : null,
                  },
                ]}
              />
            </Disclosure>
          </section>

          <section className="page-section page-section--disclosure">
            <Disclosure summary="Doctor">
              <div className="inspector__section">
                <div className="page-section__head">
                  <span className="view-header__sub">
                    {doctorReport?.ranAt ? (
                      <>
                        Last run: <Time iso={doctorReport.ranAt} />
                      </>
                    ) : (
                      'Not run yet'
                    )}
                  </span>
                  <div className="inline-form__actions">
                    {doctorChecks.length > 0 ? (
                      <Button variant="quiet" size="sm" onClick={() => setShowAllDoctor((v) => !v)}>
                        {showAllDoctor ? 'Show issues only' : `Show all (${doctorChecks.length})`}
                      </Button>
                    ) : null}
                    <Button
                      size="sm"
                      loading={doctorState.status === 'loading'}
                      onClick={() => void loadDoctor(false)}
                    >
                      Run doctor
                    </Button>
                  </div>
                </div>
                <DataTable
                  columns={DOCTOR_COLUMNS}
                  rows={visibleDoctorChecks}
                  getKey={(c) => c.id}
                  status={doctorState.status}
                  error={doctorState.error}
                  onRetry={() => void loadDoctor(false)}
                  empty={{
                    title: doctorReport ? 'All checks passing' : 'Doctor has not run yet',
                    description: doctorReport
                      ? `${doctorReport.ok} passing checks. Select Show all to inspect every check.`
                      : 'Run doctor to verify configuration, state permissions, and transport health.',
                  }}
                />
              </div>
            </Disclosure>
          </section>

          <section className="page-section page-section--disclosure">
            <Disclosure
              summary="Config and NATS"
              onToggle={(open) => {
                if (open && !configLoaded) {
                  setConfigLoaded(true);
                  void loadConfigAndTopology();
                }
              }}
            >
              <div className="inspector__section">
                <h3>Configuration provenance</h3>
                <DataTable
                  columns={CONFIG_COLUMNS}
                  rows={configState.data}
                  getKey={(r) => r.key}
                  status={configState.status}
                  error={configState.error}
                  onRetry={() => void loadConfigAndTopology()}
                  empty={{
                    title: 'No configuration rows',
                    description: 'Effective configuration keys with secrets redacted appear here.',
                    command: 'agent-bus config explain',
                  }}
                />

                {summary?.busMode === 'nats' ? (
                  <>
                    <h3>NATS stream and buckets</h3>
                    <AsyncRegion
                      status={topoState.status}
                      data={topoState.data}
                      isEmpty={(t) => t === null}
                      error={topoState.error}
                      onRetry={() => void loadConfigAndTopology()}
                      empty={{
                        title: 'NATS topology unavailable',
                        description: 'Stream, buckets, and subject grants appear when using NATS.',
                      }}
                    >
                      {(topo) => (
                        <div className="inspector__section">
                          <KeyValueList items={[{ term: 'Stream', value: topo!.stream, mono: true }]} />
                          <DataTable
                            columns={BUCKET_COLUMNS}
                            rows={topo!.buckets}
                            getKey={(b) => b.name}
                            empty={{ title: 'No KV buckets reported', description: 'JetStream buckets appear here when provisioned.' }}
                          />
                          <h3>Subject grants</h3>
                          <DataTable
                            columns={GRANT_COLUMNS}
                            rows={topo!.grants}
                            getKey={(g) => g.subject}
                            empty={{
                              title: 'No subject grants reported',
                              description: 'Least-privilege subject permissions appear when MCP nats_grants is available.',
                            }}
                          />
                        </div>
                      )}
                    </AsyncRegion>
                  </>
                ) : null}
              </div>
            </Disclosure>
          </section>

          <section className="page-section">
            <div className="page-section--compact">
              <Field id="theme-select" label="Display">
                <Select<ThemePreference>
                  id="theme-select"
                  value={theme}
                  options={[
                    { value: 'system', label: 'System' },
                    { value: 'dark', label: 'Dark' },
                    { value: 'light', label: 'Light' },
                  ]}
                  onValueChange={applyTheme}
                />
              </Field>
            </div>
          </section>
        </div>
      }
    />
  );
}
