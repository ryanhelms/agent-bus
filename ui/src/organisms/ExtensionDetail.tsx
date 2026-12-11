import { Button } from '../atoms/Button';
import { Mono } from '../atoms/Mono';
import { Time } from '../atoms/Time';
import type {
  AsyncStatus,
  ExtensionDetailPayload,
  ExtensionDlqEntry,
  ExtensionRecord,
  UiMode,
} from '../domain/types';
import { AsyncRegion } from '../molecules/AsyncRegion';
import { DataTable, type TableColumn } from '../molecules/DataTable';
import { KeyValueList, type KeyValueItem } from '../molecules/KeyValueList';

export interface ExtensionDetailProps {
  readonly extension: ExtensionRecord;
  readonly detailStatus: AsyncStatus;
  readonly detail: ExtensionDetailPayload | null;
  readonly detailError: string | null;
  readonly mode: UiMode;
  readonly busy: boolean;
  readonly onRetry: () => void;
  readonly onPause: (name: string) => void;
  readonly onResume: (name: string) => void;
}

const DLQ_COLUMNS: readonly TableColumn<ExtensionDlqEntry>[] = [
  { key: 'seq', header: 'Seq', render: (e) => <Mono value={String(e.seq)} /> },
  { key: 'error', header: 'Error', render: (e) => e.error },
  { key: 'at', header: 'At', render: (e) => <Time iso={e.at} emptyCell />, hasValue: (e) => Boolean(e.at) },
  { key: 'attempts', header: 'Attempts', render: (e) => String(e.attempts) },
];

export function ExtensionDetail({
  extension,
  detailStatus,
  detail,
  detailError,
  mode,
  busy,
  onRetry,
  onPause,
  onResume,
}: ExtensionDetailProps) {
  const healthItems: KeyValueItem[] = detail
    ? Object.entries(detail.health).map(([k, v]) => ({
        term: k,
        value: v,
        mono: k === 'Events written' || (k === 'Last error' && /^[a-z0-9_]+$/.test(v)),
      }))
    : [];

  return (
    <div className="inspector__section">
      {mode === 'operator' ? (
        <div className="inline-form__actions">
          {extension.state === 'paused' ? (
            <Button variant="primary" size="sm" loading={busy} onClick={() => onResume(extension.name)}>
              Resume
            </Button>
          ) : (
            <Button variant="quiet" size="sm" loading={busy} onClick={() => onPause(extension.name)}>
              Pause
            </Button>
          )}
        </div>
      ) : null}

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
    </div>
  );
}
