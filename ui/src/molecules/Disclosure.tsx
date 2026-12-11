import type { ComponentChildren } from 'preact';

export interface DisclosureProps {
  readonly summary: string;
  readonly defaultOpen?: boolean;
  readonly className?: string;
  readonly onToggle?: (open: boolean) => void;
  readonly children: ComponentChildren;
}

/** A row that opens. */
export function Disclosure({ summary, defaultOpen = false, className, onToggle, children }: DisclosureProps) {
  return (
    <details
      className={className ? `ck-disc ${className}` : 'ck-disc'}
      open={defaultOpen}
      onToggle={(e) => {
        if (onToggle) onToggle(e.currentTarget.open);
      }}
    >
      <summary>{summary}</summary>
      <div className="ab-disc-b">{children}</div>
    </details>
  );
}
