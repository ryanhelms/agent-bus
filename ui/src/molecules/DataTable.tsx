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
  readonly numeric?: boolean;
  /** Hides the header text visually (for an actions column) while keeping it for screen readers. */
  readonly srHeader?: boolean;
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
  readonly onSelect?: (row: TRow) => void;
  readonly onRetry?: () => void;
}

const INTERACTIVE = 'button, a, input, select, textarea, summary';

/**
 * A plain table. A selectable row gets a real button in its first cell with
 * aria-pressed, so keyboard and screen reader users can select it; the row
 * itself is not a fake control.
 */
export function DataTable<TRow>({
  caption,
  columns,
  rows,
  getKey,
  status = 'ready',
  error = null,
  empty,
  selectedKey = null,
  onSelect,
  onRetry,
}: DataTableProps<TRow>) {
  return (
    <AsyncRegion
      status={status}
      data={rows}
      isEmpty={(list) => list.length === 0}
      empty={{ level: 3, ...empty }}
      error={error}
      {...(onRetry ? { onRetry } : {})}
    >
      {(items) => {
        const visibleColumns = columns.filter(
          (col) => !col.hasValue || items.some((row) => col.hasValue!(row)),
        );
        return (
          <div className="tbl ck-tbl">
            <table>
              {caption ? <caption className="sr-only">{caption}</caption> : null}
              <thead>
                <tr>
                  {visibleColumns.map((col) => (
                    <th key={col.key} scope="col" className={col.numeric ? 'num' : undefined}>
                      {col.srHeader ? <span className="sr-only">{col.header}</span> : col.header}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {items.map((row, rowIdx) => {
                  const key = getKey(row);
                  const selected = selectedKey !== null && key === selectedKey;
                  return (
                    <tr
                      key={key}
                      className={selected ? 'is-sel' : undefined}
                      style={{ '--i': String(Math.min(rowIdx, 12)) }}
                      onClick={
                        onSelect
                          ? (e) => {
                              const target = e.target as HTMLElement | null;
                              if (target?.closest(INTERACTIVE)) return;
                              onSelect(row);
                            }
                          : undefined
                      }
                    >
                      {visibleColumns.map((col, colIdx) => (
                        <td key={col.key} className={col.numeric ? 'num' : undefined}>
                          {colIdx === 0 && onSelect ? (
                            <button
                              type="button"
                              className="ck-id"
                              aria-pressed={selected ? 'true' : 'false'}
                              onClick={() => onSelect(row)}
                            >
                              {col.render(row)}
                            </button>
                          ) : (
                            col.render(row)
                          )}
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
