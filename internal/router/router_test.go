package router

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/ryanhelms/agent-bus/internal/adapters"
	"github.com/ryanhelms/agent-bus/internal/canonical"
	"github.com/ryanhelms/agent-bus/internal/envelope"
	buserr "github.com/ryanhelms/agent-bus/internal/errors"
	"github.com/ryanhelms/agent-bus/internal/identity"
	"github.com/ryanhelms/agent-bus/internal/protocol"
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

func TestRouterSendWithProtocolFieldsAndReloadBarrier(t *testing.T) {
	ctx := context.Background()
	hub := adapters.NewFakeHub()
	now := time.Date(2026, 12, 8, 12, 0, 0, 0, time.UTC)
	clock := func() time.Time { return now }

	protoRoot := t.TempDir()
	if _, err := protocol.InitKeys(protoRoot, nil); err != nil {
		t.Fatal(err)
	}
	regAdmin, err := protocol.OpenRegistry(protocol.RegistryOptions{
		Root:       protoRoot,
		Publishers: []string{"admin"},
	})
	if err != nil {
		t.Fatal(err)
	}
	gen, err := regAdmin.Current(ctx)
	if err != nil {
		t.Fatal(err)
	}

	b1 := protocol.BuiltinProtocol()
	b1.Fields = map[string]protocol.FieldSpec{
		"scope": {Type: "string"},
	}
	b1.Rules = map[string]protocol.RuleSpec{
		"HANDOFF": {Required: []string{"body", "fields.scope"}},
	}
	v1, err := regAdmin.Publish(ctx, b1, protocol.PublishOptions{
		Actor:            "admin",
		ExpectedRevision: gen.Revision,
	})
	if err != nil {
		t.Fatalf("Publish v1: %v", err)
	}

	makeWithProto := func(agent string) (*Router, *protocol.Runtime) {
		dir := t.TempDir()
		rt := protocol.OpenRuntime(regAdmin, agent+"-sess")
		ad := adapters.NewFakeAdapter(adapters.FakeOptions{Agent: agent, Hub: hub})
		return New(Options{
			Adapters: map[string]adapters.Adapter{"fake": ad},
			Routes:   []string{"fake"},
			Self:     agent,
			State:    state.NewFileState(filepath.Join(dir, "state"), clock),
			Sink:     state.NewRecordSink(filepath.Join(dir, "records"), "", clock),
			Protocol: rt,
			Now:      clock,
		}), rt
	}

	alpha, rtAlpha := makeWithProto("agent-alpha")
	beta, rtBeta := makeWithProto("agent-beta")
	if _, err := rtAlpha.Reload(ctx); err != nil {
		t.Fatal(err)
	}
	if _, err := rtBeta.Reload(ctx); err != nil {
		t.Fatal(err)
	}

	res, err := alpha.Send(ctx, SendRequest{
		To:             "agent-beta",
		Thread:         "PROJ-1",
		Marker:         "HANDOFF",
		Subject:        "PROJ-1 Spec ready",
		Body:           "Implement feature",
		ProtocolFields: map[string]any{"scope": "catalyst-app"},
	})
	if err != nil {
		t.Fatalf("Send with ProtocolFields failed: %v", err)
	}
	if res.Envelope.Protocol == nil || res.Envelope.Protocol.Revision != v1.Revision {
		t.Fatalf("unexpected stamped protocol: %+v, want rev %s", res.Envelope.Protocol, v1.Revision)
	}
	if got := res.Envelope.ProtocolFields["scope"]; got != "catalyst-app" {
		t.Fatalf("protocol_fields.scope = %v, want catalyst-app", got)
	}

	rec, err := beta.Receive(ctx, ReceiveFilter{})
	if err != nil || len(rec.Messages) != 1 {
		t.Fatalf("beta Receive failed: %+v err=%v", rec, err)
	}
	if rec.Messages[0].Envelope.ProtocolFields["scope"] != "catalyst-app" {
		t.Fatalf("received protocol_fields mismatch: %+v", rec.Messages[0].Envelope.ProtocolFields)
	}

	// Publish v2 -> stale sender must hit protocol_context_required before sending ProtocolFields.
	b2 := protocol.BuiltinProtocol()
	b2.Title = "Protocol v2"
	b2.Fields = map[string]protocol.FieldSpec{
		"scope": {Type: "string"},
	}
	v2, err := regAdmin.Publish(ctx, b2, protocol.PublishOptions{
		Actor:            "admin",
		ExpectedRevision: v1.Revision,
	})
	if err != nil {
		t.Fatalf("Publish v2: %v", err)
	}
	if _, err := alpha.Send(ctx, SendRequest{
		To:             "agent-beta",
		Thread:         "PROJ-1",
		Marker:         "HANDOFF",
		Subject:        "PROJ-1 Stale send",
		ProtocolFields: map[string]any{"scope": "catalyst-app"},
	}); !buserr.HasCode(err, "protocol_context_required") {
		t.Fatalf("expected protocol_context_required on stale session, got %v", err)
	}

	if _, err := rtAlpha.Reload(ctx); err != nil {
		t.Fatal(err)
	}
	res2, err := alpha.Send(ctx, SendRequest{
		To:             "agent-beta",
		Thread:         "PROJ-1",
		Marker:         "HANDOFF",
		Subject:        "PROJ-1 Reloaded send",
		ProtocolFields: map[string]any{"scope": "catalyst-app"},
	})
	if err != nil {
		t.Fatalf("Send after reload failed: %v", err)
	}
	if res2.Envelope.Protocol == nil || res2.Envelope.Protocol.Revision != v2.Revision {
		t.Fatalf("expected v2 revision %s, got %+v", v2.Revision, res2.Envelope.Protocol)
	}
}

func TestRoomInviteForwardsRefsAndArchiveDeliversRoomArchived(t *testing.T) {
	ctx := context.Background()
	hub := adapters.NewFakeHub()
	now := time.Date(2026, 12, 10, 19, 0, 0, 0, time.UTC)
	clock := func() time.Time { return now }

	makeR := func(agent string) *Router {
		dir := t.TempDir()
		ad := adapters.NewFakeAdapter(adapters.FakeOptions{Agent: agent, Hub: hub})
		return New(Options{
			RawConfig: map[string]any{
				"rooms": map[string]any{"create_by": "*", "max_open": 10, "private_by_default": true},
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
	c := makeR("agent-c")

	refs := []string{"doc:agent-bus/smoke-test", "https://example.test/spec/1"}
	sub := "PROJ-42"
	cr, err := a.Rooms.Create(ctx, adapters.CreateRoomInput{
		Name:    "private-smoke",
		Purpose: "Room refs and archive test",
		Subject: &sub,
		Refs:    refs,
	}, nil)
	if err != nil || !cr.Created {
		t.Fatalf("Create room failed: %+v err=%v", cr, err)
	}

	// Bug 4: INVITE envelope must forward room refs (prefixed by room:<name>, capped at MaxRefsCount).
	invRes, err := a.Rooms.Invite(ctx, "private-smoke", []string{"agent-b"})
	if err != nil || len(invRes) != 1 || invRes[0]["invite_sent"] != true {
		t.Fatalf("Invite failed: %+v err=%v", invRes, err)
	}
	recB, err := b.Receive(ctx, ReceiveFilter{})
	if err != nil || len(recB.Messages) != 1 {
		t.Fatalf("expected 1 INVITE for B, got %+v err=%v", recB, err)
	}
	invEnv := recB.Messages[0].Envelope
	if invEnv.Marker != "INVITE" {
		t.Fatalf("expected INVITE marker, got %s", invEnv.Marker)
	}
	wantRefs := []string{"room:private-smoke", "doc:agent-bus/smoke-test", "https://example.test/spec/1"}
	if !slices.Equal(invEnv.Refs, wantRefs) {
		t.Fatalf("INVITE refs = %v, want %v", invEnv.Refs, wantRefs)
	}
	if invEnv.Thread != "PROJ-42" {
		t.Fatalf("INVITE thread = %q, want PROJ-42", invEnv.Thread)
	}
	if err := b.MarkHandled(ctx, recB.Messages); err != nil {
		t.Fatal(err)
	}

	// Update room refs and invite C -> C gets updated refs.
	if _, err := a.Rooms.Update(ctx, adapters.UpdateRoomInput{
		Name: "private-smoke",
		Refs: []string{"doc:agent-bus/updated-ref"},
	}); err != nil {
		t.Fatalf("Update room failed: %v", err)
	}
	if _, err := a.Rooms.Invite(ctx, "private-smoke", []string{"agent-c"}); err != nil {
		t.Fatalf("Invite C failed: %v", err)
	}
	recC, err := c.Receive(ctx, ReceiveFilter{})
	if err != nil || len(recC.Messages) != 1 {
		t.Fatalf("expected 1 INVITE for C, got %+v err=%v", recC, err)
	}
	wantUpdatedRefs := []string{"room:private-smoke", "doc:agent-bus/updated-ref"}
	if !slices.Equal(recC.Messages[0].Envelope.Refs, wantUpdatedRefs) {
		t.Fatalf("updated INVITE refs = %v, want %v", recC.Messages[0].Envelope.Refs, wantUpdatedRefs)
	}

	// B joins, C does NOT join. Then A archives the room.
	if _, err := b.Rooms.Join(ctx, "private-smoke"); err != nil {
		t.Fatalf("B Join failed: %v", err)
	}

	// Bug 2: Archiving must emit and deliver ROOM-ARCHIVED wakeup to room members.
	woke := make(chan *envelope.Envelope, 4)
	unsub, err := b.Adapters["fake"].Subscribe(ctx, adapters.HistoryFilter{Address: "agent-b", Box: "inbox"}, func(m adapters.InboundMessage) {
		if m.Envelope != nil {
			woke <- m.Envelope
		}
	})
	if err != nil {
		t.Fatalf("B Subscribe failed: %v", err)
	}
	defer unsub()

	if _, err := a.Rooms.Archive(ctx, "private-smoke"); err != nil {
		t.Fatalf("Archive failed: %v", err)
	}
	select {
	case env := <-woke:
		if env.Marker != "ROOM-ARCHIVED" || env.Room == nil || *env.Room != "private-smoke" {
			t.Fatalf("unexpected wakeup envelope: %+v", env)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for ROOM-ARCHIVED wakeup on member subscription")
	}

	recB2, err := b.Receive(ctx, ReceiveFilter{})
	if err != nil || len(recB2.Messages) != 1 || recB2.Messages[0].Envelope.Marker != "ROOM-ARCHIVED" {
		t.Fatalf("expected 1 ROOM-ARCHIVED in B inbox, got %+v err=%v", recB2, err)
	}
	if err := b.MarkHandled(ctx, recB2.Messages); err != nil {
		t.Fatal(err)
	}

	// Archiving an already-archived room must be idempotent and NOT deliver a second ROOM-ARCHIVED.
	if _, err := a.Rooms.Archive(ctx, "private-smoke"); err != nil {
		t.Fatalf("second Archive failed: %v", err)
	}
	recB3, err := b.Receive(ctx, ReceiveFilter{})
	if err != nil || len(recB3.Messages) != 0 {
		t.Fatalf("expected 0 duplicate ROOM-ARCHIVED messages on second Archive, got %+v err=%v", recB3, err)
	}

	// Max 32 refs on room still produces a valid capped INVITE envelope.
	maxRefs := make([]string, envelope.MaxRefsCount)
	for i := range maxRefs {
		maxRefs[i] = "doc:agent-bus/ref-" + string(rune('a'+(i%26))) + "-" + time.Duration(i).String()
	}
	if _, err := a.Rooms.Create(ctx, adapters.CreateRoomInput{Name: "private-max-refs", Refs: maxRefs}, nil); err != nil {
		t.Fatalf("Create max-refs room failed: %v", err)
	}
	invMax, err := a.Rooms.Invite(ctx, "private-max-refs", []string{"agent-b"})
	if err != nil || len(invMax) != 1 || invMax[0]["invite_sent"] != true {
		t.Fatalf("Invite max-refs room failed: %+v err=%v", invMax, err)
	}
	recBMax, err := b.Receive(ctx, ReceiveFilter{})
	if err != nil || len(recBMax.Messages) != 1 || len(recBMax.Messages[0].Envelope.Refs) != envelope.MaxRefsCount {
		t.Fatalf("expected capped %d refs on INVITE, got %+v err=%v", envelope.MaxRefsCount, recBMax, err)
	}
}

func TestRoomAndEnvelopeRefsSecretBlocking(t *testing.T) {
	ctx := context.Background()
	hub := adapters.NewFakeHub()
	now := time.Date(2026, 12, 10, 21, 0, 0, 0, time.UTC)
	clock := func() time.Time { return now }
	dir := t.TempDir()
	ad := adapters.NewFakeAdapter(adapters.FakeOptions{Agent: "agent-a", Hub: hub})
	a := New(Options{
		RawConfig: map[string]any{
			"rooms": map[string]any{"create_by": "*", "max_open": 10, "private_by_default": true},
		},
		Adapters: map[string]adapters.Adapter{"fake": ad},
		Routes:   []string{"fake"},
		Self:     "agent-a",
		State:    state.NewFileState(filepath.Join(dir, "state"), clock),
		Sink:     state.NewRecordSink(filepath.Join(dir, "records"), "", clock),
		Now:      clock,
	})

	// Build secret-shaped values dynamically so repository hygiene checks stay clean.
	ghTok := "ghp_" + "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789"
	credURL := "https://alice:" + "supersecretpass@example.com/org/repo"

	// Room Create must block secrets in purpose, subject, and refs.
	if _, err := a.Rooms.Create(ctx, adapters.CreateRoomInput{
		Name:    "sec-purpose",
		Purpose: "leaked " + ghTok,
	}, nil); !buserr.HasCode(err, "secret_detected") {
		t.Fatalf("Create with secret in purpose: want secret_detected, got %v", err)
	}
	subjSec := ghTok
	if _, err := a.Rooms.Create(ctx, adapters.CreateRoomInput{
		Name:    "sec-subject",
		Subject: &subjSec,
	}, nil); !buserr.HasCode(err, "secret_detected") {
		t.Fatalf("Create with secret in subject: want secret_detected, got %v", err)
	}
	if _, err := a.Rooms.Create(ctx, adapters.CreateRoomInput{
		Name: "sec-refs",
		Refs: []string{credURL},
	}, nil); !buserr.HasCode(err, "secret_detected") {
		t.Fatalf("Create with secret in refs: want secret_detected, got %v", err)
	}

	// Clean room creation succeeds, then Update must block secrets in purpose, subject, and refs.
	if _, err := a.Rooms.Create(ctx, adapters.CreateRoomInput{
		Name:    "sec-clean",
		Purpose: "normal discussion",
	}, nil); err != nil {
		t.Fatalf("clean Create failed: %v", err)
	}
	badPurpose := "updated " + ghTok
	if _, err := a.Rooms.Update(ctx, adapters.UpdateRoomInput{
		Name:    "sec-clean",
		Purpose: &badPurpose,
	}); !buserr.HasCode(err, "secret_detected") {
		t.Fatalf("Update with secret in purpose: want secret_detected, got %v", err)
	}
	if _, err := a.Rooms.Update(ctx, adapters.UpdateRoomInput{
		Name: "sec-clean",
		Refs: []string{credURL},
	}); !buserr.HasCode(err, "secret_detected") {
		t.Fatalf("Update with secret in refs: want secret_detected, got %v", err)
	}

	// Outbound Send must block secrets smuggled in envelope refs[].
	if _, err := a.Send(ctx, SendRequest{
		To:      "agent-b",
		Marker:  "PROGRESS",
		Subject: "clean-subject",
		Body:    "clean body",
		Refs:    []string{credURL},
	}); !buserr.HasCode(err, "secret_detected") {
		t.Fatalf("Send with secret in refs: want secret_detected, got %v", err)
	}
}

func TestOperatorMessagesDerivedAsPersonAndViewersExcludedFromDelivery(t *testing.T) {
	ctx := context.Background()
	hub := adapters.NewFakeHub()
	now := time.Date(2026, 12, 10, 22, 0, 0, 0, time.UTC)
	clock := func() time.Time { return now }
	nowMS := func() int64 { return now.UnixMilli() }

	base := t.TempDir()
	work := filepath.Join(base, "repo")
	dir := identity.NewFileDirectory(filepath.Join(base, "dir"))
	opInfo := &identity.OperatorInfo{Handle: "ada", Name: "Ada Lovelace", Source: "explicit"}

	// Create 2 agent sessions (A & B) and 2 operator sessions (Viewer observing room + Active operator sending message).
	sessA, err := identity.EnsureIdentity(ctx, identity.EnsureOptions{
		Root: filepath.Join(base, "a"), CWD: work, Host: "claude", Session: "a1",
		Operator: opInfo, Directory: dir, Now: nowMS,
	})
	if err != nil {
		t.Fatal(err)
	}
	sessB, err := identity.EnsureIdentity(ctx, identity.EnsureOptions{
		Root: filepath.Join(base, "b"), CWD: work, Host: "codex", Session: "b1",
		Operator: opInfo, Directory: dir, Now: nowMS,
	})
	if err != nil {
		t.Fatal(err)
	}
	viewerSess, err := identity.EnsureIdentity(ctx, identity.EnsureOptions{
		Root: filepath.Join(base, "v"), CWD: work, Host: "ui", Session: "viewer-1",
		ActorKind: identity.ActorKindOperator, Operator: opInfo,
		Presence: identity.PresenceViewing, ViewingRoom: "ops-room",
		Directory: dir, Now: nowMS,
	})
	if err != nil {
		t.Fatal(err)
	}
	opSenderSess, err := identity.EnsureIdentity(ctx, identity.EnsureOptions{
		Root: filepath.Join(base, "op"), CWD: work, Host: "operator", Session: "op-1",
		ActorKind: identity.ActorKindOperator, Operator: opInfo,
		Presence: identity.PresenceActive, Directory: dir, Now: nowMS,
	})
	if err != nil {
		t.Fatal(err)
	}
	// Refresh A & B directory views so they have verified rows for opSender and viewer.
	if err := sessA.Refresh(ctx, false); err != nil {
		t.Fatal(err)
	}
	if err := sessB.Refresh(ctx, false); err != nil {
		t.Fatal(err)
	}

	makeR := func(sess *identity.Session) *Router {
		sub := t.TempDir()
		ad := adapters.NewFakeAdapter(adapters.FakeOptions{Agent: sess.Address, Hub: hub})
		return New(Options{
			RawConfig: map[string]any{
				"rooms": map[string]any{"create_by": "*", "max_open": 10, "private_by_default": true},
			},
			Adapters: map[string]adapters.Adapter{"fake": ad},
			Routes:   []string{"fake"},
			Self:     sess.Address,
			Identity: sess,
			State:    state.NewFileState(filepath.Join(sub, "state"), clock),
			Sink:     state.NewRecordSink(filepath.Join(sub, "records"), "", clock),
			Now:      clock,
		})
	}

	rA := makeR(sessA)
	rB := makeR(sessB)
	rOp := makeR(opSenderSess)

	if _, err := rA.Rooms.Create(ctx, adapters.CreateRoomInput{Name: "ops-room", Purpose: "Operator visibility test"}, nil); err != nil {
		t.Fatal(err)
	}
	if _, err := rA.Rooms.Invite(ctx, "ops-room", []string{sessB.Address, opSenderSess.Address}); err != nil {
		t.Fatal(err)
	}
	if _, err := rB.Rooms.Join(ctx, "ops-room"); err != nil {
		t.Fatal(err)
	}
	if _, err := rOp.Rooms.Join(ctx, "ops-room"); err != nil {
		t.Fatal(err)
	}

	// 1. ShowRoom and Viewers list the read-only viewer WITHOUT adding viewer to Members or message fanout!
	shown, err := rA.Rooms.ShowRoom(ctx, "ops-room")
	if err != nil {
		t.Fatal(err)
	}
	viewers, _ := shown["viewers"].([]RoomViewer)
	if len(viewers) != 1 || viewers[0].Address != viewerSess.Address || viewers[0].Handle != "ada" {
		t.Fatalf("expected 1 read-only viewer %q in ShowRoom, got %+v", viewerSess.Address, shown["viewers"])
	}
	sendRes, err := rA.Send(ctx, SendRequest{
		To:      "ops-room",
		Marker:  "PROGRESS",
		Subject: "status-check",
		Body:    "Agent A status update",
	})
	if err != nil {
		t.Fatal(err)
	}
	for _, rcpt := range sendRes.Receipts {
		if slices.Contains(rcpt.Delivered, viewerSess.Address) {
			t.Fatalf("read-only viewer %q must NEVER be a message delivery recipient, got receipt=%+v", viewerSess.Address, rcpt)
		}
	}
	rViewer := makeR(viewerSess)
	if recV, err := rViewer.Receive(ctx, ReceiveFilter{}); err != nil || len(recV.Messages) != 0 {
		t.Fatalf("read-only viewer must receive 0 room deliveries, got %+v err=%v", recV, err)
	}

	// 2. Active operator sends message into room -> agent B receives it with Kind == "person" (NOT "agent")!
	// Drain B's earlier invite/progress first.
	prevB, err := rB.Receive(ctx, ReceiveFilter{})
	if err != nil {
		t.Fatal(err)
	}
	if err := rB.MarkHandled(ctx, prevB.Messages); err != nil {
		t.Fatal(err)
	}
	if _, err := rOp.Send(ctx, SendRequest{
		To:      "ops-room",
		Marker:  "PROGRESS",
		Subject: "human-guidance",
		Body:    "Human operator guidance from Ada",
	}); err != nil {
		t.Fatal(err)
	}
	recB, err := rB.Receive(ctx, ReceiveFilter{})
	if err != nil || len(recB.Messages) != 1 {
		t.Fatalf("expected 1 operator message for B, got %+v err=%v", recB, err)
	}
	if recB.Messages[0].Kind != "person" {
		t.Fatalf("expected verified operator message to have Kind=person, got %q", recB.Messages[0].Kind)
	}
	// Info-only filter must NEVER swallow person messages!
	recBInfo, err := rB.Receive(ctx, ReceiveFilter{InfoOnly: true, DryRun: true})
	if err != nil || len(recBInfo.Messages) != 0 {
		t.Fatalf("info-only filter must exclude kind=person operator messages, got %+v err=%v", recBInfo, err)
	}
}

func TestOutOfOrderMarkHandledAndFilteredReceivePreserveEarlierUnhandledMessages(t *testing.T) {
	ctx := context.Background()
	hub := adapters.NewFakeHub()
	now := time.Date(2026, 12, 10, 23, 20, 0, 0, time.UTC)
	clock := func() time.Time { return now }
	dir := t.TempDir()

	adA := adapters.NewFakeAdapter(adapters.FakeOptions{Agent: "agent-a", Hub: hub})
	adB := adapters.NewFakeAdapter(adapters.FakeOptions{Agent: "agent-b", Hub: hub})
	stB := state.NewFileState(filepath.Join(dir, "state-b"), clock)
	a := New(Options{
		Adapters: map[string]adapters.Adapter{"fake": adA},
		Routes:   []string{"fake"},
		Self:     "agent-a",
		State:    state.NewFileState(filepath.Join(dir, "state-a"), clock),
		Sink:     state.NewRecordSink(filepath.Join(dir, "rec-a"), "", clock),
		Now:      clock,
	})
	b := New(Options{
		Adapters: map[string]adapters.Adapter{"fake": adB},
		Routes:   []string{"fake"},
		Self:     "agent-b",
		State:    stB,
		Sink:     state.NewRecordSink(filepath.Join(dir, "rec-b"), "", clock),
		Now:      clock,
	})

	// Send 1: low-priority PROGRESS (cursor 1), Send 2: high-priority QUESTION (cursor 2), Send 3: PROGRESS (cursor 3).
	res1, err := a.Send(ctx, SendRequest{To: "agent-b", Marker: "PROGRESS", Thread: "thr-1", Subject: "info-first", Body: "first message"})
	if err != nil {
		t.Fatal(err)
	}
	res2, err := a.Send(ctx, SendRequest{To: "agent-b", Marker: "QUESTION", Needs: "answer", Thread: "thr-2", Subject: "question-second", Body: "second message"})
	if err != nil {
		t.Fatal(err)
	}
	res3, err := a.Send(ctx, SendRequest{To: "agent-b", Marker: "PROGRESS", Thread: "thr-3", Subject: "info-third", Body: "third message"})
	if err != nil {
		t.Fatal(err)
	}

	// Receive returns QUESTION first (priority order), PROGRESS messages after.
	rec1, err := b.Receive(ctx, ReceiveFilter{DryRun: true})
	if err != nil || len(rec1.Messages) != 3 {
		t.Fatalf("expected 3 unread messages, got %+v err=%v", rec1, err)
	}
	if rec1.Messages[0].Envelope.ID != res2.Envelope.ID {
		t.Fatalf("expected QUESTION (%s) ranked first, got %s", res2.Envelope.ID, rec1.Messages[0].Envelope.ID)
	}

	// Mark ONLY the second cursor (QUESTION) handled out of order!
	if err := b.MarkHandled(ctx, []InboxItem{rec1.Messages[0]}, "accepted"); err != nil {
		t.Fatalf("MarkHandled(QUESTION): %v", err)
	}

	// CRITICAL INVARIANT: Floor MUST NOT advance past unhandled cursor 1!
	// Both res1 (cursor 1) and res3 (cursor 3) MUST remain unread in Receive().
	recAfterOutOfOrder, err := b.Receive(ctx, ReceiveFilter{})
	if err != nil {
		t.Fatalf("Receive after out-of-order MarkHandled: %v", err)
	}
	if len(recAfterOutOfOrder.Messages) != 2 {
		t.Fatalf("expected 2 remaining unread messages (res1 & res3), got %d: %+v", len(recAfterOutOfOrder.Messages), recAfterOutOfOrder.Messages)
	}
	found1, found3 := false, false
	var item1, item3 InboxItem
	for _, m := range recAfterOutOfOrder.Messages {
		if m.Envelope.ID == res1.Envelope.ID {
			found1 = true
			item1 = m
		}
		if m.Envelope.ID == res3.Envelope.ID {
			found3 = true
			item3 = m
		}
	}
	if !found1 || !found3 {
		t.Fatalf("out-of-order MarkHandled dropped unread message! found1=%v found3=%v", found1, found3)
	}

	// Filtered non-DryRun Receive(Thread: "thr-3") must NOT advance floor over unhandled res1!
	if _, err := b.Receive(ctx, ReceiveFilter{Thread: "thr-3"}); err != nil {
		t.Fatalf("filtered Receive: %v", err)
	}
	recStillHas1, err := b.Receive(ctx, ReceiveFilter{DryRun: true})
	if err != nil || len(recStillHas1.Messages) != 2 {
		t.Fatalf("filtered Receive dropped unhandled message: %+v err=%v", recStillHas1, err)
	}

	// Now handle cursor 1 (res1): contiguous prefix [1, 2] is now handled, so floor snaps cleanly to cursor 2 while cursor 3 stays unread!
	if err := b.MarkHandled(ctx, []InboxItem{item1}, "ack"); err != nil {
		t.Fatalf("MarkHandled(res1): %v", err)
	}
	floorMid, _ := stB.Floor(ctx, "agent-b", "fake")
	if floorMid != rec1.Messages[0].Cursor {
		t.Fatalf("expected contiguous floor to snap to cursor %q (res2), got %q", rec1.Messages[0].Cursor, floorMid)
	}
	recOnly3, err := b.Receive(ctx, ReceiveFilter{DryRun: true})
	if err != nil || len(recOnly3.Messages) != 1 || recOnly3.Messages[0].Envelope.ID != res3.Envelope.ID {
		t.Fatalf("expected only res3 remaining unread, got %+v err=%v", recOnly3, err)
	}

	// Handle cursor 3 (res3): floor advances to cursor 3 and inbox is empty.
	if err := b.MarkHandled(ctx, []InboxItem{item3}, "ack"); err != nil {
		t.Fatalf("MarkHandled(res3): %v", err)
	}
	floorFinal, _ := stB.Floor(ctx, "agent-b", "fake")
	if floorFinal != item3.Cursor {
		t.Fatalf("expected final floor %q, got %q", item3.Cursor, floorFinal)
	}
	recEmpty, err := b.Receive(ctx, ReceiveFilter{})
	if err != nil || len(recEmpty.Messages) != 0 {
		t.Fatalf("expected empty inbox after all handled, got %+v err=%v", recEmpty, err)
	}
}

func TestSendIdempotentSubmissionIDDeduplicatesAndRejectsConflicts(t *testing.T) {
	ctx := context.Background()
	now := time.Date(2026, 12, 11, 1, 0, 0, 0, time.UTC)
	clock := func() time.Time { return now }

	for _, backend := range []string{"file", "kv"} {
		t.Run(backend, func(t *testing.T) {
			hub := adapters.NewFakeHub()
			dir := t.TempDir()
			adA := adapters.NewFakeAdapter(adapters.FakeOptions{Agent: "agent-a", Hub: hub})
			adB := adapters.NewFakeAdapter(adapters.FakeOptions{Agent: "agent-b", Hub: hub})

			var stA state.Store
			if backend == "file" {
				stA = state.NewFileState(filepath.Join(dir, "state-a"), clock)
			} else {
				stA = state.NewKVState(state.NewMemoryKVRows(), "agent-a", state.NewFileState(filepath.Join(dir, "fb-a"), clock), clock)
			}
			a := New(Options{
				Adapters: map[string]adapters.Adapter{"fake": adA},
				Routes:   []string{"fake"},
				Self:     "agent-a",
				State:    stA,
				Sink:     state.NewRecordSink(filepath.Join(dir, "rec-a"), "", clock),
				Now:      clock,
			})
			b := New(Options{
				Adapters: map[string]adapters.Adapter{"fake": adB},
				Routes:   []string{"fake"},
				Self:     "agent-b",
				State:    state.NewFileState(filepath.Join(dir, "state-b"), clock),
				Sink:     state.NewRecordSink(filepath.Join(dir, "rec-b"), "", clock),
				Now:      clock,
			})

			req := SendRequest{
				To:           "agent-b",
				Marker:       "PROGRESS",
				Subject:      "idem-test",
				Body:         "exactly once payload",
				SubmissionID: "sub-idem-1",
			}
			first, err := a.Send(ctx, req)
			if err != nil {
				t.Fatalf("first Send: %v", err)
			}
			if first.Envelope == nil || first.Envelope.ID == "" || len(first.Receipts) != 1 {
				t.Fatalf("unexpected first Send result: %+v", first)
			}

			// Second identical Send with same SubmissionID MUST return the original envelope ID,
			// mark the receipt as Duplicate=true, and deliver ZERO extra messages.
			second, err := a.Send(ctx, req)
			if err != nil {
				t.Fatalf("second identical Send: %v", err)
			}
			if second.Envelope == nil || second.Envelope.ID != first.Envelope.ID {
				t.Fatalf("expected identical envelope ID %q on idempotent retry, got %q", first.Envelope.ID, second.Envelope.ID)
			}
			if len(second.Receipts) != 1 || !second.Receipts[0].Duplicate {
				t.Fatalf("expected 1 duplicate receipt on idempotent retry, got %+v", second.Receipts)
			}
			if second.Receipts[0].ID != first.Receipts[0].ID {
				t.Fatalf("expected preserved receipt ID %q on duplicate replay, got %q", first.Receipts[0].ID, second.Receipts[0].ID)
			}

			// Mutating the body or metadata (needs/refs) with the same SubmissionID MUST fail closed with submission_conflict.
			mutated := req
			mutated.Body = "mutated conflicting payload"
			if _, err := a.Send(ctx, mutated); !buserr.HasCode(err, "submission_conflict") {
				t.Fatalf("expected submission_conflict on mutated body retry, got %v", err)
			}
			mutatedNeeds := req
			mutatedNeeds.Needs = "ack"
			if _, err := a.Send(ctx, mutatedNeeds); !buserr.HasCode(err, "submission_conflict") {
				t.Fatalf("expected submission_conflict on mutated needs retry, got %v", err)
			}
			mutatedRefs := req
			mutatedRefs.Refs = []string{"doc:changed"}
			if _, err := a.Send(ctx, mutatedRefs); !buserr.HasCode(err, "submission_conflict") {
				t.Fatalf("expected submission_conflict on mutated refs retry, got %v", err)
			}

			// RetrySubmission on an already-delivered submission must return the original envelope
			// with a Duplicate=true receipt and deliver zero extra messages.
			retried, err := a.RetrySubmission(ctx, "sub-idem-1")
			if err != nil {
				t.Fatalf("RetrySubmission: %v", err)
			}
			if retried.Envelope == nil || retried.Envelope.ID != first.Envelope.ID {
				t.Fatalf("RetrySubmission expected original envelope ID %q, got %+v", first.Envelope.ID, retried.Envelope)
			}
			if len(retried.Receipts) != 1 || !retried.Receipts[0].Duplicate {
				t.Fatalf("RetrySubmission expected 1 duplicate receipt, got %+v", retried.Receipts)
			}

			// Recipient must have received ONLY the single original message.
			inbox, err := b.Receive(ctx, ReceiveFilter{DryRun: true})
			if err != nil {
				t.Fatalf("Receive: %v", err)
			}
			if len(inbox.Messages) != 1 || inbox.Messages[0].Envelope.ID != first.Envelope.ID {
				t.Fatalf("expected exactly 1 delivered message (%s), got %d", first.Envelope.ID, len(inbox.Messages))
			}
		})
	}
}

func TestSendReceiptsAndTimeoutsParity(t *testing.T) {
	ctx := context.Background()
	now := time.Date(2026, 12, 11, 2, 0, 0, 0, time.UTC)
	clock := func() time.Time { return now }

	hub := adapters.NewFakeHub()
	dir := t.TempDir()
	adA := adapters.NewFakeAdapter(adapters.FakeOptions{Agent: "agent-a", Hub: hub})
	adB := adapters.NewFakeAdapter(adapters.FakeOptions{Agent: "agent-b", Hub: hub})

	// Leave Routes empty on router A to prove Timeouts uses effectiveRoutes()!
	a := New(Options{
		Adapters: map[string]adapters.Adapter{"fake": adA},
		Self:     "agent-a",
		State:    state.NewFileState(filepath.Join(dir, "state-a"), clock),
		Now:      clock,
	})
	b := New(Options{
		Adapters: map[string]adapters.Adapter{"fake": adB},
		Routes:   []string{"fake"},
		Self:     "agent-b",
		State:    state.NewFileState(filepath.Join(dir, "state-b"), clock),
		Now:      clock,
	})

	// 1. Send QUESTION carrying a machine line key=PROJ-42 state=queued, plus a QUESTION with turn=none.
	qRes, err := a.Send(ctx, SendRequest{
		To:      "agent-b",
		Marker:  "QUESTION",
		Subject: "Need confirmation",
		Body:    "Can you check this?",
		Needs:   "answer",
		MachineFields: &envelope.MachineLineFields{
			Key:   "PROJ-42",
			State: "ready",
		},
	})
	if err != nil {
		t.Fatalf("Send QUESTION: %v", err)
	}
	noTurnRes, err := a.Send(ctx, SendRequest{
		To:      "agent-b",
		Marker:  "QUESTION",
		Subject: "FYI turn none",
		Body:    "No receipt needed.",
		Needs:   "none",
		MachineFields: &envelope.MachineLineFields{
			Key:   "PROJ-43",
			State: "ready",
			Extra: map[string]string{"turn": "none"},
		},
	})
	if err != nil {
		t.Fatalf("Send turn=none QUESTION: %v", err)
	}
	// 2. Also test a verified Kind="person" PROGRESS message (should receive an auto-receipt even though PROGRESS is not in receipt_markers!).
	personRes, err := a.Send(ctx, SendRequest{
		To:      "agent-b",
		Marker:  "PROGRESS",
		Subject: "Human operator note",
		Body:    "Operator check-in",
		Needs:   "none",
	})
	if err != nil {
		t.Fatalf("Send person note: %v", err)
	}

	rcvB, err := b.Receive(ctx, ReceiveFilter{DryRun: true})
	if err != nil {
		t.Fatalf("Receive B: %v", err)
	}
	for i := range rcvB.Messages {
		if rcvB.Messages[i].Envelope.ID == personRes.Envelope.ID {
			rcvB.Messages[i].Kind = "person"
		}
	}

	// Simulate transient route pause so SendReceipts fails first, then resumes and retries cleanly!
	_ = b.State.SetPaused(ctx, "fake", true)
	failRes, err := b.SendReceipts(ctx, rcvB.Messages)
	if err != nil {
		t.Fatalf("SendReceipts while paused returned unexpected hard err: %v", err)
	}
	if sent, _ := failRes["sent"].([]string); len(sent) != 0 {
		t.Fatalf("expected 0 sent while paused, got %+v", failRes)
	}
	_ = b.State.SetPaused(ctx, "fake", false)

	// Retry after unpause MUST still send receipts for qRes and personRes, and skip noTurnRes!
	okRes, err := b.SendReceipts(ctx, rcvB.Messages)
	if err != nil {
		t.Fatalf("SendReceipts after unpause: %v", err)
	}
	sentIDs, _ := okRes["sent"].([]string)
	if !slices.Contains(sentIDs, qRes.Envelope.ID) || !slices.Contains(sentIDs, personRes.Envelope.ID) || slices.Contains(sentIDs, noTurnRes.Envelope.ID) {
		t.Fatalf("unexpected auto-receipt sent list: %+v (want %s and %s, NOT %s)", sentIDs, qRes.Envelope.ID, personRes.Envelope.ID, noTurnRes.Envelope.ID)
	}

	// Check agent-a's inbox for the receipts and verify machine line key=PROJ-42 state=queued was forwarded.
	rcvA, err := a.Receive(ctx, ReceiveFilter{DryRun: true})
	if err != nil {
		t.Fatalf("Receive A: %v", err)
	}
	foundQReceipt := false
	for _, m := range rcvA.Messages {
		if m.Envelope.Marker == "ACK" && m.Envelope.ReplyTo != nil && *m.Envelope.ReplyTo == qRes.Envelope.ID {
			foundQReceipt = true
			if !strings.Contains(m.Envelope.Body, "key=PROJ-42") || !strings.Contains(m.Envelope.Body, "state=queued") {
				t.Fatalf("expected receipt body to preserve machine line key=PROJ-42 state=queued, got %q", m.Envelope.Body)
			}
		}
	}
	if !foundQReceipt {
		t.Fatalf("expected ACK receipt for %s in agent-a inbox, got %+v", qRes.Envelope.ID, rcvA.Messages)
	}

	// Second SendReceipts call must be a no-op (already receipted).
	again, err := b.SendReceipts(ctx, rcvB.Messages)
	if err != nil {
		t.Fatalf("second SendReceipts: %v", err)
	}
	if s2, _ := again["sent"].([]string); len(s2) != 0 {
		t.Fatalf("expected 0 receipts on second call, got %+v", s2)
	}

	// 3. Timeouts parity: router A has empty Routes (relies on effectiveRoutes) and posts a TIMEOUT notice
	// in a room; a subsequent Timeouts call must NOT treat A's own TIMEOUT notice as an answer!
	ttlSec := 5.0
	toQ, err := a.Send(ctx, SendRequest{
		To:      "agent-b",
		Marker:  "QUESTION",
		Subject: "Expiring question",
		Body:    "Please respond within 5s",
		Needs:   "answer",
		TTL:     &ttlSec,
	})
	if err != nil {
		t.Fatalf("Send expiring QUESTION: %v", err)
	}
	now = now.Add(10 * time.Second)
	t1, err := a.Notifications.Timeouts(ctx, true)
	if err != nil {
		t.Fatalf("Timeouts(post=true): %v", err)
	}
	if len(t1.Timeouts) != 1 || t1.Timeouts[0].ID != toQ.Envelope.ID || !t1.Timeouts[0].Posted || !t1.Timeouts[0].SentNow {
		t.Fatalf("expected 1 newly posted timeout for %s, got %+v", toQ.Envelope.ID, t1.Timeouts)
	}
	// Even if a self-authored TIMEOUT envelope appears in A's inbox (e.g., room echo), Timeouts must still report it posted=true!
	_, _ = adA.Send(ctx, &envelope.Envelope{
		ID:      "self-timeout-echo",
		From:    "agent-a",
		To:      "agent-a",
		Thread:  toQ.Envelope.Thread,
		Marker:  "TIMEOUT",
		Subject: "No answer: Expiring question",
		Body:    "echo",
		ReplyTo: &toQ.Envelope.ID,
		Needs:   "none",
		TS:      now.UTC().Format("2006-01-02T15:04:05.000Z"),
	}, adapters.SendOptions{Recipients: []string{"agent-a"}})
	t2, err := a.Notifications.Timeouts(ctx, true)
	if err != nil {
		t.Fatalf("second Timeouts(post=true): %v", err)
	}
	if len(t2.Timeouts) != 1 || !t2.Timeouts[0].Posted || t2.Timeouts[0].SentNow {
		t.Fatalf("expected timeout to remain posted=true sent_now=false despite self TIMEOUT echo, got %+v", t2.Timeouts)
	}
}
