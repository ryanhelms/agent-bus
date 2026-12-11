import type { ComponentChildren } from 'preact';
import { useEffect, useRef, useState } from 'preact/hooks';
import { Button } from '../atoms/Button';
import type { ActorKind, AsyncStatus, PriorityClass } from '../domain/types';
import { AsyncRegion } from '../molecules/AsyncRegion';
import type { EmptyStateProps } from '../molecules/EmptyState';

export interface BusTimelineProps<TItem, TChild = TItem> {
  readonly items: readonly TItem[];
  readonly getKey: (item: TItem) => string;
  readonly actorTone: (item: TItem) => ActorKind;
  readonly priorityWeight: (item: TItem) => PriorityClass;
  readonly renderRow: (item: TItem) => ComponentChildren;
  readonly getChildren?: (item: TItem) => readonly TChild[];
  readonly getChildKey?: (child: TChild) => string;
  readonly childActorTone?: (child: TChild) => ActorKind;
  readonly childPriorityWeight?: (child: TChild) => PriorityClass;
  readonly renderChild?: (child: TChild, parent: TItem) => ComponentChildren;
  readonly collapseThreshold?: number;
  readonly scopeKey?: string;
  readonly jumpTargetKey?: string | null;
  readonly jumpNonce?: number;
  readonly onHighlightKey?: (key: string | null) => void;
  readonly status: AsyncStatus;
  readonly error: string | null;
  readonly empty: EmptyStateProps;
  readonly onRetry?: () => void;
}

interface TimelineEntryMeta {
  readonly key: string;
  readonly rootKey: string;
  readonly rootIndex: number;
  readonly isRoot: boolean;
}

function escapeAttrValue(value: string): string {
  if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') {
    return CSS.escape(value);
  }
  return value.replace(/["\\]/g, '\\$&');
}

export function BusTimeline<TItem, TChild = TItem>({
  items,
  getKey,
  actorTone,
  priorityWeight,
  renderRow,
  getChildren,
  getChildKey,
  childActorTone,
  childPriorityWeight,
  renderChild,
  collapseThreshold = 3,
  scopeKey = '',
  jumpTargetKey = null,
  jumpNonce = 0,
  onHighlightKey,
  status,
  error,
  empty,
  onRetry,
}: BusTimelineProps<TItem, TChild>) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const pinnedRef = useRef(true);
  const prevScopeRef = useRef(scopeKey);
  const seenKeysRef = useRef<Set<string> | null>(null);
  const latestArrivalRef = useRef<TimelineEntryMeta | null>(null);
  const lastJumpNonceRef = useRef(jumpNonce);
  const [unseenCount, setUnseenCount] = useState(0);
  const [expandedThreads, setExpandedThreads] = useState<ReadonlySet<string>>(() => new Set());
  const [pendingReveal, setPendingReveal] = useState<{
    readonly key: string;
    readonly focus: boolean;
  } | null>(null);

  const entries: TimelineEntryMeta[] = [];
  const entryByKey = new Map<string, TimelineEntryMeta>();
  for (let idx = 0; idx < items.length; idx += 1) {
    const item = items[idx]!;
    const rootKey = getKey(item);
    const rootMeta: TimelineEntryMeta = {
      key: rootKey,
      rootKey,
      rootIndex: idx,
      isRoot: true,
    };
    entries.push(rootMeta);
    entryByKey.set(rootKey, rootMeta);

    const children = getChildren ? getChildren(item) : [];
    for (const child of children) {
      const cKey = getChildKey ? getChildKey(child) : getKey(child as unknown as TItem);
      const childMeta: TimelineEntryMeta = {
        key: cKey,
        rootKey,
        rootIndex: idx,
        isRoot: false,
      };
      entries.push(childMeta);
      entryByKey.set(cKey, childMeta);
    }
  }
  const entriesSignature = entries.map((e) => `${e.rootIndex}:${e.isRoot ? 'r' : 'c'}:${e.key}`).join('|');

  const expandThread = (rootKey: string): void => {
    setExpandedThreads((prev) => {
      if (prev.has(rootKey)) return prev;
      const next = new Set(prev);
      next.add(rootKey);
      return next;
    });
  };

  const scrollToKey = (key: string, focusRow: boolean): boolean => {
    const container = scrollRef.current;
    if (!container) return false;
    const selector = `[data-timeline-key="${escapeAttrValue(key)}"]`;
    const targetEl = container.querySelector<HTMLElement>(selector);
    if (!targetEl) return false;
    if (typeof targetEl.scrollIntoView === 'function') {
      targetEl.scrollIntoView({ block: 'center', behavior: 'auto' });
    }
    if (focusRow) {
      const selectBtn = targetEl.querySelector<HTMLElement>('.envelope-row__select');
      selectBtn?.focus();
    }
    const distanceFromBottom = container.scrollHeight - container.scrollTop - container.clientHeight;
    pinnedRef.current = distanceFromBottom <= 36;
    onHighlightKey?.(key);
    return true;
  };

  const revealKey = (key: string, focusRow: boolean): void => {
    const meta = entryByKey.get(key);
    if (!meta) return;
    if (!meta.isRoot) {
      const item = items[meta.rootIndex];
      const children = item && getChildren ? getChildren(item) : [];
      const isCollapsed = children.length > collapseThreshold && !expandedThreads.has(meta.rootKey);
      if (isCollapsed) {
        expandThread(meta.rootKey);
        setPendingReveal({ key, focus: focusRow });
        return;
      }
    }
    if (!scrollToKey(key, focusRow)) {
      setPendingReveal({ key, focus: focusRow });
    }
  };

  const handleScroll = (): void => {
    const el = scrollRef.current;
    if (!el) return;
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    const atBottom = distanceFromBottom <= 36;
    pinnedRef.current = atBottom;
    const latest = latestArrivalRef.current;
    const latestIsTail = !latest || latest.rootIndex === items.length - 1;
    if (atBottom && unseenCount > 0 && latestIsTail) {
      setUnseenCount(0);
      latestArrivalRef.current = null;
    }
  };

  useEffect(() => {
    const currentKeys = new Set(entries.map((e) => e.key));
    const el = scrollRef.current;

    if (prevScopeRef.current !== scopeKey) {
      prevScopeRef.current = scopeKey;
      seenKeysRef.current = currentKeys;
      latestArrivalRef.current = null;
      pinnedRef.current = true;
      setUnseenCount(0);
      setExpandedThreads(new Set());
      setPendingReveal(null);
      if (el) el.scrollTop = el.scrollHeight;
      return;
    }

    if (seenKeysRef.current === null) {
      seenKeysRef.current = currentKeys;
      if (currentKeys.size > 0 && el && pinnedRef.current) {
        el.scrollTop = el.scrollHeight;
      }
      return;
    }

    if (seenKeysRef.current.size === 0 && currentKeys.size > 0) {
      seenKeysRef.current = currentKeys;
      if (el && pinnedRef.current) {
        el.scrollTop = el.scrollHeight;
      }
      return;
    }

    const prevKeys = seenKeysRef.current;
    const newArrivals = entries.filter((entry) => !prevKeys.has(entry.key));
    seenKeysRef.current = currentKeys;

    if (newArrivals.length === 0) return;

    const lastRootIndex = items.length - 1;
    const allAtTail = newArrivals.every((entry) => entry.rootIndex === lastRootIndex);

    if (pinnedRef.current && allAtTail && unseenCount === 0) {
      if (el) el.scrollTop = el.scrollHeight;
      latestArrivalRef.current = null;
      return;
    }

    const newest = newArrivals[newArrivals.length - 1]!;
    latestArrivalRef.current = newest;
    setUnseenCount((prev) => prev + newArrivals.length);
  }, [entriesSignature, scopeKey]);

  useEffect(() => {
    if (jumpNonce === lastJumpNonceRef.current) return;
    lastJumpNonceRef.current = jumpNonce;
    if (!jumpTargetKey) return;
    revealKey(jumpTargetKey, true);
  }, [jumpNonce, jumpTargetKey]);

  useEffect(() => {
    if (!pendingReveal) return;
    if (scrollToKey(pendingReveal.key, pendingReveal.focus)) {
      setPendingReveal(null);
    }
  }, [pendingReveal, expandedThreads, entriesSignature]);

  const jumpToLatest = (): void => {
    const target = latestArrivalRef.current;
    setUnseenCount(0);
    latestArrivalRef.current = null;
    if (target) {
      revealKey(target.key, false);
      return;
    }
    const el = scrollRef.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
    pinnedRef.current = true;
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
                const rootKey = getKey(item);
                const actor = actorTone(item);
                const weight = priorityWeight(item);
                const children = getChildren ? getChildren(item) : [];
                const hasBranch = children.length > 0 && Boolean(renderChild);
                const isExpanded = expandedThreads.has(rootKey);
                const hiddenCount =
                  hasBranch && !isExpanded && children.length > collapseThreshold
                    ? children.length - collapseThreshold
                    : 0;
                const visibleChildren = hiddenCount > 0 ? children.slice(-collapseThreshold) : children;

                return (
                  <li
                    key={rootKey}
                    data-timeline-key={rootKey}
                    className={`bus-timeline__item bus-timeline__item--${actor} bus-timeline__item--${weight}${hasBranch ? ' bus-timeline__item--has-branch' : ''}`}
                  >
                    {renderRow(item)}
                    {hasBranch && renderChild ? (
                      <ol className="bus-timeline__branch" aria-label="Replies">
                        {hiddenCount > 0 ? (
                          <li className="bus-timeline__branch-toggle">
                            <button
                              type="button"
                              className="bus-timeline__expand-btn"
                              onClick={() => expandThread(rootKey)}
                            >
                              Show {hiddenCount} earlier {hiddenCount === 1 ? 'reply' : 'replies'}
                            </button>
                          </li>
                        ) : null}
                        {visibleChildren.map((child) => {
                          const cKey = getChildKey ? getChildKey(child) : getKey(child as unknown as TItem);
                          const cActor = childActorTone ? childActorTone(child) : actor;
                          const cWeight = childPriorityWeight ? childPriorityWeight(child) : 'info';
                          return (
                            <li
                              key={cKey}
                              data-timeline-key={cKey}
                              className={`bus-timeline__child bus-timeline__child--${cActor} bus-timeline__child--${cWeight}`}
                            >
                              {renderChild(child, item)}
                            </li>
                          );
                        })}
                      </ol>
                    ) : null}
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
