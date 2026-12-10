import type { ComponentChildren } from 'preact';

export function Kbd({ children }: { readonly children: ComponentChildren }) {
  return <kbd className="kbd">{children}</kbd>;
}

export function Skeleton({ width = '100%', height = '16px' }: { readonly width?: string; readonly height?: string }) {
  return <span className="skeleton" style={{ width, height }} aria-hidden="true" />;
}

export function VisuallyHidden({ children }: { readonly children: ComponentChildren }) {
  return <span className="visually-hidden">{children}</span>;
}

export function EmptyCell() {
  return <VisuallyHidden>none</VisuallyHidden>;
}

export function SkipLink({ href = '#main-content', label = 'Skip to main content' }: { readonly href?: string; readonly label?: string }) {
  return (
    <a className="skip-link" href={href}>
      {label}
    </a>
  );
}
