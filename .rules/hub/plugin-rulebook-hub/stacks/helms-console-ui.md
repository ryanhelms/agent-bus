---
description: "Helms design system (@ryanhelms/tokens + @ryanhelms/ui) and accessibility floor"
mode: glob
paths:
  - "**/*.css"
  - "site/src/**"
  - "src/**"
---

# Helms Design System (@ryanhelms/tokens + @ryanhelms/ui)

- Import `@ryanhelms/ui/css/fonts.css`, `@ryanhelms/tokens/index.css`, and `@ryanhelms/ui/css/base/reset.css` + `reduced-motion.css` in entry order; prefer `@ryanhelms/ui` React components (`Button`, `LinkButton`, `Badge`, `Tag`, `Surface`, `CommandBox`, `FactList`, `SectionTitle`, `Timeline`, `DataTable`, `StatusBar`) over hand-rolled equivalents.
- Never hardcode literal hex/rgb colors or literal font families in component or page stylesheets — consume `var(--bg-*)`, `var(--line-*)`, `var(--text-*)`, `var(--accent*)`, `var(--signal)`, and `var(--font-*)` tokens from `@ryanhelms/tokens`.
- Support dark-first rendering with a persisted light/dark toggle (`data-theme="dark" | "light"` on `<html>`).
- Enforce accessibility and layout invariants:
  - `overflow-x: clip` on both `html` and `body` (never `hidden` or `100vw`).
  - Instant `:focus-visible` outline using `var(--focus-ring)` on every interactive control.
  - Full `prefers-reduced-motion: reduce` fallback; never use `transition: all` or animate layout properties (`width`, `height`, `top`, `left`).
  - Cap container width at `var(--max)` (`1240px`) centered; keep hero headline, value sentence, and primary install action visible above the fold at `1280x800`.
  - Never invent metrics, testimonials, logos, or placeholder social proof.
