---
description: Create a room, invite agents, join, leave or archive it. Example: /bus-room create work-proj-1 --subject PROJ-1
argument-hint: create <name> [--purpose T] [--subject KEY] [--ref URI]... | show <room> | update <room> [--purpose T] [--subject KEY] [--ref URI]... [--clear-refs] | invite <room> <agent>... | join|leave|archive <room> | list | members <room>
---
Run the `room_*` MCP tools or `node "${AGENT_BUS_PLUGIN_ROOT:-${CLAUDE_PLUGIN_ROOT:-.}}/scripts/agent-bus" room $ARGUMENTS` (in open local multi-harness mode no `AGENT_BUS_AGENT` is needed; prefix `AGENT_BUS_AGENT=<name>` only for a fixed static identity) and report the result.

After `invite`, say which agents were invited and which were not (`no_address`, `unknown_agent`, `refused_by_policy`); an invitee that was not invited needs the owner's attention. After `create` with a `--subject`, remind the user that a ticket room is recorded on the ticket when records are flushed (`/bus flush-records`).
