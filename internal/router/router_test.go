package router

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"slices"
	"testing"
	"time"

	"github.com/ryanhelms/agent-bus/internal/adapters"
	"github.com/ryanhelms/agent-bus/internal/canonical"
	buserr "github.com/ryanhelms/agent-bus/internal/errors"
	"github.com/ryanhelms/agent-bus/internal/state"
)

func TestGoldenInboxPolicyAndWaitMetadata(t *testing.T) {
	raw, err := os.ReadFile(filepath.Join("..", "..", "testdata", "golden-v1.4.0", "inbox-rooms-meta.json"))
	if err != nil {
		t.Fatal(err)
	}
	var doc struct {
		Inbox struct {
			Items                   []InboxItem `json:"items"`
			PriorityClassifications []struct {
				ID   string `json:"id"`
				Tier string `json:"tier"`
				Rank int    `json:"rank"`
			} `json:"priority_classifications"`
			PriorityOrder     []string         `json:"priority_order"`
			ChronologicalOrder []string        `json:"chronological_order"`
			InfoOnlyIDs       []string         `json:"info_only_ids"`
			NeedsAnswerIDs    []string         `json:"needs_answer_ids"`
			MarkerFilteredIDs []string         `json:"marker_filtered_ids"`
			WaitMetadata      []map[string]any `json:"wait_metadata"`
		} `json:"inbox"`
	}
	if err := json.Unmarshal(raw, &doc); err != nil {
		t.Fatal(err)
	}

	strat := PriorityInboxStrategy{}
	for i, it := range doc.Inbox.Items {
		c := strat.Classify(it)
		want := doc.Inbox.PriorityClassifications[i]
		if c.Tier != want.Tier || c.Rank != want.Rank {
			t.Fatalf("Classify(%s) = %+v, want %+v", it.Envelope.ID, c, want)
		}
	}

	ordered := strat.Order(doc.Inbox.Items)
	gotOrder := make([]string, len(ordered))
	for i, it := range ordered {
		gotOrder[i] = it.Envelope.ID
	}
	if !slices.Equal(gotOrder, doc.Inbox.PriorityOrder) {
		t.Fatalf("PriorityOrder mismatch:\ngot:  %v\nwant: %v", gotOrder, doc.Inbox.PriorityOrder)
	}

	chrono := ChronologicalInboxStrategy{}.Order(doc.Inbox.Items)
	gotChrono := make([]string, len(chrono))
	for i, it := range chrono {
		gotChrono[i] = it.Envelope.ID
	}
	if !slices.Equal(gotChrono, doc.Inbox.ChronologicalOrder) {
		t.Fatalf("ChronologicalOrder mismatch: %v vs %v", gotChrono, doc.Inbox.ChronologicalOrder)
	}

	var gotInfoOnly, gotNeedsAns, gotMarkerFilt []string
	for _, it := range doc.Inbox.Items {
		if strat.Matches(it, InboxFilter{InfoOnly: true}) {
			gotInfoOnly = append(gotInfoOnly, it.Envelope.ID)
		}
		if strat.Matches(it, InboxFilter{Needs: []string{"answer"}}) {
			gotNeedsAns = append(gotNeedsAns, it.Envelope.ID)
		}
		if strat.Matches(it, InboxFilter{Markers: []string{"PROGRESS", "INVITE"}}) {
			gotMarkerFilt = append(gotMarkerFilt, it.Envelope.ID)
		}
	}
	if !slices.Equal(gotInfoOnly, doc.Inbox.InfoOnlyIDs) {
		t.Fatalf("InfoOnly mismatch: got %v, want %v", gotInfoOnly, doc.Inbox.InfoOnlyIDs)
	}
	if !slices.Equal(gotNeedsAns, doc.Inbox.NeedsAnswerIDs) {
		t.Fatalf("NeedsAnswer mismatch: got %v, want %v", gotNeedsAns, doc.Inbox.NeedsAnswerIDs)
	}
	if !slices.Equal(gotMarkerFilt, doc.Inbox.MarkerFilteredIDs) {
		t.Fatalf("MarkerFiltered mismatch: got %v, want %v", gotMarkerFilt, doc.Inbox.MarkerFilteredIDs)
	}

	wm := WaitMetadata(ordered)
	if len(wm) != len(doc.Inbox.WaitMetadata) {
		t.Fatalf("WaitMetadata len mismatch: %d vs %d", len(wm), len(doc.Inbox.WaitMetadata))
	}
	for i := range wm {
		gb, _ := canonical.Bytes(wm[i], true)
		wb, _ := canonical.Bytes(doc.Inbox.WaitMetadata[i], true)
		if string(gb) != string(wb) {
			t.Fatalf("WaitMetadata[%d] mismatch:\ngot:  %s\nwant: %s", i, gb, wb)
		}
	}
}

func TestQuietHoursDSTAndMidnight(t *testing.T) {
	h := &HoursSpec{TZ: "America/New_York", Days: []int{1, 2, 3, 4, 5}, Start: "09:00", End: "17:00"}
	if !WithinHours(h, time.Date(2026, 12, 7, 17, 0, 0, 0, time.UTC)) {
		t.Fatal("Monday noon EST must be within hours")
	}
	if WithinHours(h, time.Date(2026, 12, 8, 3, 0, 0, 0, time.UTC)) {
		t.Fatal("Monday 22:00 EST must be outside hours")
	}
	if WithinHours(h, time.Date(2026, 12, 12, 17, 0, 0, 0, time.UTC)) {
		t.Fatal("Saturday must be outside hours")
	}
	friEve := time.Date(2026, 12, 11, 23, 0, 0, 0, time.UTC)
	if got := NextOpen(h, friEve).Format("2006-01-02T15:04:05.000Z"); got != "2026-12-14T14:00:00.000Z" {
		t.Fatalf("NextOpen Friday evening = %s, want 2026-12-14T14:00:00.000Z", got)
	}

	night := &HoursSpec{TZ: "UTC", Start: "22:00", End: "06:00"}
	if !WithinHours(night, time.Date(2026, 12, 7, 23, 30, 0, 0, time.UTC)) || WithinHours(night, time.Date(2026, 12, 7, 12, 0, 0, 0, time.UTC)) {
		t.Fatal("midnight wrap check failed")
	}
	if got := LocalDay(h, time.Date(2026, 12, 8, 3, 0, 0, 0, time.UTC)); got != "2026-12-07" {
		t.Fatalf("LocalDay NY 22:00 EST = %s, want 2026-12-07", got)
	}
}

func TestRouterSendReceiveRoomsAndTimeouts(t *testing.T) {
	ctx := context.Background()
	hub := adapters.NewFakeHub()
	now := time.Date(2026, 12, 8, 10, 0, 0, 0, time.UTC)
	clock := func() time.Time { return now }

	makeR := func(agent string) *Router {
		dir := t.TempDir()
		ad := adapters.NewFakeAdapter(adapters.FakeOptions{Agent: agent, Hub: hub})
		return New(Options{
			RawConfig: map[string]any{
				"rooms": map[string]any{"create_by": "*", "name_prefix": "work", "max_open": 5, "private_by_default": true},
			},
			Adapters: map[string]adapters.Adapter{"fake": ad},
			Routes:   []string{"fake"},
			Self:     agent,
			State:    state.NewFileState(filepath.Join(dir, "state"), clock),
			Sink:     state.NewRecordSink(filepath.Join(dir, "records"), "", clock),
			Now:      clock,
		})
	}

	a := makeR("agent-a")
	b := makeR("agent-b")

	if _, err := a.Rooms.Create(ctx, adapters.CreateRoomInput{Name: "other-x"}, nil); !buserr.HasCode(err, "bad_room_name") {
		t.Fatalf("expected bad_room_name without prefix, got %v", err)
	}
	cr, err := a.Rooms.Create(ctx, adapters.CreateRoomInput{
		Name: "work-proj-1", Purpose: "Feature", Refs: []string{"https://example.test/r/1"},
	}, nil)
	if err != nil || !cr.Created || !cr.Room.Private {
		t.Fatalf("Create room failed: %+v err=%v", cr, err)
	}
	if _, err := a.Rooms.Invite(ctx, "work-proj-1", []string{"agent-b"}); err != nil {
		t.Fatal(err)
	}
	if _, err := b.Rooms.Join(ctx, "work-proj-1"); err != nil {
		t.Fatal(err)
	}

	ttl := float64(600)
	room := "work-proj-1"
	_, err = a.Send(ctx, SendRequest{
		To:      "agent-b",
		Room:    &room,
		Thread:  "PROJ-1",
		Marker:  "QUESTION",
		Subject: "PROJ-1 Need answer",
		Body:    "Should we enable cache?",
		Needs:   "answer",
		TTL:     &ttl,
	})
	if err != nil {
		t.Fatalf("Send failed: %v", err)
	}

	recB, err := b.Receive(ctx, ReceiveFilter{})
	if err != nil || len(recB.Messages) != 2 { // INVITE + QUESTION
		t.Fatalf("expected INVITE + QUESTION for B, got %+v err=%v", recB, err)
	}
	if recB.Messages[0].Envelope.Marker != "INVITE" || recB.Messages[1].Envelope.Marker != "QUESTION" {
		t.Fatalf("unexpected priority ordering: %v / %v", recB.Messages[0].Envelope.Marker, recB.Messages[1].Envelope.Marker)
	}

	// Timeouts before expiry -> 0; after 601s -> 1 posted TIMEOUT
	tBefore, _ := a.Timeouts(ctx, false)
	if len(tBefore.Timeouts) != 0 {
		t.Fatalf("expected 0 timeouts before TTL, got %d", len(tBefore.Timeouts))
	}
	now = now.Add(601 * time.Second)
	tAfter, _ := a.Timeouts(ctx, true)
	if len(tAfter.Timeouts) != 1 || !tAfter.Timeouts[0].SentNow {
		t.Fatalf("expected 1 sent TIMEOUT, got %+v", tAfter)
	}
	// Mark handled filters prior messages on next unread receive
	if err := b.MarkHandled(ctx, recB.Messages); err != nil {
		t.Fatal(err)
	}
	recB2, _ := b.Receive(ctx, ReceiveFilter{})
	if len(recB2.Messages) != 1 || recB2.Messages[0].Envelope.Marker != "TIMEOUT" {
		t.Fatalf("expected only TIMEOUT remaining unread, got %+v", recB2.Messages)
	}
}
