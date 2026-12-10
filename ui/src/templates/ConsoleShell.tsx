import type { ComponentChildren } from 'preact';
import { SkipLink } from '../atoms/Primitives';

export interface ConsoleShellProps {
  readonly topBar: ComponentChildren;
  readonly banner?: ComponentChildren;
  readonly children: ComponentChildren;
  readonly palette?: ComponentChildren;
}

export function ConsoleShell({ topBar, banner, children, palette }: ConsoleShellProps) {
  return (
    <div className="console-shell">
      <SkipLink />
      {topBar}
      <div>{banner}</div>
      <main id="main-content" className="console-shell__body">
        {children}
      </main>
      {palette}
    </div>
  );
}
