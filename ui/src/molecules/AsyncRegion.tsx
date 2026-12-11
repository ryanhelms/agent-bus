import type { ComponentChildren } from 'preact';
import { Skeleton } from '../atoms/Primitives';
import type { AsyncStatus } from '../domain/types';
import { EmptyState, type EmptyStateProps } from './EmptyState';
import { ErrorState } from './ErrorState';

export interface AsyncRegionProps<TData> {
  readonly status: AsyncStatus;
  readonly data: TData;
  readonly isEmpty: (data: TData) => boolean;
  readonly empty: EmptyStateProps;
  readonly error: string | null;
  readonly onRetry?: () => void;
  readonly skeletonRows?: number;
  readonly children: (data: TData) => ComponentChildren;
}

/** The four states of every view: loading, error, empty and data. */
export function AsyncRegion<TData>({
  status,
  data,
  isEmpty,
  empty,
  error,
  onRetry,
  skeletonRows = 4,
  children,
}: AsyncRegionProps<TData>) {
  if (status === 'loading') {
    return (
      <div className="ck-skel" role="status" aria-label="Loading">
        {Array.from({ length: skeletonRows }, (_, idx) => (
          <Skeleton key={idx} index={idx} />
        ))}
      </div>
    );
  }

  if (status === 'error') {
    return <ErrorState message={error ?? 'Unable to load bus data'} {...(onRetry ? { onRetry } : {})} />;
  }

  if (isEmpty(data)) {
    return <EmptyState {...empty} />;
  }

  return <>{children(data)}</>;
}
