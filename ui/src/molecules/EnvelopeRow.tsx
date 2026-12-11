import { useState } from 'preact/hooks';
import { Badge } from '../atoms/Badge';
import { Time } from '../atoms/Time';
import { formatAbsoluteTime } from '../domain/selectors';
import type { ActorKind, EnvelopeRecord, OperatorAttribution } from '../domain/types';
import { ActorName } from './ActorName';

export interface ParentActorCue {
  readonly id: string;
  readonly displayName: string;
  readonly actorKind: ActorKind;
  readonly operator: OperatorAttribution | null;
}

export interface EnvelopeRowProps {
  readonly envelope: EnvelopeRecord;
  readonly displayName: string;
  readonly selected: boolean;
  readonly nested?: boolean;
  readonly highlighted?: boolean;
  readonly showHeld?: boolean;
  readonly rootSubject?: string | null;
  readonly parentSubject?: string | null;
  readonly parentActor?: ParentActorCue | null;
  readonly onSelect: (id: string) => void;
  readonly onJumpParent?: (id: string) => void;
}

export function EnvelopeRow({
  envelope,
  displayName,
  selected,
  nested = false,
  highlighted = false,
  showHeld = false,
  rootSubject,
  parentSubject,
  parentActor,
  onSelect,
  onJumpParent,
}: EnvelopeRowProps) {
  const [expanded, setExpanded] = useState(false);
  const longBody = envelope.body.length > 220 || envelope.body.split('\n').length > 3;

  const expiresLabel = envelope.expiresAt ? formatAbsoluteTime(envelope.expiresAt) : '';

  const normalizedSubject = envelope.subject.trim().toLowerCase();
  const normalizedRootSubject = rootSubject?.trim().toLowerCase() ?? '';
  const showSubject =
    Boolean(envelope.subject.trim()) &&
    !(nested && Boolean(normalizedRootSubject) && normalizedSubject === normalizedRootSubject);

  const showOrphanReplyLink = !nested && Boolean(envelope.replyTo);
  const showNestedParentCue = nested && Boolean(parentActor);

  const hasFoot =
    envelope.needs !== 'none' ||
    showOrphanReplyLink ||
    showNestedParentCue ||
    envelope.refs.length > 0 ||
    showHeld ||
    Boolean(expiresLabel) ||
    longBody;

  const rowClasses = [
    'envelope-row',
    nested ? 'envelope-row--nested' : '',
    selected ? 'envelope-row--selected' : '',
    highlighted ? 'envelope-row--highlighted' : '',
  ]
    .filter(Boolean)
    .join(' ');

  return (
    <article className={rowClasses}>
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
        {showSubject ? <span className="envelope-row__subject">{envelope.subject}</span> : null}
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
          {showOrphanReplyLink ? (
            <button
              type="button"
              className="envelope-row__link"
              onClick={() => onJumpParent?.(envelope.replyTo!)}
            >
              reply to {parentSubject || envelope.replyTo!.slice(0, 8)}
            </button>
          ) : null}
          {showNestedParentCue && parentActor ? (
            <button
              type="button"
              className="envelope-row__link envelope-row__parent-cue"
              onClick={() => onJumpParent?.(parentActor.id)}
            >
              <span className="envelope-row__parent-prefix">reply to</span>{' '}
              <ActorName
                displayName={parentActor.displayName}
                actorKind={parentActor.actorKind}
                operator={parentActor.operator}
              />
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
