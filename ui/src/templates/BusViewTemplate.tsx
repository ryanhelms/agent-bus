import type { ComponentChildren } from 'preact';

export interface BusViewTemplateProps {
  readonly header: ComponentChildren;
  readonly children: ComponentChildren;
}

/** A bus view: its head, then blocks of tables and cards that scroll. */
export function BusViewTemplate({ header, children }: BusViewTemplateProps) {
  return (
    <div className="ck-pane">
      {header}
      <div className="ck-view">
        <div className="ck-view-in">{children}</div>
      </div>
    </div>
  );
}
