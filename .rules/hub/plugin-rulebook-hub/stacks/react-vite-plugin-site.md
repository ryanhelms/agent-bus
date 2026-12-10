---
description: "React + Vite + TypeScript plugin website structure, @ryanhelms packages, local deploy config, and version contract"
mode: glob
paths:
  - "site/**"
  - "src/**"
  - "index.html"
  - "vite.config.*"
  - ".npmrc"
  - "package.json"
  - "**/deploy.config.json"
---

# React + Vite Plugin Website Standards

- Depend on `@ryanhelms/tokens` and `@ryanhelms/ui` from GitHub Packages (`https://npm.pkg.github.com`) by default; ship `.npmrc` with `@ryanhelms:registry=https://npm.pkg.github.com` and `//npm.pkg.github.com/:_authToken=${NODE_AUTH_TOKEN}`.
- Keep all `@ryanhelms/*` org dependencies synchronized automatically via the repo-local `.github/workflows/sync-ryanhelms-deps.yml` and local `scripts/sync-ryanhelms-deps.mjs` (triggered by `repository_dispatch: ryanhelms-package-published`, daily schedule, and Dependabot).
- Drive plugin copy, install commands, capabilities, and release notes from `plugin.site.json`, and keep all repo-specific deployment parameters in `deploy.config.json`.
- Resolve the displayed plugin version automatically at build time from `VITE_PLUGIN_VERSION` -> `../.claude-plugin/plugin.json` -> `plugin.site.json` -> `package.json`.
- Emit `dist/version.json` on every build containing `{ name, version, tag, commit, builtAt, marketplace }` and display the live version in the header, hero release facts, and footer status bar.
- Keep the site strictly static with zero runtime backend dependencies; verify with `npm run validate:deploy`, `npm run typecheck`, `npm test`, and `npm run build`.
