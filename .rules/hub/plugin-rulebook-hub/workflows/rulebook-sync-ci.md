---
description: "Keep canonical .rules/ and shared hub projections synchronized"
mode: always
priority: 25
---

# Canonical Rulebook Discipline

- Treat `.rules/` and subscribed hub rules in `.rules/hub/` as the single source of truth; never hand-edit generated projections (`AGENTS.md`, `CLAUDE.md`, `.claude/rules/`, `.agents/rules/`).
- When a rule change applies to all plugin websites, store or promote it in `ryanhelms/plugin-rulebook-hub` via `rulebook hub store` rather than editing `.rules/hub/` locally.
- For repo-specific exceptions, add a local canonical rule in `.rules/` with `overrides: "hub/plugin-rulebook-hub/<relPath>"`.
- Run `node .rules/sync.mjs --check` in CI and before opening pull requests so compiled projections never drift.
