import { Button } from '../atoms/Button';
import { Mono } from '../atoms/Mono';
import { Time } from '../atoms/Time';
import { allowedExtensionActions, canUnquarantineInUi } from '../domain/selectors';
import type {
  AsyncStatus,
  ExtensionDetailPayload,
  ExtensionDlqEntry,
  ExtensionLogsPayload,
  ExtensionRecord,
  UiMode,
} from '../domain/types';
import { AsyncRegion } from '../molecules/AsyncRegion';
import { ConfirmButton } from '../molecules/ConfirmButton';
import { CopyField } from '../molecules/CopyField';
import { DataTable, type TableColumn } from '../molecules/DataTable';
import { Disclosure } from '../molecules/Disclosure';
import { KeyValueList, type KeyValueItem } from '../molecules/KeyValueList';

export interface ExtensionLogsViewState {
  readonly name: string | null;
  readonly status: AsyncStatus;
  readonly data: ExtensionLogsPayload | null;
  readonly error: string | null;
}

export interface ExtensionDetailProps {
  readonly extension: ExtensionRecord;
  readonly supervisorCount: number;
  readonly detailStatus: AsyncStatus;
  readonly detail: ExtensionDetailPayload | null;
  readonly detailError: string | null;
  readonly logsState: ExtensionLogsViewState;
  readonly mode: UiMode;
  readonly busy: boolean;
  readonly onRetry: () => void;
  readonly onLoadLogs: (name: string) => void;
  readonly onPause: (name: string) => void;
  readonly onResume: (name: string) => void;
  readonly onRestart: (name: string) => void;
  readonly onUnquarantine: (name: string) => void;
}

const DLQ_COLUMNS: readonly TableColumn<ExtensionDlqEntry>[] = [
  { key: 'seq', header: 'Seq', render: (e) => <Mono value={String(e.seq)} /> },
  { key: 'error', header: 'Error', render: (e) => e.error },
  { key: 'at', header: 'At', render: (e) => <Time iso={e.at} emptyCell />, hasValue: (e) => Boolean(e.at) },
  { key: 'attempts', header: 'Attempts', render: (e) => String(e.attempts) },
];

const MONO_HEALTH_KEYS = new Set(['Delivered', 'Events written', 'Nacked', 'Queued inbound']);

function releaseTagDiffers(tag: string | null, version: string | null): boolean {
  if (!tag) return false;
  if (!version) return true;
  return tag.replace(/^v/i, '') !== version.replace(/^v/i, '');
}

export function ExtensionDetail({
  extension,
  supervisorCount,
  detailStatus,
  detail,
  detailError,
  logsState,
  mode,
  busy,
  onRetry,
  onLoadLogs,
  onPause,
  onResume,
  onRestart,
  onUnquarantine,
}: ExtensionDetailProps) {
  const healthItems: KeyValueItem[] = detail
    ? Object.entries(detail.health).map(([k, v]) => ({
        term: k,
        value: v,
        mono: MONO_HEALTH_KEYS.has(k) || (k === 'Last error' && /^[a-z0-9_]+$/.test(v)),
      }))
    : [];

  const detailLastError = detail?.health['Last error'] ?? null;
  const quarantineReason = extension.lastError ?? detailLastError;
  const actions = allowedExtensionActions(extension);
  const isQuarantined = actions.showUnquarantine;
  const allowUiUnquarantine = isQuarantined && canUnquarantineInUi(quarantineReason);
  const hasActionButtons = allowUiUnquarantine || actions.canPause || actions.canResume || actions.canRestart;

  const factItems: KeyValueItem[] = [
    { term: 'Version', value: extension.version, mono: true },
    {
      term: 'Release tag',
      value: releaseTagDiffers(extension.releaseTag, extension.version) ? extension.releaseTag : null,
      mono: true,
    },
    { term: 'Repository', value: extension.repository, mono: true },
    { term: 'Driver', value: extension.driver },
    { term: 'Enabled', value: extension.enabled === false ? 'disabled' : null },
    { term: 'Supervisor', value: supervisorCount > 1 ? extension.supervisorId : null, mono: true },
    { term: 'Rooms', value: extension.rooms.length > 0 ? extension.rooms.join(', ') : null, mono: true },
    { term: 'Markers', value: extension.markers.length > 0 ? extension.markers.join(', ') : null, mono: true },
    { term: 'Restarts', value: extension.restartsTotal > 0 ? String(extension.restartsTotal) : null, mono: true },
    {
      term: 'Consecutive failures',
      value: extension.consecutiveFailures > 0 ? String(extension.consecutiveFailures) : null,
      mono: true,
    },
    {
      term: 'Next retry',
      value: extension.nextRetryAt ? <Time iso={extension.nextRetryAt} /> : null,
    },
    {
      term: 'Last error',
      value: extension.lastError && extension.lastError !== detailLastError ? extension.lastError : null,
      mono: Boolean(extension.lastError && /^[a-z0-9_]+$/.test(extension.lastError)),
    },
  ];

  const hasFacts = factItems.some((item) => item.value !== null && item.value !== undefined && item.value !== '');
  const showLogs =
    mode === 'operator' && (extension.supervised || extension.installed || Boolean(extension.supervisorId));
  const logsForThis = logsState.name === extension.name ? logsState : null;

  return (
    <div className="inspector__section">
      {mode === 'operator' && hasActionButtons ? (
        <div className="inline-form__actions">
          {allowUiUnquarantine ? (
            <ConfirmButton
              label="Unquarantine"
              confirmPrompt={`Unquarantine ${extension.name}?`}
              confirmLabel="Unquarantine"
              variant="primary"
              loading={busy}
              onConfirm={() => onUnquarantine(extension.name)}
            />
          ) : null}
          {actions.canResume ? (
            <Button variant="primary" size="sm" loading={busy} onClick={() => onResume(extension.name)}>
              Resume
            </Button>
          ) : null}
          {actions.canPause ? (
            <Button variant="quiet" size="sm" loading={busy} onClick={() => onPause(extension.name)}>
              Pause
            </Button>
          ) : null}
          {actions.canRestart ? (
            <ConfirmButton
              label="Restart"
              confirmPrompt={`Restart ${extension.name}?`}
              confirmLabel="Restart"
              variant="quiet"
              loading={busy}
              onConfirm={() => onRestart(extension.name)}
            />
          ) : null}
        </div>
      ) : null}

      {mode === 'operator' && isQuarantined && !allowUiUnquarantine ? (
        <div className="inspector__section">
          <p className="text-muted">
            {quarantineReason
              ? 'Integrity quarantine must be cleared from the CLI after verifying the package.'
              : 'Quarantine reason is unknown. Clear it from the CLI after inspection.'}
          </p>
          <CopyField
            value={`agent-bus extension unquarantine ${extension.name}`}
            label="Copy unquarantine command"
            block
          />
        </div>
      ) : null}

      {hasFacts ? <KeyValueList items={factItems} /> : null}

      <AsyncRegion
        status={detailStatus}
        data={detail}
        isEmpty={(d) => d === null}
        empty={{ title: 'No extension detail', description: 'Extension health has not been reported yet.' }}
        error={detailError}
        onRetry={onRetry}
      >
        {(loaded) => (
          <div className="inspector__section">
            {healthItems.length > 0 ? (
              <div className="inspector__section">
                <h3>Health</h3>
                <KeyValueList items={healthItems} />
              </div>
            ) : null}
            {loaded && loaded.dlq.length > 0 ? (
              <div className="inspector__section">
                <h3>Dead letter queue</h3>
                <DataTable
                  columns={DLQ_COLUMNS}
                  rows={loaded.dlq}
                  getKey={(d) => d.id ?? `${d.seq}-${d.at ?? ''}-${d.attempts}`}
                  empty={{ title: 'No dead letters', description: '' }}
                />
              </div>
            ) : null}
            {healthItems.length === 0 && (!loaded || loaded.dlq.length === 0) ? (
              <p className="text-muted">No faults or dead letters.</p>
            ) : null}
          </div>
        )}
      </AsyncRegion>

      {showLogs ? (
        <Disclosure
          summary="Logs"
          onToggle={(open) => {
            if (open && logsState.name !== extension.name) {
              onLoadLogs(extension.name);
            }
          }}
        >
          <div className="inspector__section">
            <div className="inline-form__actions">
              <Button
                variant="quiet"
                size="sm"
                loading={logsForThis?.status === 'loading'}
                onClick={() => onLoadLogs(extension.name)}
              >
                Refresh
              </Button>
            </div>
            <AsyncRegion
              status={logsForThis ? logsForThis.status : 'loading'}
              data={logsForThis?.data ?? null}
              isEmpty={(d) => d === null}
              empty={{ title: 'No stderr lines.', description: '' }}
              error={logsForThis?.error ?? null}
              onRetry={() => onLoadLogs(extension.name)}
            >
              {(loaded) =>
                loaded && loaded.lines.length > 0 ? (
                  <pre className="log-block">{loaded.lines.join('\n')}</pre>
                ) : (
                  <p className="text-muted">No stderr lines.</p>
                )
              }
            </AsyncRegion>
          </div>
        </Disclosure>
      ) : null}
    </div>
  );
}
