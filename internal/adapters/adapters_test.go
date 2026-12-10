package adapters

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"sync"
	"testing"

	"github.com/ryanhelms/agent-bus/internal/envelope"
	buserr "github.com/ryanhelms/agent-bus/internal/errors"
)

func runAdapterRoomContract(t *testing.T, label string, makePair func() (Adapter, Adapter, Adapter)) {
	t.Helper()
	ctx := context.Background()
	a, b, c := makePair()
	defer func() { _ = a.Close(); _ = b.Close(); _ = c.Close() }()

	e1, _ := envelope.CreateEnvelope(envelope.CreateInput{From: "agent-a", To: "agent-b", Marker: "PROGRESS", Subject: "PROJ-1", Body: "hi"})
	rec, err := a.Send(ctx, e1, SendOptions{Recipients: []string{"agent-b"}})
	if err != nil || rec.Duplicate {
		t.Fatalf("%s Send failed: %+v err=%v", label, rec, err)
	}
	// Duplicate idempotent delivery
	recDup, err := a.Send(ctx, e1, SendOptions{Recipients: []string{"agent-b"}})
	if err != nil || !recDup.Duplicate {
		t.Fatalf("%s expected duplicate=true: %+v err=%v", label, recDup, err)
	}

	hist, err := b.History(ctx, HistoryFilter{Address: "agent-b"})
	if err != nil || len(hist) != 1 || hist[0].Envelope.ID != e1.ID {
		t.Fatalf("%s History mismatch: %+v err=%v", label, hist, err)
	}

	// Path traversal / identity binding checks
	if errEnv, _ := envelope.CreateEnvelope(envelope.CreateInput{From: "agent-c", To: "agent-b", Marker: "PROGRESS", Subject: "PROJ-1"}); true {
		if _, err := a.Send(ctx, errEnv, SendOptions{}); !buserr.HasCode(err, "identity") {
			t.Fatalf("%s expected identity error for spoofed sender, got %v", label, err)
		}
	}

	ra, okA := a.(RoomCapable)
	rb, okB := b.(RoomCapable)
	rc, okC := c.(RoomCapable)
	if !okA || !okB || !okC {
		t.Fatalf("%s expected RoomCapable", label)
	}

	// Concurrent createRoom race -> exactly 1 creator
	var wg sync.WaitGroup
	createdFlags := make([]bool, 2)
	wg.Add(2)
	go func() {
		defer wg.Done()
		r, err := ra.CreateRoom(ctx, CreateRoomInput{Name: "work-room", Private: true, Refs: []string{"https://example.test/1"}})
		if err != nil {
			t.Errorf("%s create A: %v", label, err)
			return
		}
		createdFlags[0] = r.Created
	}()
	go func() {
		defer wg.Done()
		r, err := rb.CreateRoom(ctx, CreateRoomInput{Name: "work-room", Private: true, Refs: []string{"https://example.test/1"}})
		if err != nil {
			t.Errorf("%s create B: %v", label, err)
			return
		}
		createdFlags[1] = r.Created
	}()
	wg.Wait()
	if createdFlags[0] == createdFlags[1] {
		t.Fatalf("%s expected exactly 1 created=true in race, got %v", label, createdFlags)
	}

	// Non-member C cannot join private room directly
	if _, err := rc.Join(ctx, "work-room"); !buserr.HasCode(err, "not_invited") {
		t.Fatalf("%s expected not_invited for C, got %v", label, err)
	}

	// Owner invites C -> C joins -> visible & can post
	ownerAd, guestAd := a, c
	if createdFlags[1] {
		ownerAd = b
	}
	if _, err := ownerAd.(RoomCapable).Invite(ctx, "work-room", []string{"agent-c"}); err != nil {
		t.Fatalf("%s Invite failed: %v", label, err)
	}
	if _, err := rc.Join(ctx, "work-room"); err != nil {
		t.Fatalf("%s Join after invite failed: %v", label, err)
	}
	roomName := "work-room"
	rmMsg, _ := envelope.CreateEnvelope(envelope.CreateInput{From: "agent-c", To: roomName, Room: &roomName, Marker: "PROGRESS", Subject: "PROJ-1", Body: "joined"})
	if _, err := guestAd.Send(ctx, rmMsg, SendOptions{Recipients: []string{ownerAd.Agent()}}); err != nil {
		t.Fatalf("%s room post failed: %v", label, err)
	}

	// Non-owner cannot archive
	otherAd := b
	if ownerAd == b {
		otherAd = a
	}
	if _, err := otherAd.(RoomCapable).ArchiveRoom(ctx, "work-room"); !buserr.HasCode(err, "forbidden") {
		t.Fatalf("%s expected forbidden for non-owner archive, got %v", label, err)
	}
	archived, err := ownerAd.(RoomCapable).ArchiveRoom(ctx, "work-room")
	if err != nil || archived.State != "archived" {
		t.Fatalf("%s ArchiveRoom failed: %+v err=%v", label, archived, err)
	}
}

func TestFakeAndLocalAdaptersContract(t *testing.T) {
	t.Run("fake", func(t *testing.T) {
		hub := NewFakeHub()
		runAdapterRoomContract(t, "fake", func() (Adapter, Adapter, Adapter) {
			return NewFakeAdapter(FakeOptions{Agent: "agent-a", Hub: hub}),
				NewFakeAdapter(FakeOptions{Agent: "agent-b", Hub: hub}),
				NewFakeAdapter(FakeOptions{Agent: "agent-c", Hub: hub})
		})
	})

	t.Run("local", func(t *testing.T) {
		root := t.TempDir()
		runAdapterRoomContract(t, "local", func() (Adapter, Adapter, Adapter) {
			a, err := NewLocalAdapter(LocalOptions{Agent: "agent-a", Root: root})
			if err != nil {
				t.Fatal(err)
			}
			b, err := NewLocalAdapter(LocalOptions{Agent: "agent-b", Root: root})
			if err != nil {
				t.Fatal(err)
			}
			c, err := NewLocalAdapter(LocalOptions{Agent: "agent-c", Root: root})
			if err != nil {
				t.Fatal(err)
			}
			return a, b, c
		})
	})
}

func TestSlackAdapterHTTPAndEnroll(t *testing.T) {
	var posted []map[string]any
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/conversations.list":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"ok":       true,
				"channels": []any{map[string]any{"id": "C12345", "name": "agent-bus"}},
			})
		case "/chat.postMessage":
			var body map[string]any
			_ = json.NewDecoder(r.Body).Decode(&body)
			posted = append(posted, body)
			_ = json.NewEncoder(w).Encode(map[string]any{"ok": true, "ts": "1700000001.000100"})
		case "/conversations.history":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"ok": true,
				"messages": []any{
					map[string]any{"ts": "1700000002.000100", "user": "U0USER1", "text": "STATUS check queue"},
				},
			})
		case "/auth.test":
			_ = json.NewEncoder(w).Encode(map[string]any{"ok": true})
		default:
			_ = json.NewEncoder(w).Encode(map[string]any{"ok": false, "error": "unknown_method"})
		}
	}))
	defer srv.Close()

	ad := NewSlackAdapter(SlackOptions{
		Agent:   "agent-a",
		Channel: "agent-bus",
		APIBase: srv.URL,
		Env:     map[string]string{SlackEnvBot: "fake-" + "bot-val"},
		Users:   map[string]string{"operator": "U0USER1"},
	})
	if _, err := ad.Issue("agent-b", "", func(string) string { return "" }); !buserr.HasCode(err, "credential_missing") {
		t.Fatalf("expected credential_missing, got %v", err)
	}
	env, _ := envelope.CreateEnvelope(envelope.CreateInput{From: "agent-a", To: "agent-b", Marker: "PROGRESS", Subject: "PROJ-1", Body: "ok"})
	rec, err := ad.Send(context.Background(), env, SendOptions{})
	if err != nil || rec.Ref != "slack:C12345/1700000001.000100" || len(posted) != 1 {
		t.Fatalf("Slack Send mismatch: rec=%+v err=%v", rec, err)
	}
	hist, err := ad.History(context.Background(), HistoryFilter{})
	if err != nil || len(hist) != 1 || hist[0].Envelope.From != "operator" || hist[0].Envelope.Marker != "STATUS" {
		t.Fatalf("Slack person history mismatch: %+v err=%v", hist, err)
	}
}
