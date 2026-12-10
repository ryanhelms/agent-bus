---
description: agent-bus v2: inspect or re-run automated first-run setup (binary, embedded NATS service, local mode, or external broker). Example: /bus-setup service
argument-hint: [auto | service | local | external <nats-url>] [--profile <name>]
---
You are running the `/bus-setup` command with these arguments: `$ARGUMENTS`

Use this command to verify, run, or reconfigure `agent-bus` first-run setup transparently so the user sees each step and finishes with **`agent-bus is ready and connected`**:

1. **Check current state:**
   - If the full `agent-bus` MCP server is active, inspect `service_status` and `status` (or run `agent-bus status --json` and `agent-bus service status --json`).
   - If the MCP server is in Bootstrap Mode (e.g., offline during initial load or `AGENT_BUS_NO_AUTO_SETUP=1`), call `setup_status` to inspect what is missing.
2. **Run or repair setup:**
   - If in Bootstrap Mode, call `setup_install` with the requested `mode` (`auto`, `service`, `local`, or `external` + `external_nats`) and optional `profile`. Once it succeeds, all live `agent-bus` MCP tools and resources activate automatically in this session without restarting.
   - If the binary is already installed, run `agent-bus setup --mode <auto|service|local|external> --non-interactive` (passing `--external-nats <url>` and/or `--profile <name>` when requested).
3. **Report transparently to the user:**
   - Briefly show each setup step performed (binary verification/install, TLS/profile provisioning, OS service start or local fallback, connectivity check).
   - End clearly with **`agent-bus is ready and connected`** and the active mode/endpoint/identity.
