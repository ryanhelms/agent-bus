import { Mono } from '../atoms/Mono';
import { Time } from '../atoms/Time';
import { formatAbsoluteTime } from '../domain/selectors';
import type { EnrollRequest } from '../domain/types';
import { CopyField } from '../molecules/CopyField';
import { DataTable, type TableColumn } from '../molecules/DataTable';
import { KeyValueList } from '../molecules/KeyValueList';
import { ViewHeader } from '../molecules/ViewHeader';
import { Inspector } from '../organisms/Inspector';
import {
  loadErrorSignal,
  loadStatusSignal,
  refreshSnapshot,
  routeSignal,
  selectItem,
  snapshotSignal,
} from '../state/store';
import { TableViewTemplate } from '../templates/TableViewTemplate';

// G9: Omit Request id from table so full 8-word fingerprints fit cleanly on one line.
const ENROLL_COLUMNS: readonly TableColumn<EnrollRequest>[] = [
  { key: 'requester', header: 'Requester', render: (r) => <Mono value={r.requester} ellipsis /> },
  { key: 'host', header: 'Host', render: (r) => r.host },
  { key: 'fingerprint', header: 'Fingerprint', render: (r) => <Mono value={r.fingerprint} /> },
  {
    key: 'requested',
    header: 'Requested',
    render: (r) => <Time iso={r.requestedAt} emptyCell />,
    hasValue: (r) => Boolean(r.requestedAt),
  },
  {
    key: 'expires',
    header: 'Expires',
    render: (r) => <Time iso={r.expiresAt} emptyCell />,
    hasValue: (r) => Boolean(r.expiresAt),
  },
];

export function EnrollmentPage() {
  const snap = snapshotSignal.value;
  const status = loadStatusSignal.value;
  const error = loadErrorSignal.value;
  const route = routeSignal.value;

  const auto = snap?.enrollment.autoRelease ?? { enabled: false, until: null };
  const pending = snap?.enrollment.pending ?? [];

  const untilTime = formatAbsoluteTime(auto.until);
  const autoLine = auto.enabled
    ? untilTime
      ? `Auto-release on, until ${untilTime}`
      : 'Auto-release on'
    : 'Auto-release off';

  const sel = route.selection;
  const selected =
    sel?.kind === 'enroll'
      ? pending.find((r) => r.id === sel.id) ?? null
      : null;

  return (
    <TableViewTemplate
      header={<ViewHeader title="Enrollment" subtitle="Out-of-band identity enrollment requests (CLI approval only)" />}
      notice={<p className="page-note">{autoLine}</p>}
      content={
        <DataTable
          columns={ENROLL_COLUMNS}
          rows={pending}
          getKey={(r) => r.id}
          status={status}
          error={error}
          selectedKey={selected?.id ?? null}
          onSelect={(r) => selectItem({ kind: 'enroll', id: r.id })}
          onRetry={() => void refreshSnapshot()}
          empty={{
            title: 'No pending enrollment requests',
            description: 'Pending v2 enrollment requests appear here for out-of-band fingerprint verification.',
            command: 'agent-bus enroll pending',
          }}
        />
      }
      inspector={
        selected ? (
          <Inspector title={selected.requester} onClose={() => selectItem(null)}>
            <div className="inspector__section">
              <KeyValueList
                items={[
                  { term: 'Request', value: selected.id, mono: true },
                  { term: 'Requester', value: selected.requester, mono: true },
                  { term: 'Fingerprint', value: selected.fingerprint, mono: true },
                ]}
              />
              <div className="inspector__section">
                <h3>Approve via CLI</h3>
                <CopyField
                  block
                  value={`agent-bus enroll approve ${selected.id}`}
                  label="Copy enrollment approve command"
                />
              </div>
            </div>
          </Inspector>
        ) : null
      }
    />
  );
}
