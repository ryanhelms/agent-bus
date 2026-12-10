package authority

import (
	"context"
	"testing"
	"time"

	natsserver "github.com/nats-io/nats-server/v2/server"

	"github.com/ryanhelms/agent-bus/internal/adapters"
	"github.com/ryanhelms/agent-bus/internal/envelope"
	buserr "github.com/ryanhelms/agent-bus/internal/errors"
	"github.com/ryanhelms/agent-bus/internal/identity"
	"github.com/ryanhelms/agent-bus/internal/natsutil"
	"github.com/ryanhelms/agent-bus/internal/protocol"
)

func startTestJetStreamServer(t *testing.T) (string, func()) {
	t.Helper()
	opts := &natsserver.Options{
		Host:      "127.0.0.1",
		Port:      -1,
		JetStream: true,
		StoreDir:  t.TempDir(),
	}
	ns, err := natsserver.NewServer(opts)
	if err != nil {
		t.Fatalf("NewServer: %v", err)
	}
	go ns.Start()
	if !ns.ReadyForConnections(5 * time.Second) {
		t.Fatal("nats-server not ready")
	}
	return ns.ClientURL(), ns.Shutdown
}

func TestAuthorityEndToEndCurveRoomsAndJournalReplay(t *testing.T) {
	url, stopBroker := startTestJetStreamServer(t)
	defer stopBroker()

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	dir := identity.NewFileDirectory(t.TempDir())
	protoRoot := t.TempDir()
	_, _ = protocol.InitKeys(protoRoot, nil)
	protoReg, err := protocol.OpenRegistry(protocol.RegistryOptions{Root: protoRoot, Publishers: []string{"admin"}})
	if err != nil {
		t.Fatal(err)
	}
	defer protoReg.Close()
	protoRT := protocol.OpenRuntime(protoReg)

	authJS, err := natsutil.OpenJetStream(ctx, natsutil.ClientConfig{
		Servers:   []string{url},
		Namespace: "testbus",
		Provision: true,
	}, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer authJS.Close()

	// Set up authenticated session identities for alpha & beta BEFORE starting authority
	alphaID, err := identity.EnsureIdentity(ctx, identity.EnsureOptions{
		Root: t.TempDir(), CWD: t.TempDir(), Host: "claude", Principal: "alpha", Session: "s-alpha", Directory: dir,
	})
	if err != nil {
		t.Fatal(err)
	}
	betaID, err := identity.EnsureIdentity(ctx, identity.EnsureOptions{
		Root: t.TempDir(), CWD: t.TempDir(), Host: "codex", Principal: "beta", Session: "s-beta", Directory: dir,
	})
	if err != nil {
		t.Fatal(err)
	}
	regMap := map[string]any{
		"agents": map[string]any{
			"alpha": map[string]any{"may_send": "*", "identity_devices": []string{alphaID.Device}},
			"beta":  map[string]any{"may_send": "*", "identity_devices": []string{betaID.Device}},
		},
	}

	readyCh := make(chan struct{})
	auth, err := New(authJS, Options{
		Client:          natsutil.ClientConfig{Servers: []string{url}, Namespace: "testbus"},
		Provision:       true,
		Admins:          []string{"admin"},
		Directory:       dir,
		Registry:        regMap,
		ProtocolRuntime: protoRT,
		OnReady:         func() { close(readyCh) },
	})
	if err != nil {
		t.Fatal(err)
	}

	serveCtx, cancelServe := context.WithCancel(ctx)
	serveErr := make(chan error, 1)
	go func() {
		serveErr <- auth.Serve(serveCtx)
	}()
	select {
	case <-readyCh:
	case err := <-serveErr:
		t.Fatalf("authority Serve failed early: %v", err)
	case <-time.After(5 * time.Second):
		t.Fatal("authority did not become ready")
	}

	alphaAd, _ := adapters.NewNatsAdapter(adapters.NatsOptions{
		Agent: alphaID.Address, Principal: "alpha", Config: natsutil.ClientConfig{Servers: []string{url}, Namespace: "testbus"}, Identity: alphaID,
	})
	betaAd, _ := adapters.NewNatsAdapter(adapters.NatsOptions{
		Agent: betaID.Address, Principal: "beta", Config: natsutil.ClientConfig{Servers: []string{url}, Namespace: "testbus"}, Identity: betaID,
	})
	defer func() { _ = alphaAd.Close(); _ = betaAd.Close() }()

	// Create room, invite beta, join, post sealed message, check live history
	if _, err := alphaAd.CreateRoom(ctx, adapters.CreateRoomInput{
		Name: "work-proj-1", Purpose: "Catalyst", Private: true, Refs: []string{"https://example.test/1"},
	}); err != nil {
		t.Fatalf("CreateRoom: %v", err)
	}
	if _, err := alphaAd.Invite(ctx, "work-proj-1", []string{betaID.Address}); err != nil {
		t.Fatalf("Invite: %v", err)
	}
	if _, err := betaAd.Join(ctx, "work-proj-1"); err != nil {
		t.Fatalf("Join: %v", err)
	}

	rm := "work-proj-1"
	rawEnv, _ := envelope.CreateEnvelope(envelope.CreateInput{
		From: alphaID.Address, To: rm, Room: &rm, Marker: "HANDOFF", Subject: "PROJ-1", Body: "hello over encrypted NATS RPC",
	})
	signedEnv, err := alphaID.SignEnvelope(rawEnv)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := alphaAd.Send(ctx, signedEnv, adapters.SendOptions{Recipients: []string{betaID.Address}}); err != nil {
		t.Fatalf("NATS Send: %v", err)
	}

	hist, err := betaAd.History(ctx, adapters.HistoryFilter{Address: betaID.Address})
	if err != nil || len(hist) != 1 || hist[0].Envelope.ID != signedEnv.ID {
		t.Fatalf("unexpected NATS History: %+v err=%v", hist, err)
	}

	// Secret blocked over NATS
	gh := "ghp" + "_" + "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8"
	badEnv, _ := envelope.CreateEnvelope(envelope.CreateInput{From: alphaID.Address, To: betaID.Address, Marker: "PROGRESS", Subject: "PROJ-1", Body: "leak " + gh})
	if _, err := alphaAd.Send(ctx, badEnv, adapters.SendOptions{Recipients: []string{betaID.Address}}); !buserr.HasCode(err, "secret_detected") {
		t.Fatalf("expected secret_detected on NATS authority, got %v", err)
	}

	// Protocol barrier RPC succeeds
	barrierRes, err := alphaAd.ProtocolBarrier(ctx, nil, nil, nil)
	if err != nil || barrierRes["ok"] != true {
		t.Fatalf("ProtocolBarrier failed: %+v err=%v", barrierRes, err)
	}

	// Shutdown first authority & start cold authority -> state must replay from ABUS_testbus
	cancelServe()
	if err := <-serveErr; err != nil {
		t.Fatalf("Serve exit: %v", err)
	}

	authJS2, _ := natsutil.OpenJetStream(ctx, natsutil.ClientConfig{Servers: []string{url}, Namespace: "testbus"}, nil)
	defer authJS2.Close()
	ready2 := make(chan struct{})
	serveCtx2, cancel2 := context.WithCancel(ctx)
	defer cancel2()
	auth2, _ := New(authJS2, Options{
		Client:    natsutil.ClientConfig{Servers: []string{url}, Namespace: "testbus"},
		Provision: false,
		Directory: dir,
		OnReady:   func() { close(ready2) },
	})
	go func() { _ = auth2.Serve(serveCtx2) }()
	<-ready2

	hist2, err := betaAd.History(ctx, adapters.HistoryFilter{Address: betaID.Address})
	if err != nil || len(hist2) != 1 || hist2[0].Envelope.ID != signedEnv.ID {
		t.Fatalf("replayed History mismatch after restart: %+v err=%v", hist2, err)
	}
	rooms, err := betaAd.ListRooms(ctx, "open")
	if err != nil || len(rooms) != 1 || rooms[0].Name != "work-proj-1" {
		t.Fatalf("replayed ListRooms mismatch after restart: %+v err=%v", rooms, err)
	}
}
