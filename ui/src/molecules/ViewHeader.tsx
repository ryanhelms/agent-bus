import type { ComponentChildren } from 'preact';
import { Button } from '../atoms/Button';
import { Mono } from '../atoms/Mono';

export interface ViewHeaderProps {
  readonly title: string;
  readonly subtitle?: string | null;
  readonly presenceLine?: string | null;
  readonly onPresenceClick?: () => void;
  readonly threadFilter?: string | null;
  readonly onClearThread?: () => void;
  readonly actions?: ComponentChildren;
}

export function ViewHeader({
  title,
  subtitle,
  presenceLine,
  onPresenceClick,
  threadFilter,
  onClearThread,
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
        {threadFilter ? (
          <div className="view-header__thread">
            <span>
              Thread <Mono value={threadFilter} />
            </span>
            {onClearThread ? (
              <Button variant="quiet" size="sm" onClick={onClearThread}>
                Clear
              </Button>
            ) : null}
          </div>
        ) : null}
      </div>
      {actions ? <div className="view-header__actions">{actions}</div> : null}
    </header>
  );
}
