package protocol

import (
	"context"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	natsserver "github.com/nats-io/nats-server/v2/server"

	buserr "github.com/ryanhelms/agent-bus/internal/errors"
	"github.com/ryanhelms/agent-bus/internal/natsutil"
)

func startProtocolTestNats(t *testing.T) (string, func()) {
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

func TestNatsProtocolStoreConformanceAndRegistry(t *testing.T) {
	url, stopBroker := startProtocolTestNats(t)
	defer stopBroker()

	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()

	bucket := "TEST_PROTOCOL_" + strings.ReplaceAll(strings.TrimPrefix(url, "nats://127.0.0.1:"), ":", "_")
	cfg := natsutil.ClientConfig{
		Servers:   []string{url},
		Bucket:    bucket,
		Provision: true,
	}
	sA := NewNatsProtocolStore(NatsProtocolStoreOptions{ClientConfig: cfg})
	defer func() { _ = sA.Close() }()
	sB := NewNatsProtocolStore(NatsProtocolStoreOptions{ClientConfig: cfg})
	defer func() { _ = sB.Close() }()

	if sA.Type() != "nats" {
		t.Fatalf("expected type nats, got %s", sA.Type())
	}

	// Invalid key & oversized value
	if _, err := sA.Read(ctx, "versions.1"); !buserr.HasCode(err, "protocol_invalid") {
		t.Fatalf("expected protocol_invalid, got %v", err)
	}
	big := map[string]any{"pad": strings.Repeat("x", ProtocolRecordLimit)}
	if _, err := sA.Create(ctx, "versions."+SeqStr(9), big); !buserr.HasCode(err, "protocol_too_large") {
		t.Fatalf("expected protocol_too_large, got %v", err)
	}

	// Concurrent Create CAS: exactly 1 writer wins
	const n = 6
	var wg sync.WaitGroup
	wins := make([]bool, n)
	wg.Add(n)
	for i := 0; i < n; i++ {
		i := i
		go func() {
			defer wg.Done()
			st := sA
			if i%2 == 1 {
				st = sB
			}
			ok, err := st.Create(ctx, "versions."+SeqStr(2), map[string]any{"writer": i})
			if err != nil {
				t.Errorf("concurrent create error: %v", err)
			}
			wins[i] = ok
		}()
	}
	wg.Wait()
	winCount := 0
	for _, w := range wins {
		if w {
			winCount++
		}
	}
	if winCount != 1 {
		t.Fatalf("expected 1 winning Create across concurrent NatsProtocolStore handles, got %d (%v)", winCount, wins)
	}

	// Subscribe wakeup + Receipt & ReceiptKeys
	var woke atomic.Int32
	unsub, err := sB.Subscribe(ctx, func() { woke.Add(1) })
	if err != nil {
		t.Fatalf("Subscribe: %v", err)
	}
	defer unsub()

	ok, err := sA.Create(ctx, "versions."+SeqStr(3), map[string]any{"seq": 3})
	if err != nil || !ok {
		t.Fatalf("Create versions.3: ok=%v err=%v", ok, err)
	}
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) && woke.Load() == 0 {
		time.Sleep(10 * time.Millisecond)
	}
	if woke.Load() == 0 {
		t.Fatal("Subscribe did not wake on NatsProtocolStore Create")
	}

	rKey := "receipts." + strings.Repeat("a", 64) + "." + SeqStr(1)
	res1, err := sA.Receipt(ctx, rKey, map[string]any{"status": "delivered"}, func(oldVal, _ map[string]any) bool {
		return oldVal["status"] == "delivered"
	})
	if err != nil || res1["status"] != "delivered" {
		t.Fatalf("first Receipt: %v %+v", err, res1)
	}
	res2, err := sB.Receipt(ctx, rKey, map[string]any{"status": "loaded"}, func(oldVal, _ map[string]any) bool {
		return oldVal["status"] == "delivered"
	})
	if err != nil || res2["status"] != "delivered" {
		t.Fatalf("second Receipt should preserve delivered: %v %+v", err, res2)
	}
	keys, err := sA.ReceiptKeys(ctx)
	if err != nil || len(keys) != 1 || keys[0] != rKey {
		t.Fatalf("ReceiptKeys mismatch: %v %v", err, keys)
	}

	// OpenRegistry wired via ProtoConfig registry.type="nats"
	protoRoot := t.TempDir()
	_, err = InitKeys(protoRoot, nil)
	if err != nil {
		t.Fatalf("InitKeys: %v", err)
	}
	regBucket := bucket + "_REG"
	reg, err := OpenRegistry(RegistryOptions{
		Root:       protoRoot,
		Publishers: []string{"admin"},
		ProtoConfig: map[string]any{
			"registry": map[string]any{
				"type":      "nats",
				"servers":   []string{url},
				"bucket":    regBucket,
				"provision": true,
			},
		},
	})
	if err != nil {
		t.Fatalf("OpenRegistry nats: %v", err)
	}
	defer func() { _ = reg.Store().Close() }()

	gen, err := reg.Current(ctx)
	if err != nil || gen.Sequence != 0 {
		t.Fatalf("Current genesis: %v %+v", err, gen)
	}
	b1 := BuiltinProtocol()
	b1.Title = "NATS Store Title"
	v1, err := reg.Publish(ctx, b1, PublishOptions{Actor: "admin", ExpectedRevision: gen.Revision})
	if err != nil || v1.Sequence != 1 {
		t.Fatalf("Publish v1 over NatsProtocolStore: %v %+v", err, v1)
	}
}
