export type IconName = 'close' | 'menu' | 'copy' | 'check' | 'chevron' | 'send';

export interface IconProps {
  readonly name: IconName;
  readonly className?: string;
}

const PATHS: Readonly<Record<IconName, string>> = {
  close: 'M4 4l8 8M12 4l-8 8',
  menu: 'M2.5 4h11M2.5 8h11M2.5 12h11',
  copy: 'M5.5 5.5h7v8h-7zM3.5 10.5h-1v-8h7v1',
  check: 'M3 8.5l3 3 7-7',
  chevron: 'M6 4l4 4-4 4',
  send: 'M2.5 8h10M9 4.5L12.5 8 9 11.5',
};

export function Icon({ name, className }: IconProps) {
  return (
    <svg
      className={className ? `icon ${className}` : 'icon'}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      stroke-width="1.6"
      stroke-linecap="round"
      stroke-linejoin="round"
      aria-hidden="true"
    >
      <path d={PATHS[name]} />
    </svg>
  );
}
