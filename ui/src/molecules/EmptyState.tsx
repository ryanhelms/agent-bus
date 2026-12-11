import type { ComponentChildren } from 'preact';
import { CopyField } from './CopyField';

export interface EmptyStateProps {
  readonly title: string;
  readonly description?: string;
  readonly command?: string;
  readonly action?: ComponentChildren;
  /** Heading level inside a panel or section. */
  readonly level?: 2 | 3;
}

/** An empty state says what will appear here and what to do next. It never renders an empty paragraph. */
export function EmptyState({ title, description, command, action, level = 2 }: EmptyStateProps) {
  const Heading = level === 3 ? 'h3' : 'h2';
  const body = description?.trim() ?? '';
  return (
    <div className="ck-empty">
      <Heading>{title}</Heading>
      {body ? <p>{body}</p> : null}
      {command ? <CopyField value={command} label={`Copy command ${command}`} block /> : null}
      {action ? <div className="ab-empty-act">{action}</div> : null}
    </div>
  );
}
