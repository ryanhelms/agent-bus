package router

import (
	"context"
	"fmt"
	"slices"
	"time"

	"github.com/ryanhelms/agent-bus/internal/adapters"
	"github.com/ryanhelms/agent-bus/internal/envelope"
	"github.com/ryanhelms/agent-bus/internal/markers"
)

// TimeoutItem summarizes an expired unanswered question (`needs: "answer"`).
type TimeoutItem struct {
	ID      string `json:"id"`
	To      string `json:"to"`
	Marker  string `json:"marker"`
	Subject string `json:"subject"`
	Thread  string `json:"thread"`
	TS      string `json:"ts"`
	TTL     int    `json:"ttl"`
	Posted  bool   `json:"posted"`
	SentNow bool   `json:"sent_now,omitempty"`
	Error   string `json:"error,omitempty"`
}

// TimeoutsResult lists (and optionally posts TIMEOUT notices for) expired questions.
type TimeoutsResult struct {
	Timeouts []TimeoutItem `json:"timeouts"`
}

// NotificationCoordinator handles quiet hours holding/release, auto-receipts, digests, and TTL timeouts.
type NotificationCoordinator struct {
	router *Router
}

func (nc *NotificationCoordinator) isHeldByQuietHours(item InboxItem) bool {
	if item.Envelope == nil {
		return false
	}
	urgent := strSlice(nc.router.RawConfig["urgent_markers"])
	if len(urgent) == 0 {
		urgent = markers.DefaultUrgentMarkers
	}
	if slices.Contains(urgent, item.Envelope.Marker) {
		return false
	}
	rawHours := nc.router.hoursFor(item.Envelope.To)
	if rawHours == nil {
		return false
	}
	return !WithinHours(rawHours, nc.router.Now())
}

// SendReceipts sends automatic ACK receipts for received messages carrying `receipt_markers` (e.g. QUESTION, HV-REQUEST).
func (nc *NotificationCoordinator) SendReceipts(ctx context.Context, items []InboxItem) (map[string]any, error) {
	receiptMarkers := strSlice(nc.router.RawConfig["receipt_markers"])
	if len(receiptMarkers) == 0 {
		receiptMarkers = markers.DefaultReceiptMarkers
	}
	sent := []string{}
	for _, it := range items {
		e := it.Envelope
		if e == nil || !slices.Contains(receiptMarkers, e.Marker) || e.From == nc.router.Self {
			continue
		}
		claimed, _ := nc.router.State.MarkReceipted(ctx, nc.router.Self, e.ID)
		if !claimed {
			continue
		}
		res, err := nc.router.Send(ctx, SendRequest{
			To:      e.From,
			Room:    e.Room,
			Thread:  e.Thread,
			Marker:  "ACK",
			Subject: "Receipt: " + e.Subject,
			Body:    fmt.Sprintf("Received %s (%s)", e.Marker, e.Subject),
			ReplyTo: &e.ID,
			Needs:   "none",
		})
		if err == nil && res != nil && res.Envelope != nil {
			sent = append(sent, res.Envelope.ID)
		}
	}
	return map[string]any{"sent": sent}, nil
}

// NextAnnouncements emits unread/released notifications atomically under ClaimAnnouncements lock.
func (nc *NotificationCoordinator) NextAnnouncements(ctx context.Context, filter ReceiveFilter) (*ReceiveResult, error) {
	resAny, err := nc.router.State.ClaimAnnouncements(ctx, nc.router.Self, func() (any, error) {
		rec, err := nc.router.Receive(ctx, filter)
		if err != nil {
			return nil, err
		}
		var announced []InboxItem
		for _, it := range rec.Messages {
			if it.Held {
				continue
			}
			fresh, _ := nc.router.State.MarkAnnounced(ctx, nc.router.Self, it.Envelope.ID)
			if fresh {
				announced = append(announced, it)
			}
		}
		if announced == nil {
			announced = []InboxItem{}
		}
		rec.Messages = announced
		return rec, nil
	})
	if err != nil {
		return nil, err
	}
	out, _ := resAny.(*ReceiveResult)
	return out, nil
}

// Timeouts scans caller's outbox for `needs: "answer"` messages past their TTL without a non-ACK reply,
// and optionally posts one `TIMEOUT` notice per expired ID.
func (nc *NotificationCoordinator) Timeouts(ctx context.Context, post bool) (*TimeoutsResult, error) {
	now := nc.router.Now()
	sentByMe := map[string]*envelope.Envelope{}
	repliedIDs := map[string]struct{}{}

	for _, adName := range nc.router.Routes {
		ad := nc.router.Adapters[adName]
		if ad == nil {
			continue
		}
		outHist, err := ad.History(ctx, adapters.HistoryFilter{Address: nc.router.Self, Box: "outbox"})
		if err == nil {
			for _, m := range outHist {
				if m.Envelope != nil && m.Envelope.From == nc.router.Self && m.Envelope.Needs == "answer" && m.Envelope.TTL != nil && *m.Envelope.TTL > 0 {
					sentByMe[m.Envelope.ID] = m.Envelope
				}
			}
		}
		inHist, err := ad.History(ctx, adapters.HistoryFilter{Address: nc.router.Self, Box: "inbox"})
		if err == nil {
			for _, m := range inHist {
				if m.Envelope != nil && m.Envelope.ReplyTo != nil && m.Envelope.Marker != "ACK" {
					repliedIDs[*m.Envelope.ReplyTo] = struct{}{}
				}
			}
		}
	}

	out := &TimeoutsResult{Timeouts: []TimeoutItem{}}
	for id, e := range sentByMe {
		if _, answered := repliedIDs[id]; answered {
			continue
		}
		sentAt, err := time.Parse(time.RFC3339Nano, e.TS)
		if err != nil {
			continue
		}
		ttlDur := time.Duration(*e.TTL) * time.Second
		if now.Before(sentAt.Add(ttlDur)) {
			continue
		}

		alreadyPosted, _ := nc.router.State.IsTimedOut(ctx, nc.router.Self, id)
		item := TimeoutItem{
			ID:      e.ID,
			To:      e.To,
			Marker:  e.Marker,
			Subject: e.Subject,
			Thread:  e.Thread,
			TS:      e.TS,
			TTL:     int(*e.TTL),
			Posted:  alreadyPosted,
		}
		if post && !alreadyPosted {
			minutes := int(now.Sub(sentAt).Minutes())
			if minutes < 1 {
				minutes = int(*e.TTL / 60)
			}
			_, sendErr := nc.router.Send(ctx, SendRequest{
				To:      e.To,
				Room:    e.Room,
				Thread:  e.Thread,
				Marker:  "TIMEOUT",
				Subject: "No answer: " + e.Subject,
				Body:    fmt.Sprintf("No answer after %dm for %s (%s)", minutes, e.Marker, e.Subject),
				ReplyTo: &e.ID,
				Needs:   "none",
			})
			if sendErr != nil {
				item.Error = sendErr.Error()
			} else {
				_, _ = nc.router.State.MarkTimedOut(ctx, nc.router.Self, id)
				item.Posted = true
				item.SentNow = true
			}
		}
		out.Timeouts = append(out.Timeouts, item)
	}
	return out, nil
}
