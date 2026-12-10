package cli

import (
	"context"
	"fmt"
	"strings"

	"github.com/ryanhelms/agent-bus/internal/bus"
	buserr "github.com/ryanhelms/agent-bus/internal/errors"
	"github.com/ryanhelms/agent-bus/internal/identity"
)

func cmdIdentity(ctx context.Context, rt *Runtime, rest []string, flags ParsedFlags) error {
	if len(rest) == 0 {
		return buserr.New("usage", "usage: agent-bus identity <list|show|lookup|rename|join|takeover|export-binding|clear-meta>")
	}
	sub := rest[0]
	args := rest[1:]

	switch sub {
	case "list":
		metaMap, _, err := parseKeyValFlags(flags.Strs("meta"))
		if err != nil {
			return err
		}
		runEnv := copyEnv(rt.Env)
		if cfg := flags.Str("config"); cfg != "" {
			runEnv["AGENT_BUS_CONFIG"] = cfg
		}
		bc, err := bus.Open(ctx, bus.OpenOptions{
			CWD:          rt.CWD,
			Env:          runEnv,
			Profile:      flags.Str("profile"),
			Scope:        flags.Str("scope"),
			SkipIdentity: true,
			ReadOnly:     true,
		})
		if err != nil {
			return err
		}
		defer func() { _ = bc.Close() }()
		if bc.Directory == nil {
			return buserr.New("no_agent", "no directory available")
		}
		filtered, err := identity.ListSessions(ctx, bc.Directory, identity.ListOptions{
			Root:     bc.Config.Root(),
			Repo:     flags.Str("repo"),
			Host:     flags.Str("host"),
			Active:   flags.Bool("active"),
			Metadata: metaMap,
			Now:      func() int64 { return bc.Now().UnixMilli() },
		})
		if err != nil {
			return err
		}
		lines := make([]string, 0, len(filtered))
		for _, r := range filtered {
			p := ""
			if r.Principal != nil {
				p = *r.Principal
			}
			lines = append(lines, fmt.Sprintf("%s  agent=%s  host=%s  active=%v", r.Address, p, r.Host, r.LeaseActive))
		}
		if len(lines) == 0 {
			lines = append(lines, "no matching sessions")
		}
		rt.print(flags, filtered, strings.Join(lines, "\n"))
		return nil

	case "show", "status", "ensure":
		bc, err := rt.openBus(ctx, flags, sub == "show" || sub == "status", true, false)
		if err != nil {
			return err
		}
		defer func() { _ = bc.Close() }()
		if bc.Identity == nil {
			return buserr.New("no_agent", "no agent configured")
		}
		pub := identity.PublicIdentity(bc.Identity)
		rt.print(flags, pub, fmt.Sprintf("%v (mailbox=%v, host=%v)", pub["address"], pub["mailbox"], pub["host"]))
		return nil

	case "lookup":
		target := ""
		if len(args) > 0 {
			target = args[0]
		}
		if target == "" {
			target = flags.Str("name")
		}
		if target == "" {
			return buserr.New("usage", "usage: agent-bus identity lookup <name>")
		}
		bc, err := rt.openBus(ctx, flags, true, false, false)
		if err != nil {
			return err
		}
		defer func() { _ = bc.Close() }()
		if bc.Identity == nil {
			return buserr.New("no_agent", "no agent configured")
		}
		found, err := bc.Identity.Lookup(target)
		if err != nil {
			return err
		}
		if found == nil {
			return buserr.New("unknown_agent", "no session found matching "+target)
		}
		rt.print(flags, found, fmt.Sprintf("%s (%s)", found.Address, found.Alias))
		return nil

	case "rename", "join", "takeover", "clear-meta":
		if (sub == "rename" || sub == "join") && len(args) == 0 && !flags.Has(sub) {
			return buserr.New("usage", fmt.Sprintf("usage: agent-bus identity %s <name>", sub))
		}
		runEnv := copyEnv(rt.Env)
		if cfg := flags.Str("config"); cfg != "" {
			runEnv["AGENT_BUS_CONFIG"] = cfg
		}
		name := ""
		if len(args) > 0 {
			name = args[0]
		} else {
			name = flags.Str(sub)
		}
		bc, err := bus.Open(ctx, bus.OpenOptions{
			CWD:          rt.CWD,
			Env:          runEnv,
			Profile:      flags.Str("profile"),
			Scope:        flags.Str("scope"),
			Agent:        flags.Str("agent"),
			Host:         flags.Str("host"),
			Session:      flags.Str("session"),
			Rename:       ifStr(sub == "rename", name),
			Join:         ifStr(sub == "join", name),
			Takeover:     sub == "takeover",
			ClearMeta:    sub == "clear-meta",
			NeedProtocol: false,
		})
		if err != nil {
			return err
		}
		defer func() { _ = bc.Close() }()
		pub := identity.PublicIdentity(bc.Identity)
		rt.print(flags, pub, fmt.Sprintf("identity %s -> %v", sub, pub["address"]))
		return nil

	case "export-binding":
		if len(args) != 1 {
			return buserr.New("usage", "usage: agent-bus identity export-binding <absolute-path>")
		}
		bc, err := rt.openBus(ctx, flags, false, false, false)
		if err != nil {
			return err
		}
		defer func() { _ = bc.Close() }()
		if bc.Identity == nil {
			return buserr.New("no_agent", "no agent configured")
		}
		if err := bc.Identity.ExportBinding(args[0]); err != nil {
			return err
		}
		rt.print(flags, map[string]any{"exported": args[0]}, "exported binding to "+args[0])
		return nil

	default:
		return buserr.New("usage", "unknown identity subcommand: "+sub)
	}
}

func ifStr(cond bool, s string) string {
	if cond {
		return s
	}
	return ""
}
