import { Marker } from '../atoms/Marker';
import { Time } from '../atoms/Time';
import { priorityOf, recordLight, type ResolvedActor } from '../domain/selectors';
import type { BusRecordItem } from '../domain/types';
import { ActorName } from '../molecules/ActorName';
import { CopyField } from '../molecules/CopyField';
import { KeyValueList, type KeyValueItem } from '../molecules/KeyValueList';
import { StateLine } from '../molecules/StateLine';

export interface RecordDetailProps {
  readonly record: BusRecordItem;
  readonly actors: ReadonlyMap<string, ResolvedActor>;
}

export function RecordDetail({ record, actors }: RecordDetailProps) {
  const actor = (addr: string | null) => {
    if (!addr) return null;
    const a = actors.get(addr);
    return (
      <ActorName
        displayName={a?.displayName ?? addr}
        actorKind={a?.actorKind ?? 'agent'}
        operator={a?.operator ?? null}
        host={a?.host ?? null}
        addressTitle={addr}
      />
    );
  };
  const items: KeyValueItem[] = [
    { term: 'Id', value: <CopyField value={record.id} label="Copy record id" truncate={16} /> },
    { term: 'Marker', value: <Marker marker={record.marker} priority={priorityOf({ marker: record.marker, needs: 'none', timedOut: false })} /> },
    { term: 'State', value: <StateLine state={recordLight(record.state)} word={record.state} /> },
    { term: 'From', value: actor(record.from) },
    { term: 'Target', value: record.targetIssue, mono: true },
    { term: 'Target from', value: record.targetFrom },
    { term: 'Claimed by', value: actor(record.claimedBy) },
    { term: 'Lease until', value: record.leaseUntil ? <Time iso={record.leaseUntil} /> : null },
    { term: 'Updated', value: record.updatedAt ? <Time iso={record.updatedAt} /> : null },
    { term: 'Attempts', value: record.attempts > 0 ? String(record.attempts) : null, mono: true },
    { term: 'Last error', value: record.lastError, tone: 'fail' },
    {
      term: 'Refs',
      value:
        record.refs.length > 0 ? (
          <div className="ab-stack-v">
            {record.refs.map((ref) => (
              <CopyField key={ref} value={ref} label={`Copy ref ${ref}`} truncate={16} />
            ))}
          </div>
        ) : null,
    },
  ];
  return (
    <section className="ck-sec">
      <h3 className="ck-sec-t">{record.subject || record.marker}</h3>
      <KeyValueList items={items} />
    </section>
  );
}
