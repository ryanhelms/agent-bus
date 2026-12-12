import type { ComponentChildren } from 'preact';
import { Button } from '../atoms/Button';
import { Mono } from '../atoms/Mono';

export interface ViewHeaderProps {
  readonly title: ComponentChildren;
  readonly subtitle?: ComponentChildren;
  readonly threadFilter?: string | null;
  readonly onClearThread?: () => void;
  readonly actions?: ComponentChildren;
}

/** The head of a view: its name, one line about it, and its controls. */
export function ViewHeader({ title, subtitle, threadFilter, onClearThread, actions }: ViewHeaderProps) {
  return (
    <header className="ck-head grid-bg">
      <div className="ck-head-t">
        <h1>{title}</h1>
        {subtitle ? <p>{subtitle}</p> : null}
        {threadFilter ? (
          <p className="ab-head-thread">
            <span>
              Thread <Mono value={threadFilter} />
            </span>
            {onClearThread ? (
              <Button size="sm" onClick={onClearThread}>
                Show the whole conversation
              </Button>
            ) : null}
          </p>
        ) : null}
      </div>
      {actions ? <div className="ck-head-e">{actions}</div> : null}
    </header>
  );
}
