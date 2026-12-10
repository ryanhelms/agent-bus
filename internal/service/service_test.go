package service

import (
	"bytes"
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	natsserver "github.com/nats-io/nats-server/v2/server"

	"github.com/ryanhelms/agent-bus/internal/bus"
	"github.com/ryanhelms/agent-bus/internal/cli"
)

func TestServiceEmbeddedTLSProvisionProfileAndInterop(t *testing.T) {
	tmp := t.TempDir()
	home := filepath.Join(tmp, "home")
	work := filepath.Join(tmp, "repo")
	root := filepath.Join(home, ".local", "state", "agent-bus")
	cfgDir := filepath.Join(home, ".config", "agent-bus")
	_ = os.MkdirAll(cfgDir, 0o700)
	_ = os.MkdirAll(work, 0o755)

	wiretapLog := filepath.Join(tmp, "wiretap.ndjson")
	cfgPath := filepath.Join(cfgDir, "config.json")
	initCfg, _ := json.MarshalIndent(map[string]any{
		"agent": "agent-service",
		"root":  root,
		"extensions": map[string]any{
			"audit": map[string]any{
				"type":    "wiretap",
				"enabled": true,
				"path":    wiretapLog,
			},
		},
	}, "", "  ")
	_ = os.WriteFile(cfgPath, initCfg, 0o600)

	env := map[string]string{
		"HOME":            home,
		"XDG_CONFIG_HOME": filepath.Join(home, ".config"),
		"XDG_STATE_HOME":  filepath.Join(home, ".local", "state"),
		"AGENT_BUS_ROOT":  root,
	}

	readyCh := make(chan map[string]any, 1)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	var logBuf bytes.Buffer
	errCh := make(chan error, 1)
	go func() {
		errCh <- Run(ctx, Options{
			CWD:          work,
			Env:          env,
			Profile:      "localdev",
			Root:         root,
			Host:         "127.0.0.1",
			Port:         -1,
			Namespace:    "svctest",
			WriteProfile: true,
			OnReady: func(desc map[string]any) {
				readyCh <- desc
			},
		}, &logBuf)
	}()

	var desc map[string]any
	select {
	case desc = <-readyCh:
	case sErr := <-errCh:
		t.Fatalf("service.Run exited early: %v (logs=%s)", sErr, logBuf.String())
	case <-time.After(10 * time.Second):
		t.Fatalf("timed out waiting for service ready (logs=%s)", logBuf.String())
	}

	if desc["running"] != true || desc["tls"] != true || desc["mode"] != "embedded" {
		t.Fatalf("unexpected service descriptor: %+v", desc)
	}
	caFile, _ := desc["tls_ca_file"].(string)
	if caFile == "" {
		t.Fatal("missing tls_ca_file in service.json")
	}
	if _, err := os.Stat(caFile); err != nil {
		t.Fatalf("CA file missing: %v", err)
	}
	profPath, _ := desc["profile_path"].(string)
	if profPath == "" || !strings.HasSuffix(profPath, filepath.Join("profiles", "localdev.json")) {
		t.Fatalf("unexpected profile path: %q", profPath)
	}

	// Check service descriptor from disk via bus.ReadServiceDescriptor
	onDisk := bus.ReadServiceDescriptor(root)
	if onDisk["running"] != true || onDisk["namespace"] != "svctest" {
		t.Fatalf("service.json mismatch on disk: %+v", onDisk)
	}

	// Drive real CLI messaging end-to-end against embedded TLS JetStream using auto-wired profile
	runSvcCLI := func(agent string, args ...string) string {
		t.Helper()
		cliEnv := map[string]string{
			"HOME":                 home,
			"XDG_CONFIG_HOME":      filepath.Join(home, ".config"),
			"XDG_STATE_HOME":       filepath.Join(home, ".local", "state"),
			"AGENT_BUS_ROOT":       root,
			"AGENT_BUS_AGENT":      agent,
			"AGENT_BUS_HOST":       "claude",
			"AGENT_BUS_SESSION_ID": "svc-" + agent,
		}
		var outB, errB bytes.Buffer
		full := append([]string{"--profile", "localdev"}, args...)
		code := cli.Run(context.Background(), full, cli.Runtime{
			CWD:            work,
			Env:            cliEnv,
			Stdout:         &outB,
			Stderr:         &errB,
			ServiceHandler: CLIHandler,
		})
		if code != cli.ExitOK {
			t.Fatalf("cli(%s %v) failed code=%d stdout=%s stderr=%s", agent, args, code, outB.String(), errB.String())
		}
		return outB.String()
	}

	_ = runSvcCLI("agent-alpha", "identity", "ensure", "--json")
	ensBeta := runSvcCLI("agent-beta", "identity", "ensure", "--json")
	var betaObj struct {
		Mailbox string `json:"mailbox"`
	}
	_ = json.Unmarshal([]byte(ensBeta), &betaObj)

	_ = runSvcCLI("agent-alpha", "room", "create", "svc-room", "--ref", "https://example.test/s/1", "--json")
	_ = runSvcCLI("agent-alpha", "room", "invite", "svc-room", betaObj.Mailbox, "--json")
	_ = runSvcCLI("agent-beta", "room", "join", "svc-room", "--json")
	_ = runSvcCLI("agent-alpha", "send", "svc-room", "HANDOFF", "PROJ-88 TLS Service", "Verify TLS + Wiretap", "--json")

	gotInbox := runSvcCLI("agent-beta", "inbox", "--json")
	if !strings.Contains(gotInbox, "PROJ-88 TLS Service") {
		t.Fatalf("expected TLS service message in beta inbox, got: %s", gotInbox)
	}

	// Verify ExtensionHost wiretap captured the post over embedded NATS
	deadline := time.Now().Add(3 * time.Second)
	var wtData string
	for time.Now().Before(deadline) {
		if raw, err := os.ReadFile(wiretapLog); err == nil && strings.Contains(string(raw), "PROJ-88 TLS Service") {
			wtData = string(raw)
			break
		}
		time.Sleep(50 * time.Millisecond)
	}
	if !strings.Contains(wtData, "PROJ-88 TLS Service") {
		t.Fatalf("expected wiretap extension to capture embedded TLS message; got %q", wtData)
	}

	// Verify CLI `service status` and `service logs`
	stOut := runSvcCLI("agent-alpha", "service", "status", "--root", root, "--json")
	if !strings.Contains(stOut, `"running": true`) {
		t.Fatalf("unexpected service status output: %s", stOut)
	}
	logsOut := runSvcCLI("agent-alpha", "service", "logs", "--root", root, "--lines", "10", "--json")
	if !strings.Contains(logsOut, "messaging authority ready") {
		t.Fatalf("unexpected service logs output: %s", logsOut)
	}

	// Shutdown gracefully -> service.json marks running=false cleanly
	cancel()
	if err := <-errCh; err != nil {
		t.Fatalf("graceful shutdown error: %v", err)
	}
	after := bus.ReadServiceDescriptor(root)
	if after["running"] != false || after["draining"] != false {
		t.Fatalf("expected service.json running=false after clean stop, got: %+v", after)
	}
}

func TestServiceExternalNATSMode(t *testing.T) {
	srvOpts := &natsserver.Options{
		Host:      "127.0.0.1",
		Port:      -1,
		JetStream: true,
		StoreDir:  t.TempDir(),
	}
	srv, err := natsserver.NewServer(srvOpts)
	if err != nil {
		t.Fatal(err)
	}
	go srv.Start()
	if !srv.ReadyForConnections(10 * time.Second) {
		t.Fatal("external test nats not ready")
	}
	defer srv.Shutdown()

	tmp := t.TempDir()
	home := filepath.Join(tmp, "home")
	root := filepath.Join(tmp, "root")
	_ = os.MkdirAll(filepath.Join(home, ".config", "agent-bus"), 0o700)
	env := map[string]string{
		"HOME":            home,
		"XDG_CONFIG_HOME": filepath.Join(home, ".config"),
		"XDG_STATE_HOME":  filepath.Join(home, ".local", "state"),
		"AGENT_BUS_ROOT":  root,
	}

	readyCh := make(chan map[string]any, 1)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	errCh := make(chan error, 1)
	go func() {
		errCh <- Run(ctx, Options{
			CWD:          tmp,
			Env:          env,
			Root:         root,
			ExternalNATS: srv.ClientURL(),
			Namespace:    "extsvc",
			OnReady:      func(desc map[string]any) { readyCh <- desc },
		}, nil)
	}()

	select {
	case d := <-readyCh:
		if d["mode"] != "external" || d["nats_url"] != srv.ClientURL() {
			t.Fatalf("unexpected external service descriptor: %+v", d)
		}
	case e := <-errCh:
		t.Fatalf("external service exited early: %v", e)
	case <-time.After(10 * time.Second):
		t.Fatal("timed out waiting for external service ready")
	}

	cancel()
	if err := <-errCh; err != nil {
		t.Fatalf("external service stop error: %v", err)
	}
}
