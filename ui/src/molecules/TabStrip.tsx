import { useEffect, useRef } from 'preact/hooks';
import { Count } from '../atoms/Count';

export interface TabDef<TId extends string> {
  readonly id: TId;
  readonly label: string;
  readonly count?: number;
  readonly countTone?: 'neutral' | 'warn' | 'bad';
}

export interface TabStripProps<TId extends string> {
  readonly label: string;
  readonly tabs: readonly TabDef<TId>[];
  readonly activeId: TId;
  readonly onSelect: (id: TId) => void;
}

export function TabStrip<TId extends string>({ label, tabs, activeId, onSelect }: TabStripProps<TId>) {
  const listRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const activeEl = listRef.current?.querySelector<HTMLElement>('[aria-selected="true"]');
    if (activeEl && typeof activeEl.scrollIntoView === 'function') {
      activeEl.scrollIntoView({ inline: 'nearest', block: 'nearest' });
    }
  }, [activeId]);

  return (
    <div ref={listRef} className="tab-strip" role="tablist" aria-label={label}>
      {tabs.map((tab) => {
        const selected = tab.id === activeId;
        const showCount = typeof tab.count === 'number' && tab.count > 0;
        return (
          <button
            key={tab.id}
            type="button"
            role="tab"
            className="tab-strip__tab"
            aria-selected={selected ? 'true' : 'false'}
            onClick={() => onSelect(tab.id)}
          >
            <span>{tab.label}</span>
            {showCount ? (
              <Count
                value={tab.count!}
                label={`${tab.count} ${tab.label.toLowerCase()} attention items`}
                {...(tab.countTone ? { tone: tab.countTone } : {})}
              />
            ) : null}
          </button>
        );
      })}
    </div>
  );
}
