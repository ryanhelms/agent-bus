import type { ComponentChildren } from 'preact';
import { useEffect, useRef, useState } from 'preact/hooks';
import { Button } from '../atoms/Button';
import type { ActorKind, AsyncStatus, PriorityClass } from '../domain/types';
import { AsyncRegion } from '../molecules/AsyncRegion';
import type { EmptyStateProps } from '../molecules/EmptyState';

export interface BusTimelineProps<TItem> {
  readonly items: readonly TItem[];
  readonly getKey: (item: TItem) => string;
  readonly actorTone: (item: TItem) => ActorKind;
  readonly priorityWeight: (item: TItem) => PriorityClass;
  readonly renderRow: (item: TItem) => ComponentChildren;
  readonly status: AsyncStatus;
  readonly error: string | null;
  readonly empty: EmptyStateProps;
  readonly onRetry?: () => void;
}

export function BusTimeline<TItem>({
  items,
  getKey,
  actorTone,
  priorityWeight,
  renderRow,
  status,
  error,
  empty,
  onRetry,
}: BusTimelineProps<TItem>) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const pinnedRef = useRef(true);
  const prevLenRef = useRef(items.length);
  const [unseenCount, setUnseenCount] = useState(0);

  const handleScroll = (): void => {
    const el = scrollRef.current;
    if (!el) return;
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    const atBottom = distanceFromBottom <= 36;
    pinnedRef.current = atBottom;
    if (atBottom && unseenCount > 0) {
      setUnseenCount(0);
    }
  };

  useEffect(() => {
    const delta = items.length - prevLenRef.current;
    prevLenRef.current = items.length;
    const el = scrollRef.current;
    if (!el) return;

    if (pinnedRef.current) {
      el.scrollTop = el.scrollHeight;
      if (unseenCount > 0) setUnseenCount(0);
    } else if (delta > 0) {
      setUnseenCount((prev) => prev + delta);
    }
  }, [items.length]);

  const jumpToLatest = (): void => {
    const el = scrollRef.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
    pinnedRef.current = true;
    setUnseenCount(0);
  };

  return (
    <div className="bus-timeline">
      <div className="bus-timeline__scroll" ref={scrollRef} onScroll={handleScroll}>
        <AsyncRegion
          status={status}
          data={items}
          isEmpty={(list) => list.length === 0}
          empty={empty}
          error={error}
          {...(onRetry ? { onRetry } : {})}
        >
          {(list) => (
            <ol className="bus-timeline__datum" aria-label="Bus envelope timeline">
              {list.map((item) => {
                const actor = actorTone(item);
                const weight = priorityWeight(item);
                return (
                  <li
                    key={getKey(item)}
                    className={`bus-timeline__item bus-timeline__item--${actor} bus-timeline__item--${weight}`}
                  >
                    {renderRow(item)}
                  </li>
                );
              })}
            </ol>
          )}
        </AsyncRegion>
      </div>

      {unseenCount > 0 ? (
        <div className="bus-timeline__latest">
          <Button variant="primary" size="sm" onClick={jumpToLatest}>
            Latest ({unseenCount} new)
          </Button>
        </div>
      ) : null}
    </div>
  );
}
