import type { ComponentChildren } from 'preact';
import { IconButton } from '../atoms/IconButton';

export interface InspectorProps {
  readonly title: string;
  readonly onClose: () => void;
  readonly children: ComponentChildren;
}

export function Inspector({ title, onClose, children }: InspectorProps) {
  return (
    <aside className="inspector" aria-label={`Inspector: ${title}`}>
      <div className="inspector__head">
        <h2 className="inspector__title">{title}</h2>
        <IconButton icon="close" label="Close inspector" onClick={onClose} />
      </div>
      <div className="inspector__body">{children}</div>
    </aside>
  );
}
