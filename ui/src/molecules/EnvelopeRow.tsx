import { useState } from 'preact/hooks';
import { Badge } from '../atoms/Badge';
import { Time } from '../atoms/Time';
import { formatAbsoluteTime } from '../domain/selectors';
import type { EnvelopeRecord } from '../domain/types';
import { ActorName } from './ActorName';

export interface EnvelopeRowProps {
  readonly envelope: EnvelopeRecord;
  readonly displayName: string;
  readonly selected: boolean;
  readonly showHeld?: boolean;
  readonly parentSubject?: string | null;
  readonly onSelect: (id: string) => void;
  readonly onJumpParent?: (id: string) => void;
}

export function EnvelopeRow({
  envelope,
  displayName,
  selected,
  showHeld = false,
  parentSubject,
  onSelect,
  onJumpParent,
}: EnvelopeRowProps) {
  const [expanded, setExpanded] = useState(false);
  const longBody = envelope.body.length > 220 || envelope.body.split('\n').length > 3;

  const expiresLabel = envelope.expiresAt ? formatAbsoluteTime(envelope.expiresAt) : '';

  const hasFoot =
    envelope.needs !== 'none' ||
    Boolean(envelope.replyTo) ||
    envelope.refs.length > 0 ||
    showHeld ||
    Boolean(expiresLabel) ||
    longBody;

  return (
    <article className={selected ? 'envelope-row envelope-row--selected' : 'envelope-row'}>
      <button
        type="button"
        className="envelope-row__select"
        aria-pressed={selected ? 'true' : 'false'}
        onClick={() => onSelect(envelope.id)}
      >
        <Time iso={envelope.ts} />
        <ActorName
          displayName={displayName}
          actorKind={envelope.actorKind}
          operator={envelope.operator}
        />
        <span className="envelope-row__marker">{envelope.marker}</span>
        {envelope.subject ? <span className="envelope-row__subject">{envelope.subject}</span> : null}
      </button>

      {envelope.body ? (
        <p className={expanded ? 'envelope-row__body envelope-row__body--expanded' : 'envelope-row__body'}>
          {envelope.body}
        </p>
      ) : null}

      {hasFoot ? (
        <div className="envelope-row__foot">
          {envelope.needs === 'answer' ? <Badge tone="warn">needs answer</Badge> : null}
          {envelope.needs === 'ack' ? <Badge tone="warn">needs ack</Badge> : null}
          {envelope.replyTo ? (
            <button
              type="button"
              className="envelope-row__link"
              onClick={() => onJumpParent?.(envelope.replyTo!)}
            >
              reply to {parentSubject || envelope.replyTo.slice(0, 8)}
            </button>
          ) : null}
          {envelope.refs.length > 0 ? (
            <span className="text-muted">
              {envelope.refs.length} {envelope.refs.length === 1 ? 'ref' : 'refs'}
            </span>
          ) : null}
          {showHeld ? <span className="text-muted">held for quiet hours</span> : null}
          {expiresLabel ? <span className="text-muted">expires {expiresLabel}</span> : null}
          {longBody ? (
            <button
              type="button"
              className="envelope-row__link"
              onClick={() => setExpanded((v) => !v)}
            >
              {expanded ? 'Show less' : 'Show all'}
            </button>
          ) : null}
        </div>
      ) : null}
    </article>
  );
}
