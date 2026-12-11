import type { ComponentChildren } from 'preact';
import { useEffect, useRef } from 'preact/hooks';
import { IconButton } from '../atoms/IconButton';

export interface InspectorProps {
  readonly title: string;
  readonly onClose: () => void;
  readonly children: ComponentChildren;
}

export function Inspector({ title, onClose, children }: InspectorProps) {
  const asideRef = useRef<HTMLElement>(null);
  const openerRef = useRef<HTMLElement | null>(
    typeof document !== 'undefined' && document.activeElement instanceof HTMLElement
      ? document.activeElement
      : null,
  );

  // Update opener if selection switched from an element outside the inspector.
  if (typeof document !== 'undefined' && document.activeElement instanceof HTMLElement) {
    const active = document.activeElement;
    if (!asideRef.current?.contains(active)) {
      openerRef.current = active;
    }
  }

  useEffect(() => {
    return () => {
      const opener = openerRef.current;
      if (opener && opener.isConnected) {
        opener.focus();
      }
    };
  }, []);

  return (
    <aside ref={asideRef} className="inspector" aria-label={`Inspector: ${title}`}>
      <div className="inspector__head">
        <h2 className="inspector__title">{title}</h2>
        <IconButton icon="close" label="Close inspector" onClick={onClose} />
      </div>
      <div className="inspector__body">{children}</div>
    </aside>
  );
}
