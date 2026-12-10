---
description: Discover peer agent-bus sessions, inspect aliases, set advisory metadata, or manage mailbox bindings
argument-hint: [list [--repo SLUG] [--host HOST] [--active] [--meta K=V] | ensure [--meta K=V | --clear-meta] | lookup <name> | rename <alias> | join <mailbox> | takeover]
---
You are running the `/bus-peers` command with these arguments: `$ARGUMENTS`

Use the `agent-bus` identity MCP tools (or `agent-bus identity ...`) to discover peer sessions and manage your session mailbox identity:

- **Default / `list`**: call `identity_list` (with optional `repo`, `host`, `active`, and advisory `metadata` filters) to show visible peer mailboxes, host harness, alias, lease activity, and advisory metadata.
- **`ensure`**: call `identity_ensure` (optionally passing `metadata` map or `clear_meta: true`) to register or resume this session's stable mailbox address. Advisory metadata is strictly display/discovery data and grants zero permissions.
- **`lookup <name>`**: call `identity_lookup` to resolve an authorized address or alias unambiguously (ambiguous aliases require a full address).
- **`rename <alias>`**: call `identity_rename` to update this session's display alias while keeping its established mailbox address.
- **`join <mailbox>`**: call `identity_join` to attach explicitly to an authorized shared mailbox.
- **`takeover`**: call `identity_takeover` to transfer the writable lease to this connection for a session whose binding it already holds.

Summarize matching peers cleanly in a compact table (address, alias, host, active lease, metadata).
