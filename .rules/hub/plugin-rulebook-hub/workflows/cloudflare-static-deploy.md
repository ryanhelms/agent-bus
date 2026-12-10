---
description: "Self-contained local Cloudflare Workers Static Assets deployment and pre-deploy config validation"
mode: glob
paths:
  - "**/wrangler.jsonc"
  - "**/deploy.config.json"
  - ".github/workflows/**"
---

# Local Cloudflare Workers Static Assets Deployment

- Keep all GitHub Actions deployment workflows (`.github/workflows/deploy-site.yml`, `.github/workflows/sync-ryanhelms-deps.yml`), `.github/dependabot.yml`, and scripts (`scripts/validate-deploy-config.mjs`, `scripts/configure-deploy.mjs`, `scripts/setup-github-deploy.mjs`, `scripts/vault-crypto.mjs`, `scripts/sync-ryanhelms-deps.mjs`) local and self-contained inside the plugin website repo/template.
- Store repo-specific deployment settings in `deploy.config.json` (aligned with `wrangler.jsonc`, `plugin.site.json`, `package.json`, and `vault: ryanhelms/plugin-deploy-vault`).
- Before first deployment, run `configure-deploy` to replace every templated value with repo-specific settings (`configured: true`), then run `setup-github-deploy` (`npm run setup:github`) to provision missing GitHub Actions and Dependabot secrets from the encrypted `ryanhelms/plugin-deploy-vault`.
- Validate `deploy.config.json`, `wrangler.jsonc`, manifest parity, rulebook sync, Actions secrets, Dependabot secrets, and `@ryanhelms/*` package access automatically via `validate-deploy-config.mjs --check-secrets` on every deployment — proceeding silently when valid and stopping only when something is missing, templated, or out of sync.
- Never hardcode Cloudflare `account_id` or tokens in `wrangler.jsonc` or `deploy.config.json`; pass `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`, and `PACKAGES_READ_TOKEN` through GitHub secrets (Actions + Dependabot), tagging every deploy with `--tag "v<version>-<short-sha>"`.
