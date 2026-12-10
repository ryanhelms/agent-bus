package bus

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/ryanhelms/agent-bus/internal/adapters"
	"github.com/ryanhelms/agent-bus/internal/envelope"
	buserr "github.com/ryanhelms/agent-bus/internal/errors"
	"github.com/ryanhelms/agent-bus/internal/router"
)

// QueueAck records an idempotent ACK intent in the agent's local/KV ack queue.
func QueueAck(ctx context.Context, r *router.Router, env *envelope.Envelope) error {
	if r.Self == "" {
		return buserr.New("no_agent", "no agent configured")
	}
	if r.State == nil || env == nil {
		return nil
	}
	sum := sha256.Sum256([]byte(env.ID))
	subID := "ack-" + hex.EncodeToString(sum[:])
	var roomPtr any
	if env.Room != nil && env.To == *env.Room {
		roomPtr = *env.Room
	}
	rec := map[string]any{
		"submission_id": subID,
		"to":            env.From,
		"marker":        "ACK",
		"subject":       env.Subject,
		"thread":        env.Thread,
		"room":          roomPtr,
		"reply_to":      env.ID,
	}
	_, err := r.State.QueueAck(ctx, r.Self, env.ID, rec)
	return err
}

// FlushAcks dispatches queued ACKs via the Router and removes succeeded ones.
func FlushAcks(ctx context.Context, r *router.Router) (sent []map[string]any, failed []map[string]any, err error) {
	if r.Self == "" {
		return nil, nil, buserr.New("no_agent", "no agent configured")
	}
	sent = []map[string]any{}
	failed = []map[string]any{}
	if r.State == nil {
		return sent, failed, nil
	}
	pending, err := r.State.PendingAcks(ctx, r.Self)
	if err != nil {
		return nil, nil, err
	}
	for _, rec := range pending {
		to, _ := rec["to"].(string)
		replyTo, _ := rec["reply_to"].(string)
		subID, _ := rec["submission_id"].(string)
		subj, _ := rec["subject"].(string)
		thread, _ := rec["thread"].(string)
		var roomPtr *string
		if rm, ok := rec["room"].(string); ok && rm != "" {
			roomPtr = &rm
		}
		res, sendErr := r.Send(ctx, router.SendRequest{
			To:           to,
			Room:         roomPtr,
			Marker:       "ACK",
			Subject:      subj,
			Thread:       thread,
			ReplyTo:      &replyTo,
			SubmissionID: subID,
		})
		if sendErr != nil {
			failed = append(failed, map[string]any{
				"id":      replyTo,
				"code":    buserr.Classify(sendErr).Code,
				"message": sendErr.Error(),
			})
			continue
		}
		if len(res.Failed) > 0 {
			failed = append(failed, map[string]any{"id": replyTo, "code": "partial"})
			continue
		}
		_ = r.State.RemoveAck(ctx, r.Self, replyTo)
		sent = append(sent, map[string]any{"id": replyTo, "to": to})
	}
	return sent, failed, nil
}

// Outstanding inspects sent needs!=none messages awaiting ACK or ANSWER replies.
func Outstanding(ctx context.Context, r *router.Router) (map[string]any, error) {
	if r.Self == "" {
		return nil, buserr.New("no_agent", "no agent configured")
	}
	rcv, err := r.Receive(ctx, router.ReceiveFilter{IncludeHandled: true, DryRun: true})
	if err != nil {
		return nil, err
	}
	replies := map[string][]*envelope.Envelope{}
	for _, m := range rcv.Messages {
		if m.Envelope != nil && m.Envelope.ReplyTo != nil && *m.Envelope.ReplyTo != "" {
			replies[*m.Envelope.ReplyTo] = append(replies[*m.Envelope.ReplyTo], m.Envelope)
		}
	}
	pending := []map[string]any{}
	if r.State != nil {
		savedList, _ := r.State.Outbox(r.Self).List(ctx)
		for _, saved := range savedList {
			envRaw, _ := saved["envelope"].(map[string]any)
			var e *envelope.Envelope
			if envPtr, ok := envRaw["envelope"].(*envelope.Envelope); ok {
				e = envPtr
			} else if envPtr, ok := saved["envelope"].(*envelope.Envelope); ok {
				e = envPtr
			}
			if e == nil || e.Needs == "none" {
				continue
			}
			recips := []string{}
			if dests, _ := saved["destinations"].(map[string]any); dests != nil {
				for _, rawDest := range dests {
					if dm, ok := rawDest.(map[string]any); ok {
						for _, u := range anyToStrings(dm["unresolved"]) {
							if !slices.Contains(recips, u) {
								recips = append(recips, u)
							}
						}
						for _, rec := range anyToStrings(dm["recipients"]) {
							if !slices.Contains(recips, rec) {
								recips = append(recips, rec)
							}
						}
					}
				}
			}
			if len(recips) == 0 && e.Room == nil {
				recips = append(recips, e.To)
			}
			wantMarker := "ANSWER"
			if e.Needs == "ack" {
				wantMarker = "ACK"
			}
			for _, rep := range replies[e.ID] {
				if rep.Marker != wantMarker || rep.Thread != e.Thread {
					continue
				}
				recips = removeString(recips, rep.From)
			}
			if len(recips) > 0 {
				pending = append(pending, map[string]any{
					"id":       e.ID,
					"thread":   e.Thread,
					"subject":  e.Subject,
					"needs":    e.Needs,
					"from":     e.From,
					"awaiting": recips,
					"ts":       e.TS,
				})
			}
		}
	}
	errs := rcv.Errors
	if errs == nil {
		errs = []router.RouteFailure{}
	}
	return map[string]any{"pending": pending, "errors": errs}, nil
}

// WatchOptions configures WatchInbox for `wait`, `watch`, and MCP inbox subscriptions.
type WatchOptions struct {
	Filter      router.ReceiveFilter
	Once        bool
	Deadline    time.Time
	Interval    time.Duration
	Limit       int
	Claim       bool
	OnBatch     func([]router.InboxItem)
	OnError     func(error)
	OnReady     func()
}

// WatchInbox subscribes to adapter wake events with periodic fallback reconcile until Deadline or Limit.
func WatchInbox(ctx context.Context, r *router.Router, opts WatchOptions) (int, error) {
	if r.Self == "" {
		return 0, buserr.New("no_agent", "no agent configured")
	}
	interval := opts.Interval
	if interval <= 0 {
		interval = 250 * time.Millisecond
	}
	wakeCh := make(chan struct{}, 8)
	signalWake := func() {
		select {
		case wakeCh <- struct{}{}:
		default:
		}
	}

	var unsubs []func()
	for _, ad := range r.Adapters {
		if ad == nil {
			continue
		}
		if paused, _ := r.State.IsPaused(ctx, ad.Name()); paused {
			continue
		}
		unsub, err := ad.Subscribe(ctx, adapters.HistoryFilter{
			Address: r.Self,
			Box:     "inbox",
			Thread:  opts.Filter.Thread,
			Room:    opts.Filter.Room,
		}, func(_ adapters.InboundMessage) {
			signalWake()
		})
		if err == nil && unsub != nil {
			unsubs = append(unsubs, unsub)
		}
	}
	defer func() {
		for _, fn := range unsubs {
			fn()
		}
	}()

	var mu sync.Mutex
	seen := map[string]struct{}{}
	count := 0
	readySignaled := false

	pollOnce := func() bool {
		rcv, err := r.Receive(ctx, opts.Filter)
		if err != nil {
			if opts.OnError != nil {
				opts.OnError(err)
			}
		}
		if !readySignaled {
			readySignaled = true
			if opts.OnReady != nil {
				opts.OnReady()
			}
		}
		if rcv == nil || len(rcv.Messages) == 0 {
			return false
		}
		var fresh []router.InboxItem
		mu.Lock()
		for _, it := range rcv.Messages {
			if it.Envelope == nil {
				continue
			}
			if _, ok := seen[it.Envelope.ID]; ok {
				continue
			}
			seen[it.Envelope.ID] = struct{}{}
			fresh = append(fresh, it)
			if opts.Limit > 0 && count+len(fresh) >= opts.Limit {
				break
			}
		}
		mu.Unlock()
		if len(fresh) == 0 {
			return false
		}
		count += len(fresh)
		if opts.OnBatch != nil {
			opts.OnBatch(fresh)
		}
		if opts.Once || (opts.Limit > 0 && count >= opts.Limit) {
			return true
		}
		return false
	}

	if pollOnce() {
		return count, nil
	}

	ticker := time.NewTicker(interval)
	defer ticker.Stop()

	var deadlineCh <-chan time.Time
	var timer *time.Timer
	if !opts.Deadline.IsZero() {
		d := time.Until(opts.Deadline)
		if d <= 0 {
			return count, nil
		}
		timer = time.NewTimer(d)
		defer timer.Stop()
		deadlineCh = timer.C
	}

	for {
		select {
		case <-ctx.Done():
			return count, ctx.Err()
		case <-deadlineCh:
			return count, nil
		case <-wakeCh:
			if pollOnce() {
				return count, nil
			}
		case <-ticker.C:
			if pollOnce() {
				return count, nil
			}
		}
	}
}

func removeString(list []string, target string) []string {
	var out []string
	for _, s := range list {
		if !strings.EqualFold(s, target) {
			out = append(out, s)
		}
	}
	return out
}
