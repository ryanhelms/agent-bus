import { Button } from '../atoms/Button';
import { formatAbsoluteTime } from '../domain/selectors';
import type { AdapterState, UiMode } from '../domain/types';
import { ConfirmButton } from '../molecules/ConfirmButton';

export interface KillSwitchBannerProps {
  readonly pausedAdapters: readonly AdapterState[];
  readonly mode: UiMode;
  readonly busy: boolean;
  readonly onResume: (adapter: string) => void;
}

export function KillSwitchBanner({ pausedAdapters, mode, busy, onResume }: KillSwitchBannerProps) {
  if (pausedAdapters.length === 0) return null;

  const allEntry = pausedAdapters.find((a) => a.adapter === 'ALL');
  const primary = allEntry ?? pausedAdapters[0]!;
  const targetLabel = primary.adapter === 'ALL' ? 'all adapters' : primary.adapter;
  const since = primary.pausedSince ? ` since ${formatAbsoluteTime(primary.pausedSince)}` : '';
  const extraCount = !allEntry && pausedAdapters.length > 1 ? ` (+${pausedAdapters.length - 1} more)` : '';
  const reasonSuffix = primary.reason ? `: ${primary.reason}` : '';

  return (
    <div className="kill-banner" role="alert">
      <span>
        Outbound paused on {targetLabel}
        {since}
        {extraCount}
        {reasonSuffix}
      </span>
      {mode === 'operator' ? (
        primary.adapter === 'ALL' ? (
          <ConfirmButton
            label="Resume"
            confirmPrompt="Resume all paused adapters?"
            confirmLabel="Resume all"
            variant="primary"
            size="sm"
            loading={busy}
            onConfirm={() => onResume('ALL')}
          />
        ) : (
          <Button variant="primary" size="sm" loading={busy} onClick={() => onResume(primary.adapter)}>
            Resume
          </Button>
        )
      ) : null}
    </div>
  );
}
