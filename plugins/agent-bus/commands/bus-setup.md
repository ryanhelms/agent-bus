---
description: Inspect or configure agent-bus setup (binary, embedded NATS service, local mode, external broker with env-referenced auth, and multi-harness MCP wiring). Example: /bus-setup external tls://nats.example.test:4222 --token-env AGENT_BUS_NATS_TOKEN
argument-hint: [auto | service | local | external <nats-url>] [--port PORT] [--ca-file PATH] [--token-env VAR | --user-env VAR --password-env VAR | --creds-file PATH] [--profile NAME]
---
You are running the `/bus-setup` command with these arguments: `$ARGUMENTS`

Use this command to verify, run, or reconfigure `agent-bus` setup transparently so the user sees each step and finishes with **`agent-bus is ready and connected`**:

1. **Inspect current state:**
   - In **Bootstrap Mode** (when auto-setup was paused via `AGENT_BUS_NO_AUTO_SETUP=1` / CI or failed offline), call `setup_status` to inspect binary, config, service health (including stale dead-PID detection and any `fallback_reason`), and detected harness wiring (`claude`, `codex`, `antigravity`, `cursor`, `opencode`).
   - In **Live MCP Mode**, call `setup_status` along with `service_status` and `status` (or run `agent-bus status --json` and `agent-bus service status --json`).
   - If the user has Keychain-enrolled Slack or NATS credentials, verify connectivity via `agent-bus enroll exec -- agent-bus doctor` instead of exporting literal secrets.
2. **Choose deployment mode and auth (zero literal secrets):**
   - `auto` (default): smart non-destructive provisioning — preserves existing Slack (`routes: ["slack"]`) and external NATS configs without clobbering `config.json` (binary upgrades also skip re-running setup when an existing config is already ready), starts the embedded NATS JetStream + pure-Go TLS service, automatically selects a non-conflicting loopback port (`14222+`) if port `4222` is occupied by a standalone `nats-server`, cleans up any failed OS service install, and falls back cleanly to `local` mode with `fallback_reason` recorded in `onboarding.json`.
   - `service`: single-machine embedded NATS JetStream + TLS OS service (`tls://127.0.0.1:4222`, or pass `--port 14222` if port `4222` is occupied).
   - `local`: zero-daemon offline filesystem mode (`routes: ["local"]`).
   - `external`: shared/remote NATS JetStream broker (`--external-nats <url>`). Pass authentication strictly by environment variable name or file path — **never** pass literal tokens, passwords, or URL-embedded credentials:
     - `--token-env <VAR>` (e.g. `AGENT_BUS_NATS_TOKEN`)
     - `--user-env <VAR>` and `--password-env <VAR>`
     - `--creds-file <PATH>` (NATS JWT + NKey `.creds` file)
     - `--ca-file <PATH>` (custom PEM CA bundle for private TLS brokers)
   - Remind the user to store secret values strictly in user-local `0600` settings, OS Keychain (`agent-bus enroll`), or shell environment variables — never in `config.json` or repository files.
3. **Apply setup:**
   - In **Bootstrap Mode**, call `setup_install` with `mode`, optional `external_nats`, `profile`, `ca_file`, `token_env`, `user_env`, `password_env`, and `creds_file`. Once it succeeds, all live `agent-bus` MCP tools and resources hot-activate in place without restarting.
   - In **Live MCP Mode**, call `setup_configure` with the same parameters (or run `agent-bus setup --mode <auto|service|local|external> --non-interactive` with the corresponding flags, plus `--port 14222` if needed).
4. **Wire Antigravity MCP (if installed & unconfigured):**
   - If `unconfiguredHarnesses` includes `antigravity` (e.g. `~/.gemini/antigravity/mcp_config.json` has `{ "mcpServers": {} }`), add `agent-bus` so Antigravity gets full MCP tools alongside Claude Code and Codex:
     ```json
     {
       "mcpServers": {
         "agent-bus": {
           "command": "agent-bus",
           "args": ["mcp"]
         }
       }
     }
     ```
   - If `~/.local/bin` is not in the GUI app's `PATH`, set `"command"` to the full installed binary path (`~/.local/bin/agent-bus`) or launch via the plugin locator (`"command": "node"`, `"args": ["<plugin-root>/scripts/mcp-launch.mjs"]`).
5. **Report transparently to the user:**
   - Briefly list each step performed (binary verification/install, preserved config or TLS/profile provisioning, OS service start or local/external wiring, connectivity check, and any unconfigured harness tips).
   - End clearly with **`agent-bus is ready and connected`** and the active version, mode, endpoint/routes, and identity.
