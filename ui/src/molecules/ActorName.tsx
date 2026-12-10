import type { ActorKind, OperatorAttribution, SignatureState } from '../domain/types';

export interface ActorNameProps {
  readonly displayName: string;
  readonly actorKind: ActorKind;
  readonly operator?: OperatorAttribution | null;
  readonly signatureState?: SignatureState;
  readonly showSignature?: boolean;
}

export function ActorName({
  displayName,
  actorKind,
  operator = null,
  signatureState = 'none',
  showSignature = false,
}: ActorNameProps) {
  const label = actorKind === 'operator' && operator ? `@${operator.handle}` : displayName;
  const cls = `actor-name actor-name--${actorKind}`;

  return (
    <span className={cls}>
      <span>{label}</span>
      {actorKind === 'agent' && operator ? (
        <span className="actor-name__meta">operator @{operator.handle}</span>
      ) : null}
      {showSignature && signatureState !== 'none' ? (
        <span className="actor-name__meta">{signatureState}</span>
      ) : null}
    </span>
  );
}
