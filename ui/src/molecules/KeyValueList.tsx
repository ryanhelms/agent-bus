import type { ComponentChildren } from 'preact';
import { Mono } from '../atoms/Mono';

export interface KeyValueItem {
  readonly term: string;
  readonly value: ComponentChildren;
  readonly mono?: boolean;
  readonly tone?: 'fail';
}

export interface KeyValueListProps {
  readonly items: readonly KeyValueItem[];
  /** Lays the facts out in one wrapping row (cards) instead of a column. */
  readonly inline?: boolean;
}

function isAbsentValue(value: ComponentChildren): boolean {
  if (value === null || value === undefined || value === false) return true;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed === '' || trimmed.toLowerCase() === 'none';
  }
  return false;
}

/** Facts. A fact with no value is left out, so the list never shows an empty row. */
export function KeyValueList({ items, inline = false }: KeyValueListProps) {
  const present = items.filter((item) => !isAbsentValue(item.value));
  if (present.length === 0) return null;
  return (
    <dl className={inline ? 'ck-kv ck-kv-row' : 'ck-kv'}>
      {present.map((item) => (
        <div key={item.term}>
          <dt>{item.term}</dt>
          <dd className={item.tone === 'fail' ? 'is-fail' : undefined}>
            {item.mono && typeof item.value === 'string' ? <Mono value={item.value} /> : item.value}
          </dd>
        </div>
      ))}
    </dl>
  );
}
