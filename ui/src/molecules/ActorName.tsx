import type { ActorKind, OperatorAttribution, SignatureState } from '../domain/types';

export interface ActorNameProps {
  readonly displayName: string;
  readonly actorKind: ActorKind;
  readonly operator?: OperatorAttribution | null;
  readonly signatureState?: SignatureState;
  readonly showSignature?: boolean;
  readonly addressTitle?: string;
}

export function ActorName({
  displayName,
  actorKind,
  operator = null,
  signatureState = 'none',
  showSignature = false,
  addressTitle,
}: ActorNameProps) {
  const label =
    displayName || (actorKind === 'operator' && operator ? `@${operator.handle}` : '');
  const cls = `actor-name actor-name--${actorKind}`;

  return (
    <span className={cls} title={addressTitle}>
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
