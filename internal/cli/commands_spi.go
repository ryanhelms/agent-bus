package cli

import (
	"bufio"
	"context"
	"encoding/json"
	"fmt"
	"os"
	"strings"

	"github.com/ryanhelms/agent-bus/internal/bus"
	buserr "github.com/ryanhelms/agent-bus/internal/errors"
	"github.com/ryanhelms/agent-bus/internal/spi"
)

func cmdSPI(ctx context.Context, rt *Runtime, rest []string, flags ParsedFlags) (int, error) {
	if len(rest) == 0 {
		return ExitUsage, buserr.New("usage", "usage: agent-bus spi <exec|serve|register|unregister|status>")
	}
	runEnv := copyEnv(rt.Env)
	if cfg := flags.Str("config"); cfg != "" {
		runEnv["AGENT_BUS_CONFIG"] = cfg
	}
	sub := rest[0]
	switch sub {
	case "exec":
		handler := bus.NewMultiContractSPIHandler(bus.SPIProviderOptions{
			CWD:       rt.CWD,
			Env:       runEnv,
			Profile:   flags.Str("profile"),
			Transport: "exec",
		})
		scanner := bufio.NewScanner(rt.Stdin)
		scanner.Buffer(make([]byte, 0, 64*1024), 4*1024*1024)
		for scanner.Scan() {
			line := strings.TrimSpace(scanner.Text())
			if line == "" {
				continue
			}
			var req spi.WireRequestEnvelope
			var resp spi.RawWireResponse
			if err := json.Unmarshal([]byte(line), &req); err != nil {
				resp = spi.RawWireResponse{
					SPI:      spi.SPIVersion,
					ID:       "parse-error",
					OK:       false,
					Provider: "agent-bus",
					Error:    &spi.WireError{Code: spi.ErrInvalidRequest, Message: err.Error()},
				}
			} else {
				resp = handler.HandleEnvelope(ctx, req)
			}
			b, _ := json.Marshal(resp)
			_, _ = fmt.Fprintf(rt.Stdout, "%s\n", b)
		}
		if err := scanner.Err(); err != nil {
			return ExitError, err
		}
		return ExitOK, nil

	case "serve":
		sockPath := flags.Str("socket")
		if sockPath == "" {
			sockPath = spi.DefaultSocketPath(runEnv)
		}
		if err := bus.ServeSPIUnixSocket(ctx, bus.SPIProviderOptions{
			CWD:     rt.CWD,
			Env:     runEnv,
			Profile: flags.Str("profile"),
		}, sockPath); err != nil {
			return ExitError, err
		}
		return ExitOK, nil

	case "register":
		cmd := flags.Str("command")
		var args []string
		if cmd != "" {
			args = flags.Strs("arg")
		}
		if cmd == "" {
			if exe, err := os.Executable(); err == nil && exe != "" {
				cmd = exe
				args = []string{"spi", "exec"}
			}
		}
		written, err := bus.RegisterDefaultSPIProviders(runEnv, cmd, args, cmd)
		if err != nil {
			return ExitError, err
		}
		rt.print(flags, map[string]any{"ok": true, "files": written}, fmt.Sprintf("registered %d SPI provider descriptor(s)", len(written)))
		return ExitOK, nil

	case "unregister":
		removed := []string{}
		for _, pair := range []struct{ contract, id string }{
			{spi.ContractAgentMessaging, "agent-bus"},
			{spi.ContractContextProvider, "agent-bus"},
			{spi.ContractPolicyGuard, "agent-bus-guard"},
		} {
			ok, err := spi.UnregisterProvider(pair.contract, pair.id, runEnv)
			if err != nil {
				return ExitError, err
			}
			if ok {
				removed = append(removed, pair.contract+"/"+pair.id)
			}
		}
		rt.print(flags, map[string]any{"ok": true, "removed": removed}, fmt.Sprintf("unregistered %d SPI provider(s)", len(removed)))
		return ExitOK, nil

	case "status":
		container := spi.NewContainer(spi.ContainerOptions{Env: runEnv, WorkspaceRoot: rt.CWD})
		disc := container.ResolveCandidates(spi.ContractHarnessDiscovery, spi.ResolveOptions{ContractRange: spi.ContractHarnessDiscoveryRange})
		voice := container.ResolveCandidates(spi.ContractVoiceProfile, spi.ResolveOptions{ContractRange: spi.ContractVoiceProfileRange})
		msg := container.ResolveCandidates(spi.ContractAgentMessaging, spi.ResolveOptions{ContractRange: "^1.0.0"})
		guard := container.ResolveCandidates(spi.ContractPolicyGuard, spi.ResolveOptions{ContractRange: spi.ContractPolicyGuardRange})
		out := map[string]any{
			"spi_home": spi.ResolveSPIHome(runEnv),
			"contracts": map[string]any{
				spi.ContractHarnessDiscovery: map[string]any{"tier": disc.Tier, "directive": disc.Directive, "candidates": disc.Candidates},
				spi.ContractVoiceProfile:     map[string]any{"tier": voice.Tier, "directive": voice.Directive, "candidates": voice.Candidates},
				spi.ContractAgentMessaging:   map[string]any{"tier": msg.Tier, "directive": msg.Directive, "candidates": msg.Candidates},
				spi.ContractPolicyGuard:      map[string]any{"tier": guard.Tier, "directive": guard.Directive, "candidates": guard.Candidates},
			},
		}
		rt.print(flags, out, fmt.Sprintf("SPI home: %s", spi.ResolveSPIHome(runEnv)))
		return ExitOK, nil

	default:
		return ExitUsage, buserr.New("usage", "unknown spi subcommand: "+sub)
	}
}
