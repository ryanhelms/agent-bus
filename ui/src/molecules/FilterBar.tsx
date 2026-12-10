import { Select, type SelectOption } from '../atoms/Select';
import { Field } from './Field';

export interface FilterDef<TKey extends string = string> {
  readonly key: TKey;
  readonly label: string;
  readonly value: string;
  readonly options: readonly SelectOption[];
}

export interface FilterBarProps<TKey extends string = string> {
  readonly filters: readonly FilterDef<TKey>[];
  readonly onChange: (key: TKey, value: string) => void;
}

export function FilterBar<TKey extends string = string>({ filters, onChange }: FilterBarProps<TKey>) {
  if (filters.length === 0) return null;
  return (
    <div className="filter-bar" role="search" aria-label="View filters">
      {filters.map((f) => (
        <div key={f.key} className="filter-bar__item">
          <Field id={`filter-${f.key}`} label={f.label}>
            <Select
              id={`filter-${f.key}`}
              value={f.value}
              options={f.options}
              onValueChange={(next) => onChange(f.key, next)}
            />
          </Field>
        </div>
      ))}
    </div>
  );
}
