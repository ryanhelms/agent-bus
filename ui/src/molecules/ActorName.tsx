import { Avatar } from '../atoms/Avatar';
import { avatarHostOf, avatarLetters } from '../domain/selectors';
import type { ActorKind, OperatorAttribution, SignatureState } from '../domain/types';

export interface ActorNameProps {
  readonly displayName: string;
  readonly actorKind: ActorKind;
  readonly operator?: OperatorAttribution | null;
  /** The harness id from the identity record (claude, codex, antigravity, ...). */
  readonly host?: string | null;
  readonly signatureState?: SignatureState;
  readonly showSignature?: boolean;
  readonly addressTitle?: string;
  readonly showAvatar?: boolean;
  readonly small?: boolean;
  readonly leaseActive?: boolean;
}

/** An actor: its tile and its name. Agents come first: wherever an agent speaks, its tile shows. */
export function ActorName({
  displayName,
  actorKind,
  operator = null,
  host = null,
  signatureState = 'none',
  showSignature = false,
  addressTitle,
  showAvatar = true,
  small = true,
  leaseActive = false,
}: ActorNameProps) {
  const label = displayName || (actorKind === 'operator' && operator ? `@${operator.handle}` : '');
  return (
    <span className={`actor-name actor-name--${actorKind}`} title={addressTitle}>
      {showAvatar ? (
        <Avatar
          host={avatarHostOf(actorKind, host)}
          letters={avatarLetters(label, actorKind, host)}
          small={small}
          leaseActive={leaseActive}
        />
      ) : null}
      <b className="ck-who">{label}</b>
      {actorKind === 'agent' && operator ? <span className="ck-meta">operator @{operator.handle}</span> : null}
      {showSignature && signatureState !== 'none' ? <span className="ck-meta">{signatureState}</span> : null}
    </span>
  );
}
