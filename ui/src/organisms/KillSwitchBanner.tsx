import { Button } from '../atoms/Button';
import { StatusLight } from '../atoms/StatusLight';
import { formatAbsoluteTime } from '../domain/selectors';
import type { AdapterState, UiMode } from '../domain/types';
import { InlineConfirm } from '../molecules/InlineConfirm';

export interface KillSwitchBannerProps {
  readonly pausedAdapters: readonly AdapterState[];
  readonly mode: UiMode;
  readonly busy: boolean;
  readonly onResume: (adapter: string) => void;
}

/** When the bus is paused, say so in words at the top of every view, with the way to resume it. */
export function KillSwitchBanner({ pausedAdapters, mode, busy, onResume }: KillSwitchBannerProps) {
  if (pausedAdapters.length === 0) return null;

  const allEntry = pausedAdapters.find((a) => a.adapter === 'ALL');
  const primary = allEntry ?? pausedAdapters[0]!;
  const what = primary.adapter === 'ALL' ? 'every adapter' : `the ${primary.adapter} adapter`;
  const since = primary.pausedSince ? ` since ${formatAbsoluteTime(primary.pausedSince)}` : '';
  const by = primary.pausedBy ? ` by ${primary.pausedBy}` : '';
  const extra = !allEntry && pausedAdapters.length > 1 ? ` ${pausedAdapters.length - 1} more paused.` : '';
  const reason = primary.reason ? ` Reason: ${primary.reason}.` : '';

  return (
    <div className="ck-banner" role="alert">
      <StatusLight state="fail" />
      <span>
        <b>Outbound is paused.</b> Nothing leaves through {what}
        {since}
        {by}. Envelopes wait until it resumes.{reason}
        {extra}
      </span>
      {mode === 'operator' ? (
        primary.adapter === 'ALL' ? (
          <InlineConfirm
            label="Resume"
            prompt="Resume every adapter?"
            confirmLabel="Resume all"
            variant="primary"
            loading={busy}
            onConfirm={() => onResume('ALL')}
          />
        ) : (
          <Button variant="primary" size="sm" loading={busy} onClick={() => onResume(primary.adapter)}>
            Resume
          </Button>
        )
      ) : (
        <span className="ck-meta">An operator can resume it on Health.</span>
      )}
    </div>
  );
}
