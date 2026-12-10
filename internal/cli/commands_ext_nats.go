package cli

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"os/signal"
	"path/filepath"
	"strings"
	"syscall"
	"time"

	"github.com/ryanhelms/agent-bus/internal/authority"
	"github.com/ryanhelms/agent-bus/internal/bus"
	buserr "github.com/ryanhelms/agent-bus/internal/errors"
	"github.com/ryanhelms/agent-bus/internal/extensions"
	"github.com/ryanhelms/agent-bus/internal/natsutil"
	"github.com/ryanhelms/agent-bus/internal/secrets"
)

func cmdExtension(ctx context.Context, rt *Runtime, rest []string, flags ParsedFlags) (int, error) {
	if len(rest) == 0 {
		return ExitUsage, buserr.New("usage", "usage: agent-bus extension <list|status|health|pause|resume|dlq|run>")
	}
	sub := rest[0]
	args := rest[1:]

	switch sub {
	case "list", "status":
		bc, err := rt.openBus(ctx, flags, true, false, true)
		if err != nil {
			return ExitError, err
		}
		defer func() { _ = bc.Close() }()
		filter := ""
		if len(args) > 0 {
			filter = args[0]
		}
		summary, err := bus.ExtensionSummary(ctx, bc.Config, filepath.Join(bc.Config.Root(), "state"), bc.Env, filter)
		if err != nil {
			return ExitError, err
		}
		if sub == "list" {
			rt.print(flags, summary, fmt.Sprintf("%d extension(s)", len(summary)))
			return ExitOK, nil
		}
		out := map[string]any{"backbone": bus.BackboneSummary(bc.Config), "extensions": summary}
		rt.print(flags, out, fmt.Sprintf("extension status (%d extension(s))", len(summary)))
		return ExitOK, nil

	case "health":
		bc, err := rt.openBus(ctx, flags, true, true, true)
		if err != nil {
			return ExitError, err
		}
		defer func() { _ = bc.Close() }()
		filter := ""
		if len(args) > 0 {
			filter = args[0]
		}
		host, err := bus.CreateExtensionHost(ctx, bc.Config, bc.Env, bc.Identity, bc.Protocol, bc.Events, filter)
		if err != nil {
			return ExitError, err
		}
		defer func() { _ = host.Close(ctx) }()
		rep, err := host.Health(ctx)
		if err != nil {
			return ExitError, err
		}
		code := ExitOK
		if okVal, _ := rep["ok"].(bool); !okVal {
			code = ExitError
		}
		rt.print(flags, rep, fmt.Sprintf("extensions health ok=%v", rep["ok"]))
		return code, nil

	case "pause", "resume":
		if len(args) != 1 {
			return ExitUsage, buserr.New("usage", fmt.Sprintf("usage: agent-bus extension %s <name|ALL>", sub))
		}
		bc, err := rt.openBus(ctx, flags, false, false, true)
		if err != nil {
			return ExitError, err
		}
		defer func() { _ = bc.Close() }()
		store := extensions.NewFileExtensionStore(filepath.Join(bc.Config.Root(), "state"), false)
		defer func() { _ = store.Close() }()
		on := sub == "pause"
		if err := store.SetPaused(ctx, args[0], on); err != nil {
			return ExitError, err
		}
		rt.print(flags, map[string]any{"name": args[0], "paused": on}, fmt.Sprintf("%s %s", args[0], sub))
		return ExitOK, nil

	case "dlq":
		if len(args) == 0 {
			return ExitUsage, buserr.New("usage", "usage: agent-bus extension dlq <list|replay|purge> [name] [seq|id]")
		}
		action := args[0]
		bc, err := rt.openBus(ctx, flags, action == "list", action == "replay", action != "replay")
		if err != nil {
			return ExitError, err
		}
		defer func() { _ = bc.Close() }()
		store := extensions.NewFileExtensionStore(filepath.Join(bc.Config.Root(), "state"), action == "list")
		defer func() { _ = store.Close() }()

		switch action {
		case "list":
			nameArg := ""
			if len(args) > 1 {
				nameArg = args[1]
			}
			extCfg, _ := bc.Config.Raw["extensions"].(map[string]any)
			var names []string
			if nameArg != "" {
				names = []string{nameArg}
			} else {
				for n := range extCfg {
					names = append(names, n)
				}
			}
			items := []extensions.DeadLetterRecord{}
			for _, n := range names {
				list, _ := store.ListDeadLetters(ctx, n, 0)
				items = append(items, list...)
			}
			rt.print(flags, items, fmt.Sprintf("%d dead-letter item(s)", len(items)))
			return ExitOK, nil

		case "purge":
			if len(args) < 2 {
				return ExitUsage, buserr.New("usage", "usage: agent-bus extension dlq purge <name>")
			}
			nPurged, err := store.ClearDeadLetters(ctx, args[1])
			if err != nil {
				return ExitError, err
			}
			rt.print(flags, map[string]any{"extension": args[1], "purged": nPurged}, fmt.Sprintf("%s: purged %d item(s)", args[1], nPurged))
			return ExitOK, nil

		case "replay":
			if len(args) < 2 {
				return ExitUsage, buserr.New("usage", "usage: agent-bus extension dlq replay <name> [id]")
			}
			host, err := bus.CreateExtensionHost(ctx, bc.Config, bc.Env, bc.Identity, bc.Protocol, bc.Events, args[1])
			if err != nil {
				return ExitError, err
			}
			defer func() { _ = host.Close(ctx) }()
			if err := host.Start(ctx); err != nil {
				return ExitError, err
			}
			idFilter := ""
			if len(args) > 2 {
				idFilter = args[2]
			}
			res, err := host.ReplayDeadLetters(ctx, args[1], idFilter, 0)
			if err != nil {
				return ExitError, err
			}
			code := ExitOK
			if failed, _ := res["failed"].(int); failed > 0 {
				code = ExitPartial
			}
			rt.print(flags, res, fmt.Sprintf("%s replay: %+v", args[1], res))
			return code, nil

		default:
			return ExitUsage, buserr.New("usage", "usage: agent-bus extension dlq <list|replay|purge>")
		}

	case "run":
		filter := ""
		if len(args) > 0 {
			filter = args[0]
		}
		bc, err := rt.openBus(ctx, flags, false, true, false)
		if err != nil {
			return ExitError, err
		}
		defer func() { _ = bc.Close() }()
		host, err := bus.CreateExtensionHost(ctx, bc.Config, bc.Env, bc.Identity, bc.Protocol, bc.Events, filter)
		if err != nil {
			return ExitError, err
		}
		if err := host.Start(ctx); err != nil {
			_ = host.Close(ctx)
			return ExitError, err
		}

		once := flags.Bool("once")
		if once {
			if sErr := host.SyncOnce(ctx); sErr != nil {
				_ = host.Close(ctx)
				return ExitError, sErr
			}
		} else {
			runCtx, cancel := context.WithCancel(ctx)
			defer cancel()
			if flags.Has("timeout") {
				sec, tErr := flags.NonnegInt("timeout")
				if tErr != nil {
					_ = host.Close(ctx)
					return ExitUsage, tErr
				}
				var tCancel context.CancelFunc
				runCtx, tCancel = context.WithTimeout(runCtx, time.Duration(sec)*time.Second)
				defer tCancel()
			}
			sigCh := make(chan os.Signal, 2)
			signal.Notify(sigCh, syscall.SIGINT, syscall.SIGTERM)
			defer signal.Stop(sigCh)
			go func() {
				select {
				case <-sigCh:
					cancel()
				case <-runCtx.Done():
				}
			}()
			<-runCtx.Done()
		}
		st, _ := host.Status(context.Background())
		_ = host.Close(context.Background())
		rt.print(flags, st, "extension host stopped")
		return ExitOK, nil

	default:
		return ExitUsage, buserr.New("usage", "unknown extension subcommand: "+sub)
	}
}

func resolveNatsConfigFromContext(ctx context.Context, rt *Runtime, flags ParsedFlags) (natsutil.ClientConfig, *bus.Context, error) {
	bc, err := rt.openBus(ctx, flags, false, false, true)
	if err != nil {
		return natsutil.ClientConfig{}, nil, err
	}
	adMap, _ := bc.Config.Raw["adapters"].(map[string]any)
	for name, rawAd := range adMap {
		m, ok := rawAd.(map[string]any)
		if !ok {
			continue
		}
		tp, _ := m["type"].(string)
		if tp == "" {
			tp = name
		}
		if tp == "nats" {
			return natsutil.ClientConfigFromMap(m), bc, nil
		}
	}
	_ = bc.Close()
	return natsutil.ClientConfig{}, nil, buserr.New("bad_config", "no NATS adapter configured")
}

func cmdNats(ctx context.Context, rt *Runtime, rest []string, flags ParsedFlags) error {
	if len(rest) == 0 {
		return buserr.New("usage", "usage: agent-bus nats <serve|provision|provision-mailbox> ...")
	}
	sub := rest[0]
	args := rest[1:]

	switch sub {
	case "provision":
		cc, bc, err := resolveNatsConfigFromContext(ctx, rt, flags)
		if err != nil {
			return err
		}
		defer func() { _ = bc.Close() }()
		if flags.Has("namespace") {
			cc.Namespace = flags.Str("namespace")
		}
		js, err := natsutil.OpenJetStream(ctx, cc, bc.Env)
		if err != nil {
			return err
		}
		defer js.Close()
		evStream, nonceStream, err := js.ProvisionNamespaceStreams(ctx, cc.Namespace)
		if err != nil {
			return err
		}
		idBucket := natsutil.DefaultIdentityBucket
		if dirCfg, _ := bc.Config.Raw["directory"].(map[string]any); dirCfg != nil {
			if b, ok := dirCfg["bucket"].(string); ok && b != "" {
				idBucket = b
			}
		} else if idCfg, _ := bc.Config.Raw["identity"].(map[string]any); idCfg != nil {
			if dirCfg, _ := idCfg["directory"].(map[string]any); dirCfg != nil {
				if b, ok := dirCfg["bucket"].(string); ok && b != "" {
					idBucket = b
				}
			}
		}
		protoBucket := natsutil.DefaultProtocolBucket
		if pCfg, _ := bc.Config.Raw["protocol"].(map[string]any); pCfg != nil {
			if rCfg, _ := pCfg["registry"].(map[string]any); rCfg != nil {
				if b, ok := rCfg["bucket"].(string); ok && b != "" {
					protoBucket = b
				}
			}
		}
		if _, err := js.KV(idBucket, true); err != nil {
			return err
		}
		if _, err := js.KV(protoBucket, true); err != nil {
			return err
		}
		out := map[string]any{
			"namespace":    cc.Namespace,
			"event_stream": evStream,
			"nonce_stream": nonceStream,
		}
		rt.print(flags, out, fmt.Sprintf("provisioned streams %s, %s", evStream, nonceStream))
		return nil

	case "provision-mailbox":
		agent := flags.Str("agent")
		if agent == "" && len(args) > 0 {
			agent = args[0]
		}
		if agent == "" {
			return buserr.New("usage", "usage: agent-bus nats provision-mailbox <agent>")
		}
		cc, bc, err := resolveNatsConfigFromContext(ctx, rt, flags)
		if err != nil {
			return err
		}
		defer func() { _ = bc.Close() }()
		js, err := natsutil.OpenJetStream(ctx, cc, bc.Env)
		if err != nil {
			return err
		}
		defer js.Close()
		b := natsutil.MailboxBuckets(natsutil.DefaultMailboxBucket, agent)
		if _, err := js.KV(b.Mailbox, true); err != nil {
			return err
		}
		if _, err := js.KV(b.Records, true); err != nil {
			return err
		}
		rt.print(flags, b, fmt.Sprintf("provisioned mailbox buckets %s, %s", b.Mailbox, b.Records))
		return nil

	case "serve":
		bc, err := rt.openBus(ctx, flags, false, true, true)
		if err != nil {
			return err
		}
		defer func() { _ = bc.Close() }()
		var cc natsutil.ClientConfig
		adMap, _ := bc.Config.Raw["adapters"].(map[string]any)
		foundNats := false
		wantAdapter := ""
		if len(args) > 0 {
			wantAdapter = args[0]
		}
		for name, rawAd := range adMap {
			if wantAdapter != "" && name != wantAdapter {
				continue
			}
			m, ok := rawAd.(map[string]any)
			if !ok {
				continue
			}
			tp, _ := m["type"].(string)
			if tp == "" {
				tp = name
			}
			if tp == "nats" {
				cc = natsutil.ClientConfigFromMap(m)
				foundNats = true
				break
			}
		}
		if !foundNats {
			return buserr.New("bad_config", "nats serve requires a configured NATS adapter")
		}
		if flags.Has("namespace") {
			cc.Namespace = flags.Str("namespace")
		}
		js, err := natsutil.OpenJetStream(ctx, cc, bc.Env)
		if err != nil {
			return err
		}
		defer js.Close()

		regMap, _ := bc.Config.Raw["registry"].(map[string]any)
		var admins []string
		if roomsCfg, _ := bc.Config.Raw["rooms"].(map[string]any); roomsCfg != nil {
			if rawAdmins, ok := roomsCfg["admins"].([]any); ok {
				for _, a := range rawAdmins {
					if s, ok := a.(string); ok && s != "" {
						admins = append(admins, s)
					}
				}
			}
		}
		auth, err := authority.New(js, authority.Options{
			Client:          cc,
			Env:             bc.Env,
			Provision:       cc.Provision,
			Admins:          admins,
			Directory:       bc.Directory,
			Registry:        regMap,
			ProtocolRuntime: bc.Protocol,
		})
		if err != nil {
			return err
		}
		runCtx, cancel := context.WithCancel(ctx)
		defer cancel()
		sigCh := make(chan os.Signal, 2)
		signal.Notify(sigCh, syscall.SIGINT, syscall.SIGTERM)
		defer signal.Stop(sigCh)
		go func() {
			select {
			case <-sigCh:
				cancel()
			case <-runCtx.Done():
			}
		}()

		err = auth.Serve(runCtx)
		if err != nil && runCtx.Err() != nil {
			return nil
		}
		return err

	default:
		return buserr.New("usage", "unknown nats subcommand: "+strings.TrimSpace(sub))
	}
}

func scrubJSON(v any) string {
	b, _ := json.MarshalIndent(secrets.RedactDeep(v), "", "  ")
	return string(b)
}
