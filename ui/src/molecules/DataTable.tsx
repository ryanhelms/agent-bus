import type { ComponentChildren } from 'preact';
import type { AsyncStatus } from '../domain/types';
import { AsyncRegion } from './AsyncRegion';
import type { EmptyStateProps } from './EmptyState';

export interface TableColumn<TRow> {
  readonly key: string;
  readonly header: string;
  readonly render: (row: TRow) => ComponentChildren;
  /** Optional predicate; when provided, DataTable hides the column if every row returns false. */
  readonly hasValue?: (row: TRow) => boolean;
}

export interface DataTableProps<TRow> {
  readonly caption?: string;
  readonly columns: readonly TableColumn<TRow>[];
  readonly rows: readonly TRow[];
  readonly getKey: (row: TRow) => string;
  readonly status?: AsyncStatus;
  readonly error?: string | null;
  readonly empty: EmptyStateProps;
  readonly selectedKey?: string | null;
  readonly fit?: boolean;
  readonly onSelect?: (row: TRow) => void;
  readonly onRetry?: () => void;
}

export function DataTable<TRow>({
  caption,
  columns,
  rows,
  getKey,
  status = 'ready',
  error = null,
  empty,
  selectedKey = null,
  fit,
  onSelect,
  onRetry,
}: DataTableProps<TRow>) {
  return (
    <AsyncRegion
      status={status}
      data={rows}
      isEmpty={(list) => list.length === 0}
      empty={empty}
      error={error}
      {...(onRetry ? { onRetry } : {})}
    >
      {(items) => {
        const visibleColumns = columns.filter(
          (col) => !col.hasValue || items.some((row) => col.hasValue!(row)),
        );
        const fitNarrow = fit ?? visibleColumns.length <= 3;
        return (
          <div className="data-table-wrap">
            <table className={fitNarrow ? 'data-table data-table--fit' : 'data-table'}>
              {caption ? <caption>{caption}</caption> : null}
              <thead>
                <tr>
                  {visibleColumns.map((col) => (
                    <th key={col.key} scope="col">
                      {col.header}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {items.map((row) => {
                  const key = getKey(row);
                  const selected = selectedKey !== null && key === selectedKey;
                  const rowCls = [
                    onSelect ? 'data-table__row--interactive' : '',
                    selected ? 'data-table__row--selected' : '',
                  ]
                    .filter(Boolean)
                    .join(' ');
                  return (
                    <tr
                      key={key}
                      className={rowCls || undefined}
                      tabIndex={onSelect ? 0 : undefined}
                      aria-selected={onSelect ? (selected ? 'true' : 'false') : undefined}
                      onClick={onSelect ? () => onSelect(row) : undefined}
                      onKeyDown={
                        onSelect
                          ? (e) => {
                              if (e.key === 'Enter' || e.key === ' ') {
                                e.preventDefault();
                                onSelect(row);
                              }
                            }
                          : undefined
                      }
                    >
                      {visibleColumns.map((col) => (
                        <td key={col.key} data-label={col.header}>
                          {col.render(row)}
                        </td>
                      ))}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        );
      }}
    </AsyncRegion>
  );
}
