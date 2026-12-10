import type { ComponentChildren } from 'preact';

export interface WorkspaceTemplateProps {
  readonly rail: ComponentChildren;
  readonly header: ComponentChildren;
  readonly timeline: ComponentChildren;
  readonly composer?: ComponentChildren;
  readonly inspector?: ComponentChildren;
}

export function WorkspaceTemplate({
  rail,
  header,
  timeline,
  composer,
  inspector,
}: WorkspaceTemplateProps) {
  const cls = inspector ? 'workspace-template workspace-template--inspector' : 'workspace-template';
  return (
    <div className={cls}>
      {rail}
      <section className="workspace-template__stage">
        {header}
        {timeline}
        {composer}
      </section>
      {inspector}
    </div>
  );
}
