import type { ComponentChildren } from 'preact';

export function Kbd({ children }: { readonly children: ComponentChildren }) {
  return <kbd className="kw">{children}</kbd>;
}

/** One breathing block of the loading state. */
export function Skeleton({ index = 0 }: { readonly index?: number }) {
  return <i className="ab-skel-i" style={{ '--i': String(index) }} aria-hidden="true" />;
}

export function VisuallyHidden({ children }: { readonly children: ComponentChildren }) {
  return <span className="sr-only">{children}</span>;
}

export function EmptyCell() {
  return <VisuallyHidden>none</VisuallyHidden>;
}

/**
 * Moves focus to the main pane. The console routes on the hash, so the link
 * focuses its target itself instead of changing the hash.
 */
export function SkipLink({ href = '#main', label = 'Skip to main content' }: { readonly href?: string; readonly label?: string }) {
  return (
    <a
      className="skip"
      href={href}
      onClick={(e) => {
        e.preventDefault();
        document.getElementById(href.replace(/^#/, ''))?.focus();
      }}
    >
      {label}
    </a>
  );
}
