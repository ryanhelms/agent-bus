package service

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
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

	// Verify fallback cleaned up NATS directory/protocol.store fields from config.json.
	cfgRaw, err := os.ReadFile(res.ConfigPath)
	if err != nil {
		t.Fatal(err)
	}
	var cfgDoc map[string]any
	_ = json.Unmarshal(cfgRaw, &cfgDoc)
	if _, hasDir := cfgDoc["directory"]; hasDir {
		t.Fatalf("fallback local config must not retain nats directory: %s", string(cfgRaw))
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
