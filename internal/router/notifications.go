package router

import (
	"context"
	"fmt"
	"slices"
	"strings"
	"time"

	"github.com/ryanhelms/agent-bus/internal/adapters"
	"github.com/ryanhelms/agent-bus/internal/crypto"
	"github.com/ryanhelms/agent-bus/internal/envelope"
	"github.com/ryanhelms/agent-bus/internal/markers"
)

const (
	receiptMaxPerCall = 5
	receiptMaxAge     = 10 * time.Minute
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

func (nc *NotificationCoordinator) isUrgent(env *envelope.Envelope) bool {
	if env == nil {
		return false
	}
	urgent := strSlice(nc.router.RawConfig["urgent_markers"])
	if len(urgent) == 0 {
		urgent = markers.DefaultUrgentMarkers
	}
	return slices.Contains(urgent, env.Marker)
}

func (nc *NotificationCoordinator) isHeldByQuietHours(item InboxItem) bool {
	if item.Envelope == nil || nc.isUrgent(item.Envelope) {
		return false
	}
	target := nc.router.Self
	if target == "" {
		target = item.Envelope.To
	}
	rawHours := nc.router.hoursFor(target)
	if rawHours == nil {
		return false
	}
	return !WithinHours(rawHours, nc.router.Now())
}

// QuietNotice returns a once-per-local-day advisory notice when recipient is outside configured quiet hours
// and the envelope marker is non-urgent, matching Node v1.4.0 lib/notifications.mjs.
func (nc *NotificationCoordinator) QuietNotice(ctx context.Context, agent string, env *envelope.Envelope) string {
	if agent == "" || env == nil || nc.isUrgent(env) {
		return ""
	}
	hours := nc.router.hoursFor(agent)
	if hours == nil || WithinHours(hours, nc.router.Now()) {
		return ""
	}
	if nc.router.State != nil {
		targetKey := nc.router.principalOf(agent)
		if targetKey == "" {
			targetKey = agent
		}
		key := fmt.Sprintf("quiet.%s.%s.%s", nc.router.Self, targetKey, LocalDay(hours, nc.router.Now()))
		fresh, err := nc.router.State.Once(ctx, key)
		if err != nil || !fresh {
			return ""
		}
	}
	tz := hours.TZ
	if tz == "" {
		tz = "UTC"
	}
	open := NextOpen(hours, nc.router.Now())
	when := "when its hours open"
	if !open.IsZero() {
		when = "from " + open.UTC().Format("2006-01-02T15:04:05.000Z")
	}
	return fmt.Sprintf("%s is outside quiet hours (%s-%s %s). The message is delivered and will wake %s %s. Silence until then is not a refusal.",
		agent, hours.Start, hours.End, tz, agent, when)
}

// SendReceipts sends automatic ACK receipts for received messages carrying `receipt_markers`
// (e.g. QUESTION, HV-REQUEST) or verified `kind == "person"` operator messages, matching Node v1.4.0.
func (nc *NotificationCoordinator) SendReceipts(ctx context.Context, items []InboxItem) (map[string]any, error) {
	receiptMarkers := strSlice(nc.router.RawConfig["receipt_markers"])
	if len(receiptMarkers) == 0 {
		receiptMarkers = markers.DefaultReceiptMarkers
	}
	now := nc.router.Now()
	sent := []string{}
	failed := []map[string]any{}

	for _, it := range items {
		if len(sent)+len(failed) >= receiptMaxPerCall {
			break
		}
		e := it.Envelope
		if e == nil || e.From == nc.router.Self || e.Marker == "ACK" || it.Handled || it.Held {
			continue
		}
		if strings.HasPrefix(e.Marker, "ENROLL") || markers.Contains(markers.EnrollMarkers, e.Marker) || markers.Contains(markers.NeverRecordMarkers, e.Marker) {
			continue
		}
		if !(it.Kind == "person" || slices.Contains(receiptMarkers, e.Marker)) {
			continue
		}
		var line *envelope.ParsedMachineLine
		if it.Kind != "person" {
			line = envelope.ParseLine(e.Body)
			if line != nil && line.Extra["turn"] == "none" {
				continue
			}
		}
		if sentAt, err := time.Parse(time.RFC3339Nano, e.TS); err == nil && now.Sub(sentAt) > receiptMaxAge {
			continue
		}
		if already, _ := nc.router.State.IsReceipted(ctx, nc.router.Self, e.ID); already {
			continue
		}

		brief := strings.Join(strings.Fields(e.Subject), " ")
		if len(brief) > 100 {
			brief = brief[:100]
		}
		body := fmt.Sprintf("Receipt only, from the watcher: %s has this message and will reply in this thread. No model has read it yet.", nc.router.Self)
		if line != nil {
			prefix := envelope.FormatLine(nc.router.Self, "ACK", envelope.MachineLineFields{
				Key:   line.Key,
				PR:    line.PR,
				State: "queued",
			})
			body = prefix + "\n\n" + body
		}
		subID := "receipt-" + crypto.SHA256Hex([]byte(e.ID))
		res, err := nc.router.Send(ctx, SendRequest{
			To:           e.From,
			Room:         e.Room,
			Thread:       e.Thread,
			Marker:       "ACK",
			Subject:      fmt.Sprintf("received %s: %s", e.Marker, brief),
			Body:         body,
			ReplyTo:      &e.ID,
			Needs:        "none",
			SubmissionID: subID,
		})
		if err != nil || res == nil || len(res.Failed) > 0 {
			errMsg := "send_failed"
			if err != nil {
				errMsg = err.Error()
			} else if res != nil && len(res.Failed) > 0 {
				errMsg = res.Failed[0].Error
			}
			failed = append(failed, map[string]any{"id": e.ID, "error": errMsg})
			continue
		}
		_, _ = nc.router.State.MarkReceipted(ctx, nc.router.Self, e.ID)
		sent = append(sent, e.ID)
		nc.router.emit("message.receipt_sent", "router", map[string]any{
			"id":      e.ID,
			"to":      e.From,
			"adapter": it.Adapter,
			"marker":  e.Marker,
			"thread":  e.Thread,
			"room":    e.Room,
		})
	}
	return map[string]any{"sent": sent, "failed": failed}, nil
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

	for _, adName := range nc.router.effectiveRoutes() {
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
				if m.Envelope != nil &&
					m.Envelope.ReplyTo != nil &&
					m.Envelope.From != nc.router.Self &&
					m.Envelope.Marker != "ACK" &&
					m.Envelope.Marker != "TIMEOUT" {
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
			subID := "timeout-" + crypto.SHA256Hex([]byte(e.ID))
			res, sendErr := nc.router.Send(ctx, SendRequest{
				To:           e.To,
				Room:         e.Room,
				Thread:       e.Thread,
				Marker:       "TIMEOUT",
				Subject:      "No answer: " + e.Subject,
				Body:         fmt.Sprintf("No answer after %dm for %s (%s)", minutes, e.Marker, e.Subject),
				ReplyTo:      &e.ID,
				Needs:        "none",
				SubmissionID: subID,
			})
			if sendErr != nil {
				item.Error = sendErr.Error()
			} else if res != nil && len(res.Failed) > 0 {
				item.Error = res.Failed[0].Error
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
