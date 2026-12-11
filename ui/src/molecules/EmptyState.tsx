import type { ComponentChildren } from 'preact';
import { CopyField } from './CopyField';

export interface EmptyStateProps {
  readonly title: string;
  readonly description: string;
  readonly command?: string;
  readonly action?: ComponentChildren;
}

export function EmptyState({ title, description, command, action }: EmptyStateProps) {
  return (
    <div className="empty-state">
      <p className="empty-state__title">{title}</p>
      <p className="empty-state__body">{description}</p>
      {command ? <CopyField value={command} label={`Copy command ${command}`} block /> : null}
      {action ? <div>{action}</div> : null}
    </div>
  );
}
