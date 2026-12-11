import type { JSX } from 'preact';
import { Icon, type IconName } from './Icon';

export interface IconButtonProps extends Omit<JSX.HTMLAttributes<HTMLButtonElement>, 'aria-label'> {
  readonly icon: IconName;
  readonly label: string;
  /** Quiet buttons have no border until hovered. */
  readonly quiet?: boolean;
  readonly disabled?: boolean;
}

/** A square icon-only button. The label is its accessible name and its tooltip. */
export function IconButton({ icon, label, quiet = false, disabled = false, className, ...rest }: IconButtonProps) {
  const cls = ['ck-icon-btn', quiet ? 'quiet' : '', className ?? ''].filter(Boolean).join(' ');
  return (
    <button {...rest} type="button" className={cls} disabled={disabled} aria-label={label} title={label}>
      <Icon name={icon} />
    </button>
  );
}
