package extensions

import (
	"bufio"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	natsserver "github.com/nats-io/nats-server/v2/server"

	"github.com/ryanhelms/agent-bus/internal/adapters"
	"github.com/ryanhelms/agent-bus/internal/authority"
	"github.com/ryanhelms/agent-bus/internal/envelope"
	buserr "github.com/ryanhelms/agent-bus/internal/errors"
	"github.com/ryanhelms/agent-bus/internal/events"
	"github.com/ryanhelms/agent-bus/internal/identity"
	"github.com/ryanhelms/agent-bus/internal/natsutil"
	"github.com/ryanhelms/agent-bus/internal/protocol"
)

func startExtTestNats(t *testing.T) (string, func()) {
	t.Helper()
	ns, err := natsserver.NewServer(&natsserver.Options{
		Host:      "127.0.0.1",
		Port:      -1,
		JetStream: true,
		StoreDir:  t.TempDir(),
	})
	if err != nil {
		t.Fatalf("NewServer: %v", err)
	}
	go ns.Start()
	if !ns.ReadyForConnections(5 * time.Second) {
		t.Fatal("nats-server not ready")
	}
	return ns.ClientURL(), ns.Shutdown
}

func makeTestEnv(t *testing.T, id, from, to, subject, body string, via ...string) *envelope.Envelope {
	t.Helper()
	env, err := envelope.CreateEnvelope(envelope.CreateInput{
		ID:      id,
		From:    from,
		To:      to,
		Marker:  "STATUS",
		Subject: subject,
		Body:    body,
		Via:     via,
		TS:      "2026-06-01T12:00:00.000Z",
	})
	if err != nil {
		t.Fatalf("CreateEnvelope: %v", err)
	}
	return env
}

func TestExtensionStoresConformanceAndKV(t *testing.T) {
	url, stopBroker := startExtTestNats(t)
	defer stopBroker()
	ctx := context.Background()

	kvStore, err := NewKVExtensionStore(ctx, KVStoreOptions{
		ClientConfig: natsutil.ClientConfig{Servers: []string{url}, Bucket: "TEST_EXT_KV", Provision: true},
	})
	if err != nil {
		t.Fatalf("NewKVExtensionStore: %v", err)
	}
	defer func() { _ = kvStore.Close() }()

	stores := []struct {
		name string
		s    Store
	}{
		{"memory", NewMemoryExtensionStore()},
		{"file", NewFileExtensionStore(t.TempDir(), false)},
		{"kv", kvStore},
	}

	for _, tc := range stores {
		t.Run(tc.name, func(t *testing.T) {
			s := tc.s
			seq5 := uint64(5)
			cp, err := s.SetCheckpoint(ctx, "tap-a", &seq5, map[string]string{"room": "c1"})
			if err != nil || cp.Seq != 5 || cp.Cursors["room"] != "c1" {
				t.Fatalf("SetCheckpoint: %+v err=%v", cp, err)
			}
			gotCP, err := s.GetCheckpoint(ctx, "tap-a")
			if err != nil || gotCP.Seq != 5 {
				t.Fatalf("GetCheckpoint: %+v err=%v", gotCP, err)
			}
			if err := s.SetPaused(ctx, "tap-a", true); err != nil {
				t.Fatal(err)
			}
			if p, _ := s.IsPaused(ctx, "tap-a"); !p {
				t.Fatal("expected paused")
			}
			if err := s.SetPaused(ctx, "tap-a", false); err != nil {
				t.Fatal(err)
			}
			if p, _ := s.IsPaused(ctx, "tap-a"); p {
				t.Fatal("expected unpaused")
			}
			if err := s.MarkInboundSeen(ctx, "tap-a", "msg-1"); err != nil {
				t.Fatal(err)
			}
			if seen, _ := s.HasInboundSeen(ctx, "tap-a", "msg-1"); !seen {
				t.Fatal("expected HasInboundSeen=true")
			}
			rec, _ := NormalizeDeadLetter("tap-a", &BackboneEvent{Seq: &seq5, Kind: "post"}, buserr.New("webhook_delivery_failed", "bad"), 2, "", "")
			if _, err := s.AddDeadLetter(ctx, "tap-a", rec); err != nil {
				t.Fatal(err)
			}
			dlq, err := s.ListDeadLetters(ctx, "tap-a", 10)
			if err != nil || len(dlq) != 1 || dlq[0].ID != rec.ID {
				t.Fatalf("ListDeadLetters: %+v err=%v", dlq, err)
			}
			if ok, err := s.RemoveDeadLetter(ctx, "tap-a", rec.ID); err != nil || !ok {
				t.Fatalf("RemoveDeadLetter: ok=%v err=%v", ok, err)
			}
			if _, err := s.ClearDeadLetters(ctx, "tap-a"); err != nil {
				t.Fatal(err)
			}
		})
	}
}

func TestWebhookSSRFSigningAndBatch(t *testing.T) {
	// SSRF checks
	if _, err := ValidateEndpointURL("http://example.com/hook", false, false); !buserr.HasCode(err, "invalid_url") {
		t.Fatalf("expected invalid_url for plain http without allow_http, got %v", err)
	}
	if _, err := ValidateEndpointURL("https://10.0.0.5/hook", false, false); !buserr.HasCode(err, "ssrf_blocked") {
		t.Fatalf("expected ssrf_blocked for private IP, got %v", err)
	}
	if _, err := ValidateEndpointURL("https"+"://u:p@example.com/hook", false, false); !buserr.HasCode(err, "invalid_url") {
		t.Fatalf("expected invalid_url for embedded creds, got %v", err)
	}

	var mu sync.Mutex
	var gotSigs []string
	var gotHeaders []string
	var gotBodies []map[string]any
	key := "webhook-hmac-signing-key-test"

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/health" {
			w.WriteHeader(http.StatusOK)
			return
		}
		body, _ := io.ReadAll(r.Body)
		sig := r.Header.Get("X-Agent-Bus-Signature-256")
		ts := r.Header.Get("X-Agent-Bus-Timestamp")
		evHdr := r.Header.Get("X-Agent-Bus-Event")
		maxSkew := 300
		if !VerifyWebhookSignature(body, ts, sig, key, &maxSkew, time.Now()) {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		var parsed map[string]any
		_ = json.Unmarshal(body, &parsed)
		mu.Lock()
		gotSigs = append(gotSigs, sig)
		gotHeaders = append(gotHeaders, evHdr)
		gotBodies = append(gotBodies, parsed)
		mu.Unlock()
		w.WriteHeader(http.StatusOK)
	}))
	defer srv.Close()

	ext, err := NewWebhookExtension(WebhookOptions{
		Name:         "hook-a",
		Mode:         ModeReplicate,
		URL:          srv.URL + "/events",
		HealthURL:    srv.URL + "/health",
		SecretEnv:    "WH_KEY",
		Env:          map[string]string{"WH_KEY": key},
		AllowHTTP:    true,
		AllowPrivate: true,
		BatchSize:    2,
		HTTPClient:   srv.Client(),
	})
	if err != nil {
		t.Fatalf("NewWebhookExtension: %v", err)
	}
	ctx := context.Background()
	h, err := ext.Health(ctx)
	if err != nil || h["ok"] != true {
		t.Fatalf("Health: %+v err=%v", h, err)
	}
	s1, s2 := uint64(1), uint64(2)
	res, err := ext.OnBatch(ctx, []BackboneEvent{
		{Seq: &s1, Kind: "post", Envelope: makeTestEnv(t, "e1", "a", "b", "s1", "hello")},
		{Seq: &s2, Kind: "post", Envelope: makeTestEnv(t, "e2", "a", "b", "s2", "world")},
	}, ExtensionContext{})
	if err != nil || res["delivered"] != 2 {
		t.Fatalf("OnBatch: %+v err=%v", res, err)
	}
	mu.Lock()
	defer mu.Unlock()
	if len(gotSigs) != 1 || gotHeaders[0] != "batch" || int(gotBodies[0]["count"].(float64)) != 2 {
		t.Fatalf("unexpected webhook deliveries: hdrs=%v bodies=%v", gotHeaders, gotBodies)
	}
}

func TestSubprocessHelperProcess(t *testing.T) {
	if os.Getenv("GO_WANT_SUBPROCESS_HELPER") != "1" {
		return
	}
	// Check secret leakage: secret var must NEVER appear unless allowlisted
	leakedSecret := os.Getenv("NON_ALLOWLISTED_SECRET")

	sc := bufio.NewScanner(os.Stdin)
	for sc.Scan() {
		var req struct {
			ID     any            `json:"id"`
			Method string         `json:"method"`
			Params map[string]any `json:"params"`
		}
		if json.Unmarshal([]byte(sc.Text()), &req) != nil {
			continue
		}
		var result any
		switch req.Method {
		case "initialize":
			result = map[string]any{
				"protocol_version": SubprocessProtocolVersion,
				"batch":            true,
				"poll_inbound":     false,
				"capabilities": map[string]any{
					"replicate": true, "ingest": false, "rooms": true, "tap": false, "ui_enhance": false,
				},
			}
		case "event", "eventBatch":
			result = map[string]any{"ok": true, "leaked": leakedSecret != ""}
		case "health":
			result = map[string]any{"ok": true, "worker": "ok", "leaked": leakedSecret != ""}
		case "shutdown":
			out, _ := json.Marshal(map[string]any{"jsonrpc": "2.0", "id": req.ID, "result": map[string]any{"bye": true}})
			_, _ = os.Stdout.Write(append(out, '\n'))
			os.Exit(0)
		}
		out, _ := json.Marshal(map[string]any{"jsonrpc": "2.0", "id": req.ID, "result": result})
		_, _ = os.Stdout.Write(append(out, '\n'))
	}
	os.Exit(0)
}

func TestSubprocessPinEnvIsolationAndLifecycle(t *testing.T) {
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	binBytes, err := os.ReadFile(exe)
	if err != nil {
		t.Fatal(err)
	}
	sum := sha256.Sum256(binBytes)
	actualHex := hex.EncodeToString(sum[:])

	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()

	// Wrong SHA256 pin fails closed
	badSub, err := NewSubprocessExtension(SubprocessOptions{
		Name:    "sub-bad",
		Mode:    ModeReplicate,
		Command: exe,
		Args:    []string{"-test.run=^TestSubprocessHelperProcess$"},
		SHA256:  strings.Repeat("0", 64),
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := badSub.Start(ctx, ExtensionContext{}); !buserr.HasCode(err, "digest_mismatch") {
		t.Fatalf("expected digest_mismatch on wrong pin, got %v", err)
	}

	// Correct pin starts, strips un-allowlisted secret env vars, handles batch & health, shuts down cleanly
	sub, err := NewSubprocessExtension(SubprocessOptions{
		Name:    "sub-ok",
		Mode:    ModeReplicate,
		Command: exe,
		Args:    []string{"-test.run=^TestSubprocessHelperProcess$"},
		SHA256:  actualHex,
		EnvVars: []string{"GO_WANT_SUBPROCESS_HELPER"},
		Env: map[string]string{
			"PATH":                    os.Getenv("PATH"),
			"GO_WANT_SUBPROCESS_HELPER": "1",
			"NON_ALLOWLISTED_SECRET":  "must-not-be-inherited",
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := sub.Start(ctx, ExtensionContext{Backbone: "nats"}); err != nil {
		t.Fatalf("Subprocess.Start: %v", err)
	}
	defer func() { _ = sub.Stop(context.Background()) }()

	h, err := sub.Health(ctx)
	if err != nil || h["ok"] != true || h["leaked"] != false {
		t.Fatalf("unexpected health or env leak: %+v err=%v", h, err)
	}
	seq1 := uint64(1)
	res, err := sub.OnEvent(ctx, BackboneEvent{Seq: &seq1, Kind: "post", Envelope: makeTestEnv(t, "e1", "a", "b", "subj", "hi")}, ExtensionContext{})
	if err != nil || res["ok"] != true || res["leaked"] != false {
		t.Fatalf("unexpected OnEvent result: %+v err=%v", res, err)
	}
}

func TestExtensionHostNatsTailCircuitDLQAndBridge(t *testing.T) {
	url, stopBroker := startExtTestNats(t)
	defer stopBroker()
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()

	// Boot Authority + NatsAdapter + publish canonical message onto ABUS_<ns>
	ns := "exttestns"
	dir := identity.NewFileDirectory(t.TempDir())
	protoRoot := t.TempDir()
	_, _ = protocol.InitKeys(protoRoot, nil)
	reg, _ := protocol.OpenRegistry(protocol.RegistryOptions{Root: protoRoot, Publishers: []string{"owner"}})
	defer func() { _ = reg.Close() }()
	protoRT := protocol.OpenRuntime(reg)

	sessA, err := identity.EnsureIdentity(ctx, identity.EnsureOptions{
		Root:      t.TempDir(),
		CWD:       t.TempDir(),
		Host:      "claude",
		Principal: "agent-a",
		Session:   "s-a",
		Directory: dir,
	})
	if err != nil {
		t.Fatal(err)
	}
	sessB, err := identity.EnsureIdentity(ctx, identity.EnsureOptions{
		Root:      t.TempDir(),
		CWD:       t.TempDir(),
		Host:      "codex",
		Principal: "agent-b",
		Session:   "s-b",
		Directory: dir,
	})
	if err != nil {
		t.Fatal(err)
	}
	regMap := map[string]any{
		"agents": map[string]any{
			"agent-a": map[string]any{"may_send": "*", "identity_devices": []string{sessA.Device}},
			"agent-b": map[string]any{"may_send": "*", "identity_devices": []string{sessB.Device}},
		},
	}

	authJS, err := natsutil.OpenJetStream(ctx, natsutil.ClientConfig{Servers: []string{url}, Namespace: ns, Provision: true}, nil)
	if err != nil {
		t.Fatalf("OpenJetStream: %v", err)
	}
	defer authJS.Close()

	readyCh := make(chan struct{})
	auth, err := authority.New(authJS, authority.Options{
		Client:          natsutil.ClientConfig{Servers: []string{url}, Namespace: ns},
		Provision:       true,
		Directory:       dir,
		Registry:        regMap,
		ProtocolRuntime: protoRT,
		OnReady:         func() { close(readyCh) },
	})
	if err != nil {
		t.Fatalf("authority.New: %v", err)
	}
	serveCtx, cancelServe := context.WithCancel(ctx)
	defer cancelServe()
	go func() { _ = auth.Serve(serveCtx) }()
	select {
	case <-readyCh:
	case <-time.After(5 * time.Second):
		t.Fatal("authority not ready")
	}
	defer func() { _ = auth.Drain(2 * time.Second) }()

	adA, err := adapters.NewNatsAdapter(adapters.NatsOptions{
		Agent:     sessA.Principal,
		Principal: sessA.Principal,
		Identity:  sessA,
		Config:    natsutil.ClientConfig{Servers: []string{url}, Namespace: ns},
	})
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = adA.Close() }()

	signedEnv, err := sessA.SignEnvelope(makeTestEnv(t, "ev-1", sessA.Principal, sessB.Principal, "hello", "from nats"))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := adA.Send(ctx, signedEnv, adapters.SendOptions{Recipients: []string{sessB.Principal}}); err != nil {
		t.Fatalf("adA.Send: %v", err)
	}

	// Host with Wiretap + failing FakeExtension (trips circuit + DLQ) + Bridge FakeExtension + Runtime events
	tapPath := filepath.Join(t.TempDir(), "wiretap.ndjson")
	tapExt, err := NewWiretapExtension(WiretapOptions{Name: "tap", Mode: ModeTap, Path: tapPath})
	if err != nil {
		t.Fatal(err)
	}

	failMode := true
	flakyExt, err := NewFakeExtension(FakeOptions{
		Name: "flaky",
		Mode: ModeReplicate,
		FailOn: func(BackboneEvent) error {
			if failMode {
				return buserr.New("network", "downstream down")
			}
			return nil
		},
	})
	if err != nil {
		t.Fatal(err)
	}

	bridgeExt, err := NewFakeExtension(FakeOptions{Name: "bridge", Mode: ModeBridge})
	if err != nil {
		t.Fatal(err)
	}

	evBus := events.NewBus()
	host := NewExtensionHost(HostOptions{
		EventSource:          NewNatsEventSource(NatsEventSourceOptions{Name: "nats", Config: natsutil.ClientConfig{Servers: []string{url}, Namespace: ns}, Identity: sessA}),
		Store:                NewMemoryExtensionStore(),
		Protocol:             protoRT,
		Identity:             sessA,
		Events:               evBus,
		AttachRuntimeOnStart: true,
		PollInterval:         40 * time.Millisecond,
		MaxRetries:           1,
		RetryBaseDelay:       1 * time.Millisecond,
		CircuitThreshold:     2,
		CircuitCooldown:      10 * time.Millisecond,
	})
	if err := host.Register(tapExt); err != nil {
		t.Fatal(err)
	}
	if err := host.Register(flakyExt); err != nil {
		t.Fatal(err)
	}
	if err := host.Register(bridgeExt); err != nil {
		t.Fatal(err)
	}
	if err := host.Start(ctx); err != nil {
		t.Fatalf("host.Start: %v", err)
	}
	defer func() { _ = host.Close(context.Background()) }()

	// Wait for SyncOnce retries to exhaust & DLQ flakyExt
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		_ = host.SyncOnce(ctx)
		dlq, _ := host.store.ListDeadLetters(ctx, "flaky", 10)
		recs, _ := tapExt.ReadSink()
		if len(dlq) == 1 && len(recs) >= 1 {
			break
		}
		time.Sleep(15 * time.Millisecond)
	}

	recs, err := tapExt.ReadSink()
	if err != nil || len(recs) == 0 {
		t.Fatalf("expected wiretap record, got recs=%d err=%v", len(recs), err)
	}
	dlq, _ := host.store.ListDeadLetters(ctx, "flaky", 10)
	if len(dlq) != 1 {
		t.Fatalf("expected 1 dead letter for flaky, got %d", len(dlq))
	}

	// Recover endpoint and replay DLQ
	failMode = false
	rep, err := host.ReplayDeadLetters(ctx, "flaky", "", 0)
	if err != nil || rep["replayed"] != 1 {
		t.Fatalf("ReplayDeadLetters: %+v err=%v", rep, err)
	}
	if len(flakyExt.Events) != 1 {
		t.Fatalf("expected flakyExt to receive replayed event, got %d", len(flakyExt.Events))
	}

	// Bridge inbound message goes to NATS stream -> bridge ignores own `via` -> tap receives it!
	inEnv := makeTestEnv(t, "inbound-bridge-1", sessA.Principal, sessB.Principal, "from bridge", "inbound body")
	bridgeExt.PushInbound(InboundItem{Envelope: inEnv, SenderKind: "person"})
	_ = host.SyncOnce(ctx)
	time.Sleep(50 * time.Millisecond)
	_ = host.SyncOnce(ctx)

	recsAfter, _ := tapExt.ReadSink()
	if len(recsAfter) < 2 {
		t.Fatalf("expected bridged event replicated to tap sink, got %d records", len(recsAfter))
	}

	// Emit runtime event -> delivered to tap extension
	_, _ = evBus.Emit(events.CreateInput{Type: "custom.note", Source: "test", Data: map[string]any{"k": "v"}})
	time.Sleep(25 * time.Millisecond)
	st, err := host.Status(ctx)
	if err != nil || st["running"] != true {
		t.Fatalf("unexpected status: %+v err=%v", st, err)
	}
}
