---
description: agent-bus v2.1: inspect or configure setup (binary, embedded NATS service, local mode, or external broker with env-referenced auth). Example: /bus-setup external tls://nats.example.test:4222 --token-env AGENT_BUS_NATS_TOKEN
argument-hint: [auto | service | local | external <nats-url>] [--ca-file PATH] [--token-env VAR | --user-env VAR --password-env VAR | --creds-file PATH] [--profile NAME]
---
You are running the `/bus-setup` command with these arguments: `$ARGUMENTS`

Use this command to verify, run, or reconfigure `agent-bus` setup transparently so the user sees each step and finishes with **`agent-bus is ready and connected`**:

1. **Inspect current state:**
   - In **Bootstrap Mode** (when auto-setup was paused via `AGENT_BUS_NO_AUTO_SETUP=1` / CI or failed offline), call `setup_status` to inspect binary, config, and service readiness.
   - In **Live MCP Mode**, call `setup_status` along with `service_status` and `status` (or run `agent-bus status --json` and `agent-bus service status --json`).
2. **Choose deployment mode and auth (zero literal secrets):**
   - `auto` (default): embedded NATS JetStream + pure-Go TLS service with automatic `local` fallback.
   - `service`: single-machine embedded NATS JetStream + TLS OS service (`tls://127.0.0.1:4222`).
   - `local`: zero-daemon offline filesystem mode (`routes: ["local"]`).
   - `external`: shared/remote NATS JetStream broker (`--external-nats <url>`). Pass authentication strictly by environment variable name or file path — **never** pass literal tokens, passwords, or URL-embedded credentials:
     - `--token-env <VAR>` (e.g. `AGENT_BUS_NATS_TOKEN`)
     - `--user-env <VAR>` and `--password-env <VAR>`
     - `--creds-file <PATH>` (NATS JWT + NKey `.creds` file)
     - `--ca-file <PATH>` (custom PEM CA bundle for private TLS brokers)
   - Remind the user to store secret values strictly in user-local `0600` settings or shell environment variables, never in `config.json` or repository files.
3. **Apply setup:**
   - In **Bootstrap Mode**, call `setup_install` with `mode`, optional `external_nats`, `profile`, `ca_file`, `token_env`, `user_env`, `password_env`, and `creds_file`. Once it succeeds, all live `agent-bus` MCP tools and resources hot-activate in place without restarting.
   - In **Live MCP Mode**, call `setup_configure` with the same parameters (or run `agent-bus setup --mode <auto|service|local|external> --non-interactive` with the corresponding flags).
4. **Report transparently to the user:**
   - Briefly list each step performed (binary verification/install, TLS/profile provisioning, OS service start or local/external wiring, connectivity check).
   - End clearly with **`agent-bus is ready and connected`** and the active version, mode, endpoint/routes, and identity.
