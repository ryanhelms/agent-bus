package service

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/ryanhelms/agent-bus/internal/bus"
	"github.com/ryanhelms/agent-bus/internal/cli"
	"github.com/ryanhelms/agent-bus/internal/config"
	buserr "github.com/ryanhelms/agent-bus/internal/errors"
	"github.com/ryanhelms/agent-bus/internal/version"
)

func TestSetupAutoServiceInstallStartAndIdempotentRerun(t *testing.T) {
	ctx := context.Background()
	tmp := t.TempDir()
	home := filepath.Join(tmp, "home")
	root := filepath.Join(home, ".local", "state", "agent-bus")
	env := map[string]string{
		"HOME":            home,
		"XDG_CONFIG_HOME": filepath.Join(home, ".config"),
		"XDG_STATE_HOME":  filepath.Join(home, ".local", "state"),
		"AGENT_BUS_AGENT": "agent-alpha",
	}

	var actions []string
	installed := false
	running := false
	var desc map[string]any

	var buf bytes.Buffer
	res, err := Setup(ctx, SetupOptions{
		Service: Options{
			CWD:  tmp,
			Env:  env,
			Root: root,
		},
		Mode:          "auto",
		HealthTimeout: 2 * time.Second,
		PollInterval:  10 * time.Millisecond,
		ServiceStatusFn: func(opts Options) (string, error) {
			if !installed {
				return "not_installed", nil
			}
			if running {
				return "running", nil
			}
			return "stopped", nil
		},
		ServiceControlFn: func(opts Options, action string) error {
			actions = append(actions, action)
			switch action {
			case "install":
				installed = true
			case "start":
				running = true
				desc = map[string]any{
					"running":  true,
					"healthy":  true,
					"draining": false,
					"mode":     "embedded",
					"nats_url": "tls://127.0.0.1:4222",
				}
			}
			return nil
		},
		ReadDescriptorFn: func(r string) map[string]any { return desc },
		VerifyBusFn: func(ctx context.Context, opts Options, mode string) (string, []string, error) {
			return "agent-alpha@host", []string{"nats"}, nil
		},
	}, &buf)
	if err != nil {
		t.Fatalf("Setup(auto->service) failed: %v\nlog:\n%s", err, buf.String())
	}
	if !res.OK || !res.Ready || !res.Connected || res.Mode != "service" || !res.ServiceHealthy {
		t.Fatalf("unexpected SetupResult: %+v", res)
	}
	if res.Message != "agent-bus is ready and connected" {
		t.Fatalf("unexpected message: %q", res.Message)
	}
	if len(actions) != 2 || actions[0] != "install" || actions[1] != "start" {
		t.Fatalf("expected [install start], got %v", actions)
	}
	if !strings.Contains(buf.String(), "agent-bus is ready and connected") {
		t.Fatalf("expected progress log to end with ready message, got:\n%s", buf.String())
	}

	// Verify config.json and onboarding.json written cleanly.
	cfgRaw, err := os.ReadFile(res.ConfigPath)
	if err != nil {
		t.Fatalf("read written config: %v", err)
	}
	var cfgDoc map[string]any
	if err := json.Unmarshal(cfgRaw, &cfgDoc); err != nil {
		t.Fatalf("parse written config: %v", err)
	}
	if rec := ReadOnboarding(root); rec == nil || rec.Mode != "service" {
		t.Fatalf("expected onboarding.json with mode=service, got %+v", rec)
	}

	// Second idempotent call sees already healthy descriptor -> zero new control actions.
	actions = nil
	res2, err := Setup(ctx, SetupOptions{
		Service:          Options{CWD: tmp, Env: env, Root: root},
		Mode:             "auto",
		HealthTimeout:    time.Second,
		PollInterval:     10 * time.Millisecond,
		ServiceStatusFn:  func(opts Options) (string, error) { return "running", nil },
		ServiceControlFn: func(opts Options, action string) error { actions = append(actions, action); return nil },
		ReadDescriptorFn: func(r string) map[string]any { return desc },
		VerifyBusFn: func(ctx context.Context, opts Options, mode string) (string, []string, error) {
			return "agent-alpha@host", []string{"nats"}, nil
		},
	}, &buf)
	if err != nil || !res2.Ready || len(actions) != 0 {
		t.Fatalf("idempotent rerun failed: res=%+v err=%v actions=%v", res2, err, actions)
	}
}

func TestSetupAutoStartsDetachedLocalNatsWhenOSServiceUnavailable(t *testing.T) {
	ctx := context.Background()
	tmp := t.TempDir()
	home := filepath.Join(tmp, "home")
	root := filepath.Join(home, ".local", "state", "agent-bus")
	env := map[string]string{
		"HOME":            home,
		"XDG_CONFIG_HOME": filepath.Join(home, ".config"),
		"XDG_STATE_HOME":  filepath.Join(home, ".local", "state"),
	}

	var desc map[string]any
	detachedCalled := false
	var buf bytes.Buffer
	res, err := Setup(ctx, SetupOptions{
		Service: Options{
			CWD:  tmp,
			Env:  env,
			Root: root,
		},
		Mode:          "auto",
		HealthTimeout: 2 * time.Second,
		PollInterval:  10 * time.Millisecond,
		ServiceStatusFn: func(opts Options) (string, error) {
			return "not_installed", nil
		},
		ServiceControlFn: func(opts Options, action string) error {
			return errors.New("systemd --user unavailable in container")
		},
		StartDetachedFn: func(opts Options) (int, error) {
			detachedCalled = true
			desc = map[string]any{
				"running":  true,
				"healthy":  true,
				"draining": false,
				"mode":     "embedded",
				"pid":      os.Getpid(),
				"nats_url": "tls://127.0.0.1:4222",
			}
			return os.Getpid(), nil
		},
		ReadDescriptorFn: func(r string) map[string]any { return desc },
		VerifyBusFn: func(ctx context.Context, opts Options, mode string) (string, []string, error) {
			return "tester-cli-1234", []string{"nats"}, nil
		},
	}, &buf)
	if err != nil {
		t.Fatalf("Setup(auto->detached service) failed: %v\nlog:\n%s", err, buf.String())
	}
	if !detachedCalled || res.Mode != "service" || !res.ServiceHealthy || res.NATSURL != "tls://127.0.0.1:4222" {
		t.Fatalf("expected detached embedded NATS service, got res=%+v detachedCalled=%v", res, detachedCalled)
	}
}

func TestSetupAutoFallsBackToLocalWhenOSServiceAndDetachedUnavailable(t *testing.T) {
	ctx := context.Background()
	tmp := t.TempDir()
	home := filepath.Join(tmp, "home")
	root := filepath.Join(home, ".local", "state", "agent-bus")
	env := map[string]string{
		"HOME":            home,
		"XDG_CONFIG_HOME": filepath.Join(home, ".config"),
		"XDG_STATE_HOME":  filepath.Join(home, ".local", "state"),
	}

	var buf bytes.Buffer
	res, err := Setup(ctx, SetupOptions{
		Service: Options{
			CWD:  tmp,
			Env:  env,
			Root: root,
		},
		Mode: "auto",
		ServiceStatusFn: func(opts Options) (string, error) {
			return "not_installed", nil
		},
		ServiceControlFn: func(opts Options, action string) error {
			return errors.New("systemd --user unavailable in container")
		},
		StartDetachedFn: func(opts Options) (int, error) {
			return 0, errors.New("detached spawn denied")
		},
		ReadDescriptorFn: func(r string) map[string]any { return map[string]any{"running": false} },
		// Use REAL defaultVerifyBus (bus.Open + bus.RunDoctor) to prove local fallback profile actually works!
	}, &buf)
	if err != nil {
		t.Fatalf("Setup(auto->local fallback) failed: %v\nlog:\n%s", err, buf.String())
	}
	if res.Mode != "local" || !res.Ready || res.ServiceHealthy {
		t.Fatalf("expected mode=local fallback, got %+v", res)
	}
	if !strings.Contains(res.FallbackReason, "detached spawn denied") {
		t.Fatalf("expected fallback reason, got %q", res.FallbackReason)
	}
	if len(res.Routes) != 1 || res.Routes[0] != "local" {
		t.Fatalf("expected verified local route, got %v", res.Routes)
	}
	if rec := ReadOnboarding(root); rec == nil || rec.Mode != "local" {
		t.Fatalf("expected onboarding.json mode=local, got %+v", rec)
	}

	// Verify fallback cleaned up NATS directory and protocol.registry/store fields from config.json.
	cfgRaw, err := os.ReadFile(res.ConfigPath)
	if err != nil {
		t.Fatal(err)
	}
	var cfgDoc map[string]any
	_ = json.Unmarshal(cfgRaw, &cfgDoc)
	if _, hasDir := cfgDoc["directory"]; hasDir {
		t.Fatalf("fallback local config must not retain nats directory: %s", string(cfgRaw))
	}
	if _, hasProto := cfgDoc["protocol"]; hasProto {
		t.Fatalf("fallback local config must not retain nats protocol registry: %s", string(cfgRaw))
	}
}

func TestSetupExplicitExternalMode(t *testing.T) {
	ctx := context.Background()
	tmp := t.TempDir()
	home := filepath.Join(tmp, "home")
	root := filepath.Join(home, ".local", "state", "agent-bus")
	env := map[string]string{
		"HOME":            home,
		"XDG_CONFIG_HOME": filepath.Join(home, ".config"),
		"XDG_STATE_HOME":  filepath.Join(home, ".local", "state"),
		"AGENT_BUS_AGENT": "agent-ext",
	}

	res, err := Setup(ctx, SetupOptions{
		Service: Options{
			CWD:          tmp,
			Env:          env,
			Root:         root,
			Profile:      "team",
			ExternalNATS: "tls://broker.example.test:4222",
			CAFile:       "/etc/certs/ca.pem",
		},
		Mode: "external",
		VerifyBusFn: func(ctx context.Context, opts Options, mode string) (string, []string, error) {
			return "agent-ext@host", []string{"nats"}, nil
		},
	}, nil)
	if err != nil {
		t.Fatalf("Setup(external) failed: %v", err)
	}
	if res.Mode != "external" || res.NATSURL != "tls://broker.example.test:4222" {
		t.Fatalf("unexpected external result: %+v", res)
	}
	if !strings.HasSuffix(res.ConfigPath, filepath.Join("profiles", "team.json")) {
		t.Fatalf("expected team profile path, got %q", res.ConfigPath)
	}
	cfgRaw, err := os.ReadFile(res.ConfigPath)
	if err != nil || !strings.Contains(string(cfgRaw), "/etc/certs/ca.pem") {
		t.Fatalf("expected ca_file in external profile config, got: %s (err=%v)", string(cfgRaw), err)
	}
}

func assertNatsBlockFields(t *testing.T, name string, blk map[string]any, wantURL string, wantProv bool, wantCA, wantTokEnv, wantUserEnv, wantPassEnv, wantCreds string) {
	t.Helper()
	if blk == nil {
		t.Fatalf("%s block is missing", name)
	}
	if blk["type"] != "nats" {
		t.Fatalf("%s type = %v, want nats", name, blk["type"])
	}
	if blk["provision"] != wantProv {
		t.Fatalf("%s provision = %v, want %v", name, blk["provision"], wantProv)
	}
	servers, _ := blk["servers"].([]any)
	if len(servers) != 1 || servers[0] != wantURL {
		t.Fatalf("%s servers = %v, want [%s]", name, servers, wantURL)
	}
	if _, hasLitTok := blk["tok"+"en"]; hasLitTok {
		t.Fatalf("%s must never persist literal credential field", name)
	}
	if _, hasLitPass := blk["pass"+"word"]; hasLitPass {
		t.Fatalf("%s must never persist literal credential field", name)
	}
	checkStr := func(field, want string) {
		got, _ := blk[field].(string)
		if got != want {
			t.Fatalf("%s.%s = %q, want %q", name, field, got, want)
		}
	}
	checkStr("token_env", wantTokEnv)
	checkStr("user_env", wantUserEnv)
	checkStr("password_env", wantPassEnv)
	checkStr("creds_file", wantCreds)
	if wantCA == "" {
		if _, hasTLS := blk["tls"]; hasTLS {
			t.Fatalf("%s.tls should be omitted when CAFile is empty, got %v", name, blk["tls"])
		}
	} else {
		tlsMap, _ := blk["tls"].(map[string]any)
		if tlsMap == nil || tlsMap["ca_file"] != wantCA {
			t.Fatalf("%s.tls.ca_file = %v, want %q", name, tlsMap, wantCA)
		}
	}
}

func TestWriteTrustedProfileUsesProtocolRegistryAndPreservesAuthConfig(t *testing.T) {
	tmp := t.TempDir()
	home := filepath.Join(tmp, "home")
	root := filepath.Join(home, ".local", "state", "agent-bus")
	cfgDir := filepath.Join(home, ".config", "agent-bus")
	_ = os.MkdirAll(cfgDir, 0o700)
	env := map[string]string{
		"HOME":            home,
		"XDG_CONFIG_HOME": filepath.Join(home, ".config"),
		"XDG_STATE_HOME":  filepath.Join(home, ".local", "state"),
	}

	// Seed config with stale protocol.store, existing auth env refs, TLS CA, and literal creds that must be stripped.
	seedNats := map[string]any{
		"type":         "nats",
		"servers":      []string{"tls://old.broker.test:4222"},
		"namespace":    "teamns",
		"token_env":    "EXISTING_NATS_TOK",
		"user_env":     "EXISTING_NATS_USR",
		"password_env": "EXISTING_NATS_PW",
		"creds_file":   "/etc/nats/existing.creds",
		"tls":          map[string]any{"ca_file": "/etc/certs/existing-ca.pem"},
	}
	seedNats["tok"+"en"] = "never-persist-" + "lit-tok"
	seedNats["pass"+"word"] = "never-persist-" + "lit-pw"
	seed := map[string]any{
		"agent":  "agent-seed",
		"root":   root,
		"routes": []string{"nats"},
		"adapters": map[string]any{
			"nats": seedNats,
		},
		"protocol": map[string]any{
			"store": map[string]any{
				"type":    "nats",
				"servers": []string{"tls://old.broker.test:4222"},
			},
		},
	}
	cfgPath := filepath.Join(cfgDir, "config.json")
	rawSeed, _ := json.MarshalIndent(seed, "", "  ")
	if err := os.WriteFile(cfgPath, rawSeed, 0o600); err != nil {
		t.Fatal(err)
	}

	// 1. WriteTrustedProfile with empty auth/CA fields preserves existing auth env refs & CA,
	//    writes protocol.registry (not protocol.store), and strips literal creds.
	written, err := WriteTrustedProfile(Options{
		Env:       env,
		Root:      root,
		Namespace: "teamns",
	}, "tls://broker.example.test:4222", "")
	if err != nil {
		t.Fatalf("WriteTrustedProfile preserve pass failed: %v", err)
	}
	if written != cfgPath {
		t.Fatalf("written path = %q, want %q", written, cfgPath)
	}
	raw, err := os.ReadFile(written)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(raw), "never-persist-") {
		t.Fatalf("literal credentials leaked into written profile: %s", string(raw))
	}
	var doc map[string]any
	if err := json.Unmarshal(raw, &doc); err != nil {
		t.Fatal(err)
	}
	protoDoc, _ := doc["protocol"].(map[string]any)
	if protoDoc == nil {
		t.Fatalf("missing protocol section: %s", string(raw))
	}
	if _, hasStaleStore := protoDoc["store"]; hasStaleStore {
		t.Fatalf("stale protocol.store must be removed when writing protocol.registry: %s", string(raw))
	}
	ads, _ := doc["adapters"].(map[string]any)
	assertNatsBlockFields(t, "adapters.nats", ads["nats"].(map[string]any),
		"tls://broker.example.test:4222", false,
		"/etc/certs/existing-ca.pem", "EXISTING_NATS_TOK", "EXISTING_NATS_USR", "EXISTING_NATS_PW", "/etc/nats/existing.creds")
	assertNatsBlockFields(t, "directory", doc["directory"].(map[string]any),
		"tls://broker.example.test:4222", false,
		"/etc/certs/existing-ca.pem", "EXISTING_NATS_TOK", "EXISTING_NATS_USR", "EXISTING_NATS_PW", "/etc/nats/existing.creds")
	assertNatsBlockFields(t, "mailbox", doc["mailbox"].(map[string]any),
		"tls://broker.example.test:4222", true,
		"/etc/certs/existing-ca.pem", "EXISTING_NATS_TOK", "EXISTING_NATS_USR", "EXISTING_NATS_PW", "/etc/nats/existing.creds")
	assertNatsBlockFields(t, "protocol.registry", protoDoc["registry"].(map[string]any),
		"tls://broker.example.test:4222", false,
		"/etc/certs/existing-ca.pem", "EXISTING_NATS_TOK", "EXISTING_NATS_USR", "EXISTING_NATS_PW", "/etc/nats/existing.creds")

	// 2. Non-empty opts override existing auth/CA values cleanly across all four blocks.
	_, err = WriteTrustedProfile(Options{
		Env:         env,
		Root:        root,
		Namespace:   "teamns",
		TokenEnv:    "NEW_NATS_TOK",
		UserEnv:     "NEW_NATS_USR",
		PasswordEnv: "NEW_NATS_PW",
		CredsFile:   "/etc/nats/new.creds",
		CAFile:      "/etc/certs/new-ca.pem",
	}, "tls://next.broker.test:4222", "")
	if err != nil {
		t.Fatalf("WriteTrustedProfile override pass failed: %v", err)
	}
	raw2, err := os.ReadFile(written)
	if err != nil {
		t.Fatal(err)
	}
	var doc2 map[string]any
	_ = json.Unmarshal(raw2, &doc2)
	ads2 := doc2["adapters"].(map[string]any)
	proto2 := doc2["protocol"].(map[string]any)
	assertNatsBlockFields(t, "adapters.nats", ads2["nats"].(map[string]any),
		"tls://next.broker.test:4222", false,
		"/etc/certs/new-ca.pem", "NEW_NATS_TOK", "NEW_NATS_USR", "NEW_NATS_PW", "/etc/nats/new.creds")
	assertNatsBlockFields(t, "directory", doc2["directory"].(map[string]any),
		"tls://next.broker.test:4222", false,
		"/etc/certs/new-ca.pem", "NEW_NATS_TOK", "NEW_NATS_USR", "NEW_NATS_PW", "/etc/nats/new.creds")
	assertNatsBlockFields(t, "mailbox", doc2["mailbox"].(map[string]any),
		"tls://next.broker.test:4222", true,
		"/etc/certs/new-ca.pem", "NEW_NATS_TOK", "NEW_NATS_USR", "NEW_NATS_PW", "/etc/nats/new.creds")
	assertNatsBlockFields(t, "protocol.registry", proto2["registry"].(map[string]any),
		"tls://next.broker.test:4222", false,
		"/etc/certs/new-ca.pem", "NEW_NATS_TOK", "NEW_NATS_USR", "NEW_NATS_PW", "/etc/nats/new.creds")
}

func TestSetupAutoExternalPreservesAuthAndCAOnRerun(t *testing.T) {
	ctx := context.Background()
	tmp := t.TempDir()
	home := filepath.Join(tmp, "home")
	root := filepath.Join(home, ".local", "state", "agent-bus")
	env := map[string]string{
		"HOME":            home,
		"XDG_CONFIG_HOME": filepath.Join(home, ".config"),
		"XDG_STATE_HOME":  filepath.Join(home, ".local", "state"),
		"AGENT_BUS_AGENT": "agent-ext",
	}

	// First configure external mode with full auth env refs + CA.
	res1, err := Setup(ctx, SetupOptions{
		Service: Options{
			CWD:          tmp,
			Env:          env,
			Root:         root,
			ExternalNATS: "tls://broker.example.test:4222",
			CAFile:       "/etc/certs/team-ca.pem",
			TokenEnv:     "TEAM_TOK_ENV",
			UserEnv:      "TEAM_USR_ENV",
			PasswordEnv:  "TEAM_PW_ENV",
			CredsFile:    "/etc/nats/team.creds",
		},
		Mode:             "external",
		ReadDescriptorFn: func(string) map[string]any { return map[string]any{"running": false} },
		VerifyBusFn: func(ctx context.Context, opts Options, mode string) (string, []string, error) {
			return "agent-ext@host", []string{"nats"}, nil
		},
	}, nil)
	if err != nil {
		t.Fatalf("Setup(external) failed: %v", err)
	}

	// Re-run `setup --mode auto` with empty auth/CA flags -> must stay external and preserve every auth/CA field.
	var verifiedOpts Options
	res2, err := Setup(ctx, SetupOptions{
		Service: Options{
			CWD:  tmp,
			Env:  env,
			Root: root,
		},
		Mode:             "auto",
		ReadDescriptorFn: func(string) map[string]any { return map[string]any{"running": false} },
		VerifyBusFn: func(ctx context.Context, opts Options, mode string) (string, []string, error) {
			verifiedOpts = opts
			return "agent-ext@host", []string{"nats"}, nil
		},
	}, nil)
	if err != nil {
		t.Fatalf("Setup(auto rerun on external) failed: %v", err)
	}
	if res2.Mode != "external" || res2.NATSURL != "tls://broker.example.test:4222" {
		t.Fatalf("unexpected auto rerun result: %+v", res2)
	}
	if verifiedOpts.TokenEnv != "TEAM_TOK_ENV" || verifiedOpts.UserEnv != "TEAM_USR_ENV" ||
		verifiedOpts.PasswordEnv != "TEAM_PW_ENV" || verifiedOpts.CredsFile != "/etc/nats/team.creds" ||
		verifiedOpts.CAFile != "/etc/certs/team-ca.pem" {
		t.Fatalf("auto rerun stripped opts auth/CA fields: %+v", verifiedOpts)
	}

	raw, err := os.ReadFile(res1.ConfigPath)
	if err != nil {
		t.Fatal(err)
	}
	var doc map[string]any
	_ = json.Unmarshal(raw, &doc)
	ads := doc["adapters"].(map[string]any)
	proto := doc["protocol"].(map[string]any)
	if _, hasStore := proto["store"]; hasStore {
		t.Fatalf("protocol.store must not exist: %s", string(raw))
	}
	assertNatsBlockFields(t, "adapters.nats", ads["nats"].(map[string]any),
		"tls://broker.example.test:4222", false,
		"/etc/certs/team-ca.pem", "TEAM_TOK_ENV", "TEAM_USR_ENV", "TEAM_PW_ENV", "/etc/nats/team.creds")
	assertNatsBlockFields(t, "protocol.registry", proto["registry"].(map[string]any),
		"tls://broker.example.test:4222", false,
		"/etc/certs/team-ca.pem", "TEAM_TOK_ENV", "TEAM_USR_ENV", "TEAM_PW_ENV", "/etc/nats/team.creds")
}

func TestSetupSwitchingToExternalOrLocalStopsRunningEmbeddedService(t *testing.T) {
	ctx := context.Background()

	t.Run("external stops OS-managed embedded service", func(t *testing.T) {
		tmp := t.TempDir()
		home := filepath.Join(tmp, "home")
		root := filepath.Join(home, ".local", "state", "agent-bus")
		env := map[string]string{
			"HOME":            home,
			"XDG_CONFIG_HOME": filepath.Join(home, ".config"),
			"XDG_STATE_HOME":  filepath.Join(home, ".local", "state"),
		}

		desc := map[string]any{"running": true, "healthy": true, "mode": "embedded", "pid": 424242}
		var events []string
		res, err := Setup(ctx, SetupOptions{
			Service: Options{
				CWD:          tmp,
				Env:          env,
				Root:         root,
				ExternalNATS: "tls://broker.example.test:4222",
			},
			Mode: "external",
			ServiceStatusFn: func(opts Options) (string, error) {
				return "running", nil
			},
			ServiceControlFn: func(opts Options, action string) error {
				events = append(events, "os:"+action)
				if action == "stop" {
					desc["running"] = false
				}
				return nil
			},
			StopDetachedFn: func(r string) error {
				events = append(events, "detached:stop")
				return nil
			},
			ReadDescriptorFn: func(string) map[string]any { return desc },
			VerifyBusFn: func(ctx context.Context, opts Options, mode string) (string, []string, error) {
				events = append(events, "verify:"+mode)
				return "agent-ext@host", []string{"nats"}, nil
			},
		}, nil)
		if err != nil {
			t.Fatalf("Setup(external) failed: %v", err)
		}
		if res.Mode != "external" {
			t.Fatalf("unexpected mode: %s", res.Mode)
		}
		if strings.Join(events, ",") != "os:stop,verify:external" {
			t.Fatalf("expected OS service stop before verify, got %v", events)
		}
	})

	t.Run("external stops detached embedded service when OS service not installed", func(t *testing.T) {
		tmp := t.TempDir()
		home := filepath.Join(tmp, "home")
		root := filepath.Join(home, ".local", "state", "agent-bus")
		env := map[string]string{
			"HOME":            home,
			"XDG_CONFIG_HOME": filepath.Join(home, ".config"),
			"XDG_STATE_HOME":  filepath.Join(home, ".local", "state"),
		}

		desc := map[string]any{"running": true, "healthy": true, "mode": "embedded", "pid": 424243}
		var stoppedRoot string
		osControlCalled := false
		_, err := Setup(ctx, SetupOptions{
			Service: Options{
				CWD:          tmp,
				Env:          env,
				Root:         root,
				ExternalNATS: "tls://broker.example.test:4222",
			},
			Mode: "external",
			ServiceStatusFn: func(opts Options) (string, error) {
				return "not_installed", nil
			},
			ServiceControlFn: func(opts Options, action string) error {
				osControlCalled = true
				return nil
			},
			StopDetachedFn: func(r string) error {
				stoppedRoot = r
				desc["running"] = false
				return nil
			},
			ReadDescriptorFn: func(string) map[string]any { return desc },
			VerifyBusFn: func(ctx context.Context, opts Options, mode string) (string, []string, error) {
				return "agent-ext@host", []string{"nats"}, nil
			},
		}, nil)
		if err != nil {
			t.Fatalf("Setup(external) failed: %v", err)
		}
		if osControlCalled {
			t.Fatal("expected OS ServiceControlFn not to be called when OS service is not_installed")
		}
		if stoppedRoot != root {
			t.Fatalf("expected StopDetachedFn(%q), got %q", root, stoppedRoot)
		}
	})

	t.Run("local stops running detached embedded service and cleans protocol.registry", func(t *testing.T) {
		tmp := t.TempDir()
		home := filepath.Join(tmp, "home")
		root := filepath.Join(home, ".local", "state", "agent-bus")
		env := map[string]string{
			"HOME":            home,
			"XDG_CONFIG_HOME": filepath.Join(home, ".config"),
			"XDG_STATE_HOME":  filepath.Join(home, ".local", "state"),
		}

		// Pre-write an embedded NATS profile with protocol.registry.
		if _, err := WriteTrustedProfile(Options{Env: env, Root: root, Namespace: "default"}, "tls://127.0.0.1:4222", "/tmp/ca.crt"); err != nil {
			t.Fatal(err)
		}

		desc := map[string]any{"running": true, "mode": "embedded", "pid": 424244}
		detachedStopped := false
		res, err := Setup(ctx, SetupOptions{
			Service: Options{
				CWD:  tmp,
				Env:  env,
				Root: root,
			},
			Mode:            "local",
			ServiceStatusFn: func(opts Options) (string, error) { return "not_installed", nil },
			StopDetachedFn: func(r string) error {
				detachedStopped = true
				desc["running"] = false
				return nil
			},
			ReadDescriptorFn: func(string) map[string]any { return desc },
			// Use real defaultVerifyBus to prove local config works cleanly after switching!
		}, nil)
		if err != nil {
			t.Fatalf("Setup(local) failed: %v", err)
		}
		if !detachedStopped || res.Mode != "local" {
			t.Fatalf("expected detached embedded service stopped and mode=local, got stopped=%v res=%+v", detachedStopped, res)
		}
		raw, err := os.ReadFile(res.ConfigPath)
		if err != nil {
			t.Fatal(err)
		}
		var doc map[string]any
		_ = json.Unmarshal(raw, &doc)
		if _, hasProto := doc["protocol"]; hasProto {
			t.Fatalf("local config must remove nats protocol.registry: %s", string(raw))
		}
	})
}

func TestMCPSetupLocalAndExternal(t *testing.T) {
	ctx := context.Background()
	tmp := t.TempDir()
	home := filepath.Join(tmp, "home")
	root := filepath.Join(home, ".local", "state", "agent-bus")
	env := map[string]string{
		"HOME":            home,
		"XDG_CONFIG_HOME": filepath.Join(home, ".config"),
		"XDG_STATE_HOME":  filepath.Join(home, ".local", "state"),
		"AGENT_BUS_AGENT": "agent-mcp",
	}

	// 1. Real end-to-end local mode via MCPSetup.
	rawRes, err := MCPSetup(ctx, tmp, env, map[string]any{
		"mode": "local",
		"root": root,
	})
	if err != nil {
		t.Fatalf("MCPSetup(local) failed: %v", err)
	}
	res, ok := rawRes.(*SetupResult)
	if !ok || !res.OK || !res.Ready || res.Mode != "local" {
		t.Fatalf("unexpected MCPSetup(local) result: %#v", rawRes)
	}

	// 2. External mode with full auth flags via MCPSetup (stubbing only bus verify + descriptor).
	prevHook := mcpSetupOptionsHook
	t.Cleanup(func() { mcpSetupOptionsHook = prevHook })
	mcpSetupOptionsHook = func(so *SetupOptions) {
		so.ReadDescriptorFn = func(string) map[string]any { return map[string]any{"running": false} }
		so.VerifyBusFn = func(ctx context.Context, opts Options, mode string) (string, []string, error) {
			return "agent-mcp@host", []string{"nats"}, nil
		}
	}

	rawExt, err := MCPSetup(ctx, tmp, env, map[string]any{
		"mode":          "external",
		"external_nats": "tls://broker.example.test:4222",
		"ca_file":       "/etc/certs/ext-ca.pem",
		"token_env":     "MCP_TOK_ENV",
		"user_env":      "MCP_USR_ENV",
		"password_env":  "MCP_PW_ENV",
		"creds_file":    "/etc/nats/mcp.creds",
		"profile":       "mcpprof",
		"root":          root,
		"namespace":     "mcpns",
		"port":          float64(4222),
		"no_tls":        false,
		"agent":         "agent-mcp",
	})
	if err != nil {
		t.Fatalf("MCPSetup(external) failed: %v", err)
	}
	extRes := rawExt.(*SetupResult)
	if !extRes.OK || extRes.Mode != "external" || extRes.NATSURL != "tls://broker.example.test:4222" {
		t.Fatalf("unexpected MCPSetup(external) result: %+v", extRes)
	}
	cfgBytes, err := os.ReadFile(extRes.ConfigPath)
	if err != nil {
		t.Fatal(err)
	}
	var doc map[string]any
	_ = json.Unmarshal(cfgBytes, &doc)
	proto := doc["protocol"].(map[string]any)
	assertNatsBlockFields(t, "protocol.registry", proto["registry"].(map[string]any),
		"tls://broker.example.test:4222", false,
		"/etc/certs/ext-ca.pem", "MCP_TOK_ENV", "MCP_USR_ENV", "MCP_PW_ENV", "/etc/nats/mcp.creds")

	// 3. Invalid argument type returns usage error.
	if _, err := MCPSetup(ctx, tmp, env, map[string]any{"port": "not-an-int"}); !buserr.HasCode(err, "usage") {
		t.Fatalf("expected usage error for invalid port, got %v", err)
	}
}

func TestMCPServiceControlLifecycleAndDetachedFallback(t *testing.T) {
	ctx := context.Background()
	tmp := t.TempDir()
	home := filepath.Join(tmp, "home")
	root := filepath.Join(home, ".local", "state", "agent-bus")
	env := map[string]string{
		"HOME":            home,
		"XDG_CONFIG_HOME": filepath.Join(home, ".config"),
		"XDG_STATE_HOME":  filepath.Join(home, ".local", "state"),
	}

	prev := mcpControlHooksOverride
	t.Cleanup(func() { mcpControlHooksOverride = prev })

	// 1. Invalid / missing action fails cleanly.
	if _, err := MCPServiceControl(ctx, tmp, env, map[string]any{}); !buserr.HasCode(err, "usage") {
		t.Fatalf("expected usage error for missing action, got %v", err)
	}
	if _, err := MCPServiceControl(ctx, tmp, env, map[string]any{"action": "bogus"}); !buserr.HasCode(err, "usage") {
		t.Fatalf("expected usage error for bogus action, got %v", err)
	}

	// 2. OS service install + start + uninstall.
	var gotOpts Options
	osState := "not_installed"
	desc := map[string]any{"running": false}
	mcpControlHooksOverride = &controlHooks{
		statusFn: func(opts Options) (string, error) { return osState, nil },
		controlFn: func(opts Options, action string) (string, error) {
			gotOpts = opts
			switch action {
			case "install":
				osState = "stopped"
			case "start":
				osState = "running"
				desc = map[string]any{"running": true, "healthy": true, "pid": 7771}
			case "uninstall":
				osState = "not_installed"
				desc = map[string]any{"running": false}
			}
			return "com.agentbus.runtime.ctrlprof", nil
		},
		readDescriptorFn: func(string) map[string]any { return desc },
	}

	resInstall, err := MCPServiceControl(ctx, tmp, env, map[string]any{
		"action":        "install",
		"profile":       "ctrlprof",
		"root":          root,
		"external_nats": "tls://broker.example.test:4222",
		"ca_file":       "/etc/certs/ctrl-ca.pem",
		"token_env":     "CTRL_TOK_ENV",
		"write_profile": true,
	})
	if err != nil {
		t.Fatalf("MCPServiceControl(install) failed: %v", err)
	}
	mInstall := resInstall.(map[string]any)
	if mInstall["ok"] != true || mInstall["action"] != "install" || mInstall["status"] != "stopped" || mInstall["pid"] != 0 {
		t.Fatalf("unexpected install result: %+v", mInstall)
	}
	if gotOpts.TokenEnv != "CTRL_TOK_ENV" || gotOpts.CAFile != "/etc/certs/ctrl-ca.pem" {
		t.Fatalf("expected auth flags forwarded into options, got %+v", gotOpts)
	}
	// Verify profile written by install contains protocol.registry + token_env + ca_file.
	profPath := filepath.Join(home, ".config", "agent-bus", "profiles", "ctrlprof.json")
	profRaw, err := os.ReadFile(profPath)
	if err != nil {
		t.Fatalf("expected install to write profile at %s: %v", profPath, err)
	}
	var profDoc map[string]any
	_ = json.Unmarshal(profRaw, &profDoc)
	assertNatsBlockFields(t, "protocol.registry", profDoc["protocol"].(map[string]any)["registry"].(map[string]any),
		"tls://broker.example.test:4222", false, "/etc/certs/ctrl-ca.pem", "CTRL_TOK_ENV", "", "", "")

	resStart, err := MCPServiceControl(ctx, tmp, env, map[string]any{"action": "start", "root": root})
	if err != nil {
		t.Fatalf("MCPServiceControl(start) failed: %v", err)
	}
	mStart := resStart.(map[string]any)
	if mStart["ok"] != true || mStart["status"] != "running" || mStart["pid"] != 7771 {
		t.Fatalf("unexpected start result: %+v", mStart)
	}

	// 3. Detached fallback for start, stop, restart when OS service manager fails.
	stoppedCount := 0
	startedPID := 8800
	mcpControlHooksOverride = &controlHooks{
		statusFn: func(opts Options) (string, error) { return "unsupported", errors.New("no systemd") },
		controlFn: func(opts Options, action string) (string, error) {
			return "com.agentbus.runtime", errors.New("launchd unavailable")
		},
		startDetachedFn: func(opts Options) (int, error) {
			startedPID++
			desc = map[string]any{"running": true, "healthy": true, "pid": startedPID}
			return startedPID, nil
		},
		stopDetachedFn: func(r string) error {
			stoppedCount++
			desc = map[string]any{"running": false}
			return nil
		},
		readDescriptorFn: func(string) map[string]any { return desc },
	}

	detStart, err := MCPServiceControl(ctx, tmp, env, map[string]any{"action": "start", "root": root})
	if err != nil {
		t.Fatalf("detached start failed: %v", err)
	}
	mDetStart := detStart.(map[string]any)
	if mDetStart["ok"] != true || mDetStart["status"] != "running" || mDetStart["pid"] != 8801 {
		t.Fatalf("unexpected detached start result: %+v", mDetStart)
	}

	detRestart, err := MCPServiceControl(ctx, tmp, env, map[string]any{"action": "restart", "root": root})
	if err != nil {
		t.Fatalf("detached restart failed: %v", err)
	}
	mDetRestart := detRestart.(map[string]any)
	if mDetRestart["ok"] != true || mDetRestart["status"] != "running" || mDetRestart["pid"] != 8802 || stoppedCount != 1 {
		t.Fatalf("unexpected detached restart result: %+v stoppedCount=%d", mDetRestart, stoppedCount)
	}

	detStop, err := MCPServiceControl(ctx, tmp, env, map[string]any{"action": "stop", "root": root})
	if err != nil {
		t.Fatalf("detached stop failed: %v", err)
	}
	mDetStop := detStop.(map[string]any)
	if mDetStop["ok"] != true || mDetStop["status"] != "stopped" || mDetStop["pid"] != 0 || stoppedCount != 2 {
		t.Fatalf("unexpected detached stop result: %+v stoppedCount=%d", mDetStop, stoppedCount)
	}
}

func TestMCPServiceLogsTailClampAndSecretScrubbing(t *testing.T) {
	ctx := context.Background()
	tmp := t.TempDir()
	home := filepath.Join(tmp, "home")
	root := filepath.Join(home, ".local", "state", "agent-bus")
	env := map[string]string{
		"HOME":            home,
		"XDG_CONFIG_HOME": filepath.Join(home, ".config"),
		"XDG_STATE_HOME":  filepath.Join(home, ".local", "state"),
	}

	// 1. Missing log file returns empty lines cleanly.
	emptyRes, err := MCPServiceLogs(ctx, tmp, env, map[string]any{"root": root})
	if err != nil {
		t.Fatalf("MCPServiceLogs(missing) failed: %v", err)
	}
	mEmpty := emptyRes.(map[string]any)
	if mEmpty["total_lines"] != 0 || len(mEmpty["lines"].([]string)) != 0 {
		t.Fatalf("expected empty logs, got %+v", mEmpty)
	}

	// 2. Write 600 log lines including secret-shaped payloads (constructed dynamically to stay hygiene-clean).
	logPath := filepath.Join(root, "logs", "service.log")
	if err := os.MkdirAll(filepath.Dir(logPath), 0o700); err != nil {
		t.Fatal(err)
	}
	ghSecret := "ghp" + "_" + strings.Repeat("Z", 36)
	bearerSecret := "Bear" + "er " + strings.Repeat("q", 28)
	urlCred := "nats://user:" + "supersecretpass@broker.example.test:4222"

	var sb strings.Builder
	for i := 1; i <= 597; i++ {
		_, _ = fmt.Fprintf(&sb, "line-%03d normal service message\n", i)
	}
	_, _ = fmt.Fprintf(&sb, "line-598 leaked %s\n", ghSecret)
	_, _ = fmt.Fprintf(&sb, "line-599 auth %s\n", bearerSecret)
	_, _ = fmt.Fprintf(&sb, "line-600 url %s\n", urlCred)
	if err := os.WriteFile(logPath, []byte(sb.String()), 0o600); err != nil {
		t.Fatal(err)
	}

	// Default lines = 100, secrets scrubbed.
	defRes, err := MCPServiceLogs(ctx, tmp, env, map[string]any{"root": root})
	if err != nil {
		t.Fatalf("MCPServiceLogs(default) failed: %v", err)
	}
	mDef := defRes.(map[string]any)
	defLines := mDef["lines"].([]string)
	if mDef["log_file"] != logPath || mDef["total_lines"] != 600 || len(defLines) != 100 {
		t.Fatalf("unexpected default logs result: log_file=%v total=%v len=%d", mDef["log_file"], mDef["total_lines"], len(defLines))
	}
	joined := strings.Join(defLines, "\n")
	for _, rawSecret := range []string{ghSecret, bearerSecret, "supersecretpass"} {
		if strings.Contains(joined, rawSecret) {
			t.Fatalf("secret %q was NOT scrubbed from service logs: %s", rawSecret, joined)
		}
	}
	if !strings.Contains(joined, "[redacted:github-token]") ||
		!strings.Contains(joined, "[redacted:bearer-token]") ||
		!strings.Contains(joined, "[redacted:url-credentials]") {
		t.Fatalf("expected redaction markers in scrubbed tail, got last 3 lines: %v", defLines[len(defLines)-3:])
	}

	// Clamp upper bound (>500 -> 500).
	hiRes, err := MCPServiceLogs(ctx, tmp, env, map[string]any{"root": root, "lines": float64(999)})
	if err != nil {
		t.Fatalf("MCPServiceLogs(999) failed: %v", err)
	}
	if got := len(hiRes.(map[string]any)["lines"].([]string)); got != 500 {
		t.Fatalf("expected lines clamped to 500, got %d", got)
	}

	// Clamp lower bound (<=0 -> 1).
	loRes, err := MCPServiceLogs(ctx, tmp, env, map[string]any{"root": root, "lines": 0})
	if err != nil {
		t.Fatalf("MCPServiceLogs(0) failed: %v", err)
	}
	loLines := loRes.(map[string]any)["lines"].([]string)
	if len(loLines) != 1 || !strings.HasPrefix(loLines[0], "line-600") {
		t.Fatalf("expected lines clamped to 1 (last line), got %v", loLines)
	}

	// Non-integer lines returns usage error.
	if _, err := MCPServiceLogs(ctx, tmp, env, map[string]any{"root": root, "lines": "many"}); !buserr.HasCode(err, "usage") {
		t.Fatalf("expected usage error for non-integer lines, got %v", err)
	}
}

func TestServiceConfigPropagatesAuthAndCAFlags(t *testing.T) {
	cfg := serviceConfig(Options{
		Profile:      "team",
		Root:         "/tmp/ab-root",
		Namespace:    "teamns",
		ExternalNATS: "tls://broker.example.test:4222",
		CAFile:       "/etc/certs/ca.pem",
		TokenEnv:     "TEAM_TOK",
		UserEnv:      "TEAM_USR",
		PasswordEnv:  "TEAM_PW",
		CredsFile:    "/etc/nats/team.creds",
		WireCodec:    "protobuf-v2",
		WriteProfile: true,
	})
	joined := strings.Join(cfg.Arguments, " ")
	for _, want := range []string{
		"--ca-file /etc/certs/ca.pem",
		"--token-env TEAM_TOK",
		"--user-env TEAM_USR",
		"--password-env TEAM_PW",
		"--creds-file /etc/nats/team.creds",
		"--wire-codec protobuf-v2",
		"--write-profile",
	} {
		if !strings.Contains(joined, want) {
			t.Fatalf("serviceConfig arguments missing %q: %v", want, cfg.Arguments)
		}
	}
}

func TestWriteTrustedProfileWireCodecPersistenceAndSetupFlags(t *testing.T) {
	ctx := context.Background()
	tmp := t.TempDir()
	home := filepath.Join(tmp, "home")
	root := filepath.Join(home, ".local", "state", "agent-bus")
	env := map[string]string{
		"HOME":            home,
		"XDG_CONFIG_HOME": filepath.Join(home, ".config"),
		"XDG_STATE_HOME":  filepath.Join(home, ".local", "state"),
		"AGENT_BUS_AGENT": "agent-wc",
	}

	// 1. Default WriteTrustedProfile (empty WireCodec) must NOT write "wire_codec" key into user config.
	cfgPath, err := WriteTrustedProfile(Options{
		Env:       env,
		Root:      root,
		Namespace: "default",
	}, "tls://127.0.0.1:4222", "")
	if err != nil {
		t.Fatalf("WriteTrustedProfile(empty wire_codec): %v", err)
	}
	raw, err := os.ReadFile(cfgPath)
	if err != nil {
		t.Fatal(err)
	}
	var doc map[string]any
	if err := json.Unmarshal(raw, &doc); err != nil {
		t.Fatal(err)
	}
	if _, exists := doc["wire_codec"]; exists {
		t.Fatalf("expected wire_codec omitted when not explicitly passed, got: %s", string(raw))
	}

	// 2. Explicit WireCodec writes "wire_codec" into user config cleanly.
	_, err = WriteTrustedProfile(Options{
		Env:       env,
		Root:      root,
		Namespace: "default",
		WireCodec: "protobuf-v2",
	}, "tls://127.0.0.1:4222", "")
	if err != nil {
		t.Fatalf("WriteTrustedProfile(protobuf-v2): %v", err)
	}
	raw2, err := os.ReadFile(cfgPath)
	if err != nil {
		t.Fatal(err)
	}
	var doc2 map[string]any
	_ = json.Unmarshal(raw2, &doc2)
	if doc2["wire_codec"] != "protobuf-v2" {
		t.Fatalf("expected wire_codec=protobuf-v2, got %v (%s)", doc2["wire_codec"], string(raw2))
	}

	// 3. Subsequent call without explicit WireCodec preserves existing wire_codec.
	_, err = WriteTrustedProfile(Options{
		Env:       env,
		Root:      root,
		Namespace: "default",
	}, "tls://127.0.0.1:4222", "")
	if err != nil {
		t.Fatalf("WriteTrustedProfile(preserve): %v", err)
	}
	raw3, _ := os.ReadFile(cfgPath)
	var doc3 map[string]any
	_ = json.Unmarshal(raw3, &doc3)
	if doc3["wire_codec"] != "protobuf-v2" {
		t.Fatalf("expected existing wire_codec preserved, got %v", doc3["wire_codec"])
	}

	// 4. Invalid wire_codec fails with usage error.
	if _, err := WriteTrustedProfile(Options{
		Env:       env,
		Root:      root,
		Namespace: "default",
		WireCodec: "cbor-v9",
	}, "tls://127.0.0.1:4222", ""); !buserr.HasCode(err, "usage") {
		t.Fatalf("expected usage error for invalid wire_codec, got %v", err)
	}

	// 5. SetupCLIHandler forwards --wire-codec cleanly into local profile.
	var outBuf, errBuf bytes.Buffer
	code := cli.Run(ctx, []string{"setup", "--mode", "local", "--root", root, "--wire-codec", "json-v1", "--json"}, cli.Runtime{
		CWD:          tmp,
		Env:          env,
		Stdout:       &outBuf,
		Stderr:       &errBuf,
		SetupHandler: SetupCLIHandler,
	})
	if code != cli.ExitOK {
		t.Fatalf("SetupCLIHandler(--wire-codec json-v1) failed code=%d out=%s err=%s", code, outBuf.String(), errBuf.String())
	}
	raw4, _ := os.ReadFile(cfgPath)
	var doc4 map[string]any
	_ = json.Unmarshal(raw4, &doc4)
	if doc4["wire_codec"] != "json-v1" {
		t.Fatalf("expected SetupCLIHandler to persist wire_codec=json-v1, got %v", doc4["wire_codec"])
	}

	// 6. MCPSetup forwards wire_codec cleanly.
	if _, err := MCPSetup(ctx, tmp, env, map[string]any{
		"mode":       "local",
		"root":       root,
		"wire_codec": "auto",
	}); err != nil {
		t.Fatalf("MCPSetup(wire_codec=auto): %v", err)
	}
	raw5, _ := os.ReadFile(cfgPath)
	var doc5 map[string]any
	_ = json.Unmarshal(raw5, &doc5)
	if doc5["wire_codec"] != "auto" {
		t.Fatalf("expected MCPSetup to persist wire_codec=auto, got %v", doc5["wire_codec"])
	}

	// 7. Descriptor JSON exposes wire_codec and wire_versions cleanly.
	d := Descriptor{
		Version:      version.Version,
		WireVersion:  version.WireVersion,
		WireVersions: version.WireVersions,
		WireCodec:    "protobuf-v2",
	}
	db, err := json.Marshal(d)
	if err != nil {
		t.Fatal(err)
	}
	var dm map[string]any
	_ = json.Unmarshal(db, &dm)
	if dm["wire_codec"] != "protobuf-v2" {
		t.Fatalf("Descriptor missing wire_codec: %s", string(db))
	}
	wvs, _ := dm["wire_versions"].([]any)
	if len(wvs) != 2 || wvs[0] != "1.4.0" || wvs[1] != "2.0.0" {
		t.Fatalf("Descriptor wire_versions mismatch: %s", string(db))
	}
}

func TestCLIProtocolSwitchWireCodecAndRoutePreservation(t *testing.T) {
	ctx := context.Background()
	tmp := t.TempDir()
	home := filepath.Join(tmp, "home")
	repo := filepath.Join(tmp, "repo")
	root := filepath.Join(home, ".local", "state", "agent-bus")
	cfgDir := filepath.Join(home, ".config", "agent-bus")
	_ = os.MkdirAll(repo, 0o755)
	_ = os.MkdirAll(cfgDir, 0o700)

	env := map[string]string{
		"HOME":                 home,
		"XDG_CONFIG_HOME":      filepath.Join(home, ".config"),
		"XDG_STATE_HOME":       filepath.Join(home, ".local", "state"),
		"AGENT_BUS_CONFIG":     filepath.Join(cfgDir, "config.json"),
		"AGENT_BUS_ROOT":       root,
		"AGENT_BUS_AGENT":      "agent-proto",
		"AGENT_BUS_HOST":       "claude",
		"AGENT_BUS_SESSION_ID": "proto-cli-sess",
	}
	runCLI := func(args ...string) (int, string, string) {
		var outBuf, errBuf bytes.Buffer
		code := cli.Run(ctx, args, cli.Runtime{
			CWD:    repo,
			Env:    env,
			Stdout: &outBuf,
			Stderr: &errBuf,
		})
		return code, outBuf.String(), errBuf.String()
	}

	// Usage text includes protocol switch --wire note.
	code, helpOut, errOut := runCLI("--help")
	if code != cli.ExitOK || !strings.Contains(helpOut, "protocol switch [--wire protobuf-v2|json-v1]") {
		t.Fatalf("expected --help to mention protocol switch [--wire protobuf-v2|json-v1], code=%d out=%s err=%s", code, helpOut, errOut)
	}

	// Initialize local config and protocol publisher keys.
	if code, _, errOut = runCLI("init", "--agent", "agent-proto", "--root", root, "--json"); code != cli.ExitOK {
		t.Fatalf("init failed: %d %s", code, errOut)
	}
	if code, _, errOut = runCLI("protocol", "init", "--json"); code != cli.ExitOK {
		t.Fatalf("protocol init failed: %d %s", code, errOut)
	}

	// 1. Switch wire codec to protobuf-v2 via --wire flag (--json).
	code, out, errOut := runCLI("protocol", "switch", "--wire", "protobuf-v2", "--json")
	if code != cli.ExitOK {
		t.Fatalf("protocol switch --wire protobuf-v2 failed: code=%d out=%s err=%s", code, out, errOut)
	}
	var rec1 map[string]any
	if err := json.Unmarshal([]byte(out), &rec1); err != nil {
		t.Fatalf("parse rec1: %v (%s)", err, out)
	}
	rev1, _ := rec1["revision"].(string)
	b1, _ := rec1["bundle"].(map[string]any)
	if rev1 == "" || int(rec1["sequence"].(float64)) != 1 || b1["wire_codec"] != "protobuf-v2" {
		t.Fatalf("unexpected protobuf-v2 activation: %+v", rec1)
	}
	if !strings.Contains(out, `"wire-protobuf-v2"`) {
		t.Fatalf("expected wire-protobuf-v2 capability in activation: %s", out)
	}

	// 2. Mismatched --expected fails with protocol_conflict.
	code, _, errOut = runCLI("protocol", "switch", "--wire", "json-v1", "--expected", "wrong-revision", "--json")
	if code == cli.ExitOK || !strings.Contains(errOut, "protocol_conflict") {
		t.Fatalf("expected protocol_conflict on wrong --expected, got code=%d err=%s", code, errOut)
	}

	// 3. Switch wire codec to json-v1 in text mode with matching --expected.
	code, out, errOut = runCLI("protocol", "switch", "--wire", "json-v1", "--expected", rev1)
	if code != cli.ExitOK || !strings.Contains(out, "json-v1") || !strings.Contains(out, "seq=2") || !strings.Contains(out, "revision=") {
		t.Fatalf("protocol switch --wire json-v1 text output mismatch: code=%d out=%q err=%q", code, out, errOut)
	}

	// 4. --clear-wire parses as a boolean flag (no value needed) and unsets wire_codec.
	code, out, errOut = runCLI("protocol", "switch", "--clear-wire", "--json")
	if code != cli.ExitOK {
		t.Fatalf("protocol switch --clear-wire failed: code=%d out=%s err=%s", code, out, errOut)
	}
	var rec3 map[string]any
	if err := json.Unmarshal([]byte(out), &rec3); err != nil {
		t.Fatalf("parse rec3: %v (%s)", err, out)
	}
	b3, _ := rec3["bundle"].(map[string]any)
	if int(rec3["sequence"].(float64)) != 3 || b3["wire_codec"] != nil {
		t.Fatalf("expected cleared wire_codec at seq=3, got %+v", rec3)
	}

	// 5. Combining --wire with --clear-wire fails with usage exit code.
	code, _, _ = runCLI("protocol", "switch", "--wire", "auto", "--clear-wire")
	if code != cli.ExitUsage {
		t.Fatalf("expected ExitUsage combining --wire and --clear-wire, got %d", code)
	}

	// 6. Existing route switching (<routes...> and --clear) remains 100% intact.
	code, out, errOut = runCLI("protocol", "switch", "local", "--json")
	if code != cli.ExitOK || !strings.Contains(out, `"local"`) {
		t.Fatalf("route switch local failed: code=%d out=%s err=%s", code, out, errOut)
	}
	code, out, errOut = runCLI("protocol", "switch", "--clear", "--json")
	if code != cli.ExitOK {
		t.Fatalf("route switch --clear failed: code=%d out=%s err=%s", code, out, errOut)
	}
}

func TestCreateExtensionHostForwardsWiretapFormat(t *testing.T) {
	ctx := context.Background()
	tmp := t.TempDir()
	sinkPath := filepath.Join(tmp, "tap.ab2")

	cfgGood := &config.Config{
		Raw: map[string]any{
			"agent": "agent-tap",
			"root":  tmp,
			"extensions": map[string]any{
				"tap": map[string]any{
					"type":   "wiretap",
					"mode":   "tap",
					"path":   sinkPath,
					"format": "protobuf",
				},
			},
		},
	}
	host, err := bus.CreateExtensionHost(ctx, cfgGood, nil, nil, nil, nil, "")
	if err != nil {
		t.Fatalf("CreateExtensionHost(format=protobuf): %v", err)
	}
	defer func() { _ = host.Close(ctx) }()
	h, err := host.Health(ctx)
	if err != nil {
		t.Fatalf("host.Health: %v", err)
	}
	exts, _ := h["extensions"].(map[string]any)
	tapHealth, _ := exts["tap"].(map[string]any)
	if tapHealth["format"] != "protobuf" {
		t.Fatalf("expected CreateExtensionHost to forward format=protobuf, got %+v", tapHealth)
	}

	// Invalid format fails closed with bad_config.
	cfgBad := &config.Config{
		Raw: map[string]any{
			"agent": "agent-tap",
			"root":  tmp,
			"extensions": map[string]any{
				"tap": map[string]any{
					"type":   "wiretap",
					"mode":   "tap",
					"path":   sinkPath,
					"format": "xml",
				},
			},
		},
	}
	if _, err := bus.CreateExtensionHost(ctx, cfgBad, nil, nil, nil, nil, ""); !buserr.HasCode(err, "bad_config") {
		t.Fatalf("expected bad_config for invalid wiretap format in CreateExtensionHost, got %v", err)
	}
}
