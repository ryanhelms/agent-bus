import type { ComponentChildren } from 'preact';

export interface TableViewTemplateProps {
  readonly header: ComponentChildren;
  readonly filters?: ComponentChildren;
  readonly notice?: ComponentChildren;
  readonly content: ComponentChildren;
  readonly inspector?: ComponentChildren;
}

export function TableViewTemplate({
  header,
  filters,
  notice,
  content,
  inspector,
}: TableViewTemplateProps) {
  const cls = inspector ? 'table-template table-template--inspector' : 'table-template';
  return (
    <div className={cls}>
      <section className="table-template__main">
        {header}
        {filters}
        {notice}
        {content}
      </section>
      {inspector}
    </div>
  );
}
