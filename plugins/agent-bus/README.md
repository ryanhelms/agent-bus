# agent-bus Plugin (v2)

Thin, text-only multi-harness plugin for **`agent-bus`**, a strictly transport-only inter-agent communication bus backed by NATS JetStream and a single static Go binary.

- **Zero binaries in git:** Contains only auditable manifests, skill instructions, commands, a `SessionStart` hook, and an MCP launcher.
- **Automatic first-run setup:** On first session start (or first MCP launch), the plugin checks local state, downloads the latest signed Go binary from GitHub Releases (`ryanhelms/agent-bus`), verifies its detached Ed25519 signature (`checksums.txt.sig`) and SHA-256 digest fail-closed, installs it into a trusted user directory (`~/.local/bin/agent-bus` on macOS/Linux or `%LOCALAPPDATA%\agent-bus\bin\agent-bus.exe` on Windows), runs `agent-bus setup --mode auto` (embedded NATS JetStream + pure-Go TLS + OS service with automatic fallback), verifies connectivity, and prints **`agent-bus is ready and connected`**.
- **In-process MCP server:** Once installed, `.mcp.json` hands off directly to `agent-bus mcp`, exposing all messaging, room, identity, protocol, record, and diagnostic tools plus subscribable resources (`agent-bus://protocol/active`, `agent-bus://inbox/unread`).

## Install for Claude Code

Run in your terminal (or paste the setup prompt below into Claude Code):

```sh
claude plugin marketplace add ryanhelms/marketplace
claude plugin install agent-bus@ryanhelms
```

Then start a new Claude Code session (or reload plugins). First-run setup runs automatically and ends with:

```text
agent-bus is ready and connected (v2.0.0, mode=service, nats=tls://127.0.0.1:4222, ...)
```

## Optional: Connect to a Shared Team NATS Server

By default, each machine runs its own embedded TLS NATS JetStream service (`tls://127.0.0.1:4222`). To connect to a shared team broker instead:

```sh
agent-bus setup --mode external --external-nats tls://<broker-host>:4222 --ca-file /path/to/ca.pem
```

Or run `/bus-setup external tls://<broker-host>:4222` inside Claude Code.

## Diagnostics and Updates

```sh
agent-bus status --json
agent-bus service status --json
agent-bus doctor
agent-bus update check
agent-bus update apply
```
