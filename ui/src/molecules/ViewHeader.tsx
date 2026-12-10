import type { ComponentChildren } from 'preact';

export interface ViewHeaderProps {
  readonly title: string;
  readonly subtitle?: string | null;
  readonly presenceLine?: string | null;
  readonly onPresenceClick?: () => void;
  readonly actions?: ComponentChildren;
}

export function ViewHeader({
  title,
  subtitle,
  presenceLine,
  onPresenceClick,
  actions,
}: ViewHeaderProps) {
  return (
    <header className="view-header">
      <div className="view-header__text">
        <h1>{title}</h1>
        {subtitle ? <p className="view-header__sub">{subtitle}</p> : null}
        {presenceLine ? (
          onPresenceClick ? (
            <button type="button" className="view-header__presence" onClick={onPresenceClick}>
              {presenceLine}
            </button>
          ) : (
            <span className="view-header__sub">{presenceLine}</span>
          )
        ) : null}
      </div>
      {actions ? <div className="view-header__actions">{actions}</div> : null}
    </header>
  );
}
