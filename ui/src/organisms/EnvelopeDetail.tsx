import { Button } from '../atoms/Button';
import { Marker } from '../atoms/Marker';
import { Mono } from '../atoms/Mono';
import { Time } from '../atoms/Time';
import { priorityOf } from '../domain/selectors';
import type { EnvelopeRecord } from '../domain/types';
import { ActorName } from '../molecules/ActorName';
import { CopyField } from '../molecules/CopyField';
import { Disclosure } from '../molecules/Disclosure';
import { KeyValueList, type KeyValueItem } from '../molecules/KeyValueList';

export interface EnvelopeDetailProps {
  readonly envelope: EnvelopeRecord;
  readonly displayName: string;
  readonly canReply?: boolean;
  readonly canAck?: boolean;
  readonly ackBusy?: boolean;
  readonly waiting?: boolean;
  readonly showDelivery?: boolean;
  readonly activeThreadFilter?: string | null;
  readonly onReply?: (id: string) => void;
  readonly onAck?: (id: string) => void;
  readonly onShowThread?: (thread: string) => void;
}

export function EnvelopeDetail({
  envelope,
  displayName,
  canReply = false,
  canAck = false,
  ackBusy = false,
  waiting = false,
  showDelivery = false,
  activeThreadFilter = null,
  onReply,
  onAck,
  onShowThread,
}: EnvelopeDetailProps) {
  const fromNode = (
    <ActorName
      displayName={displayName}
      actorKind={envelope.actorKind}
      operator={envelope.operator}
      signatureState={envelope.signatureState}
      showSignature
    />
  );

  const showRoom = Boolean(envelope.room && envelope.to !== envelope.room && envelope.to !== `room:${envelope.room}`);
  const showProtocol = Boolean(envelope.protocol && envelope.protocol.id && envelope.protocol.sequence > 0);

  const operatorLabel = envelope.operator
    ? envelope.operator.name && envelope.operator.name !== envelope.operator.handle
      ? `${envelope.operator.name} (@${envelope.operator.handle})`
      : `@${envelope.operator.handle}`
    : null;

  const items: KeyValueItem[] = [
    { term: 'Id', value: <CopyField value={envelope.id} label="Copy envelope id" truncate={16} /> },
    { term: 'From', value: fromNode },
    { term: 'Operator', value: operatorLabel },
    {
      term: 'Address',
      value: <CopyField value={envelope.from} label="Copy sender address" truncate={16} />,
    },
    { term: 'To', value: envelope.to || null, mono: Boolean(envelope.to) },
    { term: 'Room', value: showRoom ? `#${envelope.room}` : null },
    {
      term: 'Thread',
      value: envelope.thread ? (
        <span className="ab-inline-v">
          <Mono value={envelope.thread} />
          {onShowThread && activeThreadFilter !== envelope.thread ? (
            <button
              type="button"
              className="ck-mini"
              onClick={() => onShowThread(envelope.thread!)}
            >
              Show thread
            </button>
          ) : null}
        </span>
      ) : null,
    },
    {
      term: 'Reply to',
      value: envelope.replyTo ? <CopyField value={envelope.replyTo} label="Copy parent envelope id" truncate={16} /> : null,
    },
    { term: 'Needs', value: envelope.needs !== 'none' ? envelope.needs : null },
    {
      term: 'Refs',
      value:
        envelope.refs.length > 0 ? (
          <div className="ab-stack-v">
            {envelope.refs.map((ref) => (
              <CopyField key={ref} value={ref} label={`Copy ref ${ref}`} truncate={16} />
            ))}
          </div>
        ) : null,
    },
    {
      term: 'TTL',
      value:
        envelope.ttl !== null ? (
          <span>
            {envelope.ttl}s{envelope.expiresAt ? <> (expires <Time iso={envelope.expiresAt} />)</> : null}
          </span>
        ) : null,
    },
    {
      term: 'Protocol',
      value: showProtocol ? <Mono value={`${envelope.protocol!.id} seq ${envelope.protocol!.sequence}`} /> : null,
    },
    {
      term: 'Via',
      value: envelope.via.length > 0 ? <Mono value={envelope.via.join(' -> ')} /> : null,
    },
    {
      term: 'Delivery',
      value: showDelivery
        ? envelope.handled
          ? 'acked'
          : envelope.held
            ? 'held for quiet hours'
            : 'pending'
        : null,
    },
  ];

  const fieldEntries: KeyValueItem[] = Object.entries(envelope.fields).map(([k, v]) => ({
    term: k,
    value: v,
    mono: true,
  }));

  return (
    <>
      <section className="ck-sec">
        <p className="ck-sec-t">
          <Marker marker={envelope.marker} priority={priorityOf(envelope)} />
          <span>{envelope.subject || 'No subject'}</span>
        </p>
        {envelope.body ? <p className="ck-text">{envelope.body}</p> : null}
        {(canReply && onReply) || (canAck && onAck) ? (
          <div className="actions">
            {canReply && onReply ? (
              <Button size="sm" variant="primary" onClick={() => onReply(envelope.id)}>
                {waiting ? 'Answer' : 'Reply'}
              </Button>
            ) : null}
            {canAck && onAck ? (
              <Button size="sm" loading={ackBusy} onClick={() => onAck(envelope.id)}>
                Ack
              </Button>
            ) : null}
          </div>
        ) : null}
      </section>
      <section className="ck-sec">
        <h3 className="label">Envelope</h3>
        <KeyValueList items={items} />
      </section>
      {fieldEntries.length > 0 ? (
        <section className="ck-sec">
          <h3 className="label">Fields</h3>
          <KeyValueList items={fieldEntries} />
        </section>
      ) : null}
      <section className="ck-sec">
        <Disclosure summary="Raw JSON">
          <pre className="ab-json">{JSON.stringify(envelope, null, 2)}</pre>
        </Disclosure>
      </section>
    </>
  );
}
