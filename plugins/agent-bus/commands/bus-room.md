---
description: Create a room, attach opaque refs[], invite agents, join, leave, or archive
argument-hint: create <name> [--purpose T] [--subject KEY] [--ref URI]... | show <room> | update <room> [--ref URI]... [--clear-refs] | invite <room> <agent>... | join|leave|archive <room> | list | members <room>
---
Run the `room_*` MCP tools (`room_create`, `room_invite`, `room_join`, `room_list`, `room_members`, `room_leave`, `room_archive`) or `agent-bus room $ARGUMENTS` and report the result.

After `invite`, list which targets were invited and report any uninvited targets (`no_address`, `unknown_agent`, `refused_by_policy`). Attach external ticket/thread URIs via opaque `--ref` entries; `agent-bus` carries these links strictly as communication transport metadata without calling external tracker APIs.
