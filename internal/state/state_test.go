package state

import (
	"context"
	"os"
	"path/filepath"
	"sync"
	"testing"
	"time"

	"github.com/ryanhelms/agent-bus/internal/envelope"
	buserr "github.com/ryanhelms/agent-bus/internal/errors"
)

func TestFileStateAndOutbox(t *testing.T) {
	ctx := context.Background()
	st := NewFileState(t.TempDir())

	if err := st.SetFloor(ctx, "alice", "local", "0000000000000005"); err != nil {
		t.Fatal(err)
	}
	f, err := st.Floor(ctx, "alice", "local")
	if err != nil || f != "0000000000000005" {
		t.Fatalf("floor mismatch: %q err=%v", f, err)
	}
	_ = st.AdvanceFloor(ctx, "alice", "local", "", "0000000000000002")
	if f2, _ := st.Floor(ctx, "alice", "local"); f2 != "0000000000000005" {
		t.Fatalf("floor should not regress: %q", f2)
	}

	ok1, err := st.MarkHandled(ctx, "alice", "msg-1", "ack")
	ok2, _ := st.MarkHandled(ctx, "alice", "msg-1", "reply")
	if !ok1 || ok2 || err != nil {
		t.Fatalf("MarkHandled idempotency failed: %v %v %v", ok1, ok2, err)
	}

	ob := st.Outbox("alice")
	calls := 0
	res, err := ob.Submit(ctx, "sub-1", map[string]any{"body": "hi"}, map[string]any{"id": "m1"}, []string{"local"}, func(r string, _ map[string]any) (map[string]any, error) {
		calls++
		return map[string]any{"ok": true}, nil
	})
	if err != nil || calls != 1 || res["key"] != "sub-1" {
		t.Fatalf("Submit failed: calls=%d err=%v", calls, err)
	}
	if _, err := ob.Submit(ctx, "sub-1", map[string]any{"body": "changed"}, nil, []string{"local"}, nil); !buserr.HasCode(err, "submission_conflict") {
		t.Fatalf("expected submission_conflict, got %v", err)
	}
	// Identical retry skips confirmed route
	_, err = ob.Submit(ctx, "sub-1", map[string]any{"body": "hi"}, map[string]any{"id": "m1"}, []string{"local"}, func(r string, _ map[string]any) (map[string]any, error) {
		t.Fatal("confirmed route should not retry")
		return nil, nil
	})
	if err != nil {
		t.Fatal(err)
	}
}

func TestMailLogAtomicityAndNoiseTolerance(t *testing.T) {
	dir := t.TempDir()
	ok1, err := AppendMail(dir, map[string]any{"id": "m1", "n": 1}, "m1")
	ok2, _ := AppendMail(dir, map[string]any{"id": "m1", "n": 1}, "m1")
	if !ok1 || ok2 || err != nil {
		t.Fatalf("AppendMail dedupe failed: %v %v %v", ok1, ok2, err)
	}
	_, _ = AppendMail(dir, map[string]any{"id": "m2", "n": 2}, "m2")
	_ = os.WriteFile(filepath.Join(dir, "000000000009.json.tmp"), []byte("{"), 0o600)
	_ = os.WriteFile(filepath.Join(dir, "000000000003.json"), []byte("{bad"), 0o600)

	entries, err := ReadMailSince(dir, 0)
	if err != nil || len(entries) != 2 {
		t.Fatalf("expected 2 valid mail entries, got %d err=%v", len(entries), err)
	}
	b := MailLogBounds(dir)
	if b.First != 1 || b.Last != 2 {
		t.Fatalf("unexpected bounds: %+v", b)
	}
}

func TestRecordSinkAndKVLeaseFencing(t *testing.T) {
	ctx := context.Background()
	now := time.Date(2026, 12, 8, 10, 0, 0, 0, time.UTC)
	clock := func() time.Time { return now }

	sink := NewRecordSink(t.TempDir(), "", clock)
	e1, _ := envelope.CreateEnvelope(envelope.CreateInput{From: "a", To: "b", Marker: "EVIDENCE", Subject: "PROJ-1", Body: "first"})
	e2, _ := envelope.CreateEnvelope(envelope.CreateInput{From: "a", To: "b", Marker: "EVIDENCE", Subject: "PROJ-2", Body: "second"})
	grantEnv, _ := envelope.CreateEnvelope(envelope.CreateInput{From: "a", To: "b", Marker: "ENROLL-GRANT", Subject: "secret"})

	if res, err := sink.Write(ctx, grantEnv); err != nil || res["skipped"] != true {
		t.Fatalf("ENROLL-GRANT must never be recorded: %v %v", res, err)
	}
	_, _ = sink.Write(ctx, e1)
	now = now.Add(time.Second)
	_, _ = sink.Write(ctx, e2)

	n1, err := sink.Next(ctx)
	if err != nil || n1 == nil || n1.ID != e1.ID || *n1.Issue != "PROJ-1" {
		t.Fatalf("unexpected Next item: %+v err=%v", n1, err)
	}
	// Fail twice, then hit max attempts
	_, _ = sink.Fail(ctx, e1.ID, "retry-1", n1.Lease)
	for i := 0; i < RecordMaxAttempts-1; i++ {
		c, _ := sink.Claim(ctx, 1)
		if len(c) == 1 && c[0]["id"] == e1.ID {
			_, _ = sink.Fail(ctx, e1.ID, "err")
		}
	}
	failed, _ := sink.List(ctx, "failed")
	if len(failed) != 1 || failed[0]["id"] != e1.ID {
		t.Fatalf("expected e1 in failed after 5 attempts, got %v", failed)
	}

	// KVRecordSink stale_lease + concurrent contention
	rows := NewMemoryKVRows()
	kvClock := time.Date(2026, 12, 8, 10, 0, 0, 0, time.UTC)
	kvSink := NewKVRecordSink(rows, "", func() time.Time { return kvClock })
	_, _ = kvSink.Write(ctx, e1)

	var wg sync.WaitGroup
	won := make([]int, 2)
	wg.Add(2)
	for i := 0; i < 2; i++ {
		i := i
		go func() {
			defer wg.Done()
			c, _ := kvSink.Claim(ctx)
			won[i] = len(c)
		}()
	}
	wg.Wait()
	if won[0]+won[1] != 1 {
		t.Fatalf("expected exactly 1 KV claim winner, got %v", won)
	}

	firstClaim, _ := kvSink.Get(ctx, e1.ID)
	origLease := firstClaim["lease"].(string)
	kvClock = kvClock.Add(16 * time.Minute)
	nReclaimed, err := kvSink.Next(ctx)
	if err != nil || nReclaimed == nil || nReclaimed.Lease == origLease {
		t.Fatalf("expected reclaimed new lease after 16m, got %+v err=%v", nReclaimed, err)
	}
	if _, err := kvSink.Done(ctx, e1.ID, map[string]any{"lease": origLease}); !buserr.HasCode(err, "stale_lease") {
		t.Fatalf("expected stale_lease with old token, got %v", err)
	}
	if _, err := kvSink.Done(ctx, e1.ID, map[string]any{"lease": nReclaimed.Lease}); err != nil {
		t.Fatalf("Done with new lease failed: %v", err)
	}
}

func TestKVStateIdentityAndOutbox(t *testing.T) {
	ctx := context.Background()
	rows := NewMemoryKVRows()
	kvA := NewKVState(rows, "alice", nil)
	if _, err := kvA.MarkHandled(ctx, "bob", "m1", "ack"); !buserr.HasCode(err, "mailbox_identity") {
		t.Fatalf("expected mailbox_identity guard, got %v", err)
	}
	ok, err := kvA.MarkHandled(ctx, "alice", "m1", "ack")
	if err != nil || !ok {
		t.Fatalf("MarkHandled failed: %v %v", ok, err)
	}
	ob := kvA.Outbox("alice")
	if _, err := ob.Submit(ctx, "k1", map[string]any{"a": 1}, nil, []string{"nats"}, nil); err != nil {
		t.Fatal(err)
	}
	if _, err := ob.Submit(ctx, "k1", map[string]any{"a": 2}, nil, []string{"nats"}, nil); !buserr.HasCode(err, "submission_conflict") {
		t.Fatalf("expected submission_conflict on KVOutbox, got %v", err)
	}
}

type slowValueRows struct {
	KVRows
	delay time.Duration
}

func (s *slowValueRows) Value(ctx context.Context, key string) (any, error) {
	select {
	case <-time.After(s.delay):
	case <-ctx.Done():
		return nil, ctx.Err()
	}
	return s.KVRows.Value(ctx, key)
}

func TestFetchKVValuesBoundedConcurrency(t *testing.T) {
	ctx := context.Background()
	mem := NewMemoryKVRows()
	keys := make([]string, 32)
	for i := range keys {
		k := "items." + string(rune('a'+(i%26))) + "-" + time.Duration(i).String()
		keys[i] = k
		if err := mem.Set(ctx, k, map[string]any{"i": i}); err != nil {
			t.Fatal(err)
		}
	}
	// 32 keys * 15ms would take >=480ms sequentially; with concurrency=16 it finishes in ~30-60ms.
	slow := &slowValueRows{KVRows: mem, delay: 15 * time.Millisecond}
	start := time.Now()
	got := FetchKVValues(ctx, slow, keys)
	elapsed := time.Since(start)
	if len(got) != len(keys) {
		t.Fatalf("FetchKVValues returned %d entries, want %d", len(got), len(keys))
	}
	if elapsed >= 300*time.Millisecond {
		t.Fatalf("FetchKVValues took %v for 32 keys (expected bounded concurrent speedup)", elapsed)
	}
}
