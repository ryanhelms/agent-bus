import type { ComponentChildren } from 'preact';
import { Icon } from '../atoms/Icon';

export interface DisclosureProps {
  readonly summary: string;
  readonly defaultOpen?: boolean;
  readonly onToggle?: (open: boolean) => void;
  readonly children: ComponentChildren;
}

export function Disclosure({ summary, defaultOpen = false, onToggle, children }: DisclosureProps) {
  return (
    <details
      className="disclosure"
      open={defaultOpen}
      onToggle={(e) => {
        if (onToggle) onToggle(e.currentTarget.open);
      }}
    >
      <summary className="disclosure__summary">
        <Icon name="chevron" className="disclosure__chevron" />
        <span>{summary}</span>
      </summary>
      <div className="disclosure__body">{children}</div>
    </details>
  );
}
