import type { ComponentChildren } from 'preact';
import { Mono } from '../atoms/Mono';

export interface KeyValueItem {
  readonly term: string;
  readonly value: ComponentChildren;
  readonly mono?: boolean;
}

export interface KeyValueListProps {
  readonly items: readonly KeyValueItem[];
}

function isAbsentValue(value: ComponentChildren): boolean {
  if (value === null || value === undefined || value === false) return true;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed === '' || trimmed.toLowerCase() === 'none';
  }
  return false;
}

export function KeyValueList({ items }: KeyValueListProps) {
  const present = items.filter((item) => !isAbsentValue(item.value));
  if (present.length === 0) return null;
  return (
    <dl className="kv-list">
      {present.map((item) => (
        <div key={item.term} style={{ display: 'contents' }}>
          <dt className="kv-list__term">{item.term}</dt>
          <dd className="kv-list__value">
            {item.mono && typeof item.value === 'string' ? <Mono value={item.value} /> : item.value}
          </dd>
        </div>
      ))}
    </dl>
  );
}
