package cli

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/ryanhelms/agent-bus/internal/bus"
	"github.com/ryanhelms/agent-bus/internal/envelope"
	buserr "github.com/ryanhelms/agent-bus/internal/errors"
	"github.com/ryanhelms/agent-bus/internal/identity"
	"github.com/ryanhelms/agent-bus/internal/reactions"
	"github.com/ryanhelms/agent-bus/internal/router"
)

func readBodyArg(flags ParsedFlags, rt *Runtime) (string, error) {
	if flags.Has("body-file") {
		f := flags.Str("body-file")
		if f == "-" {
			b, err := io.ReadAll(rt.Stdin)
			if err != nil {
				return "", err
			}
			return string(b), nil
		}
		b, err := os.ReadFile(f)
		if err != nil {
			return "", err
		}
		return string(b), nil
	}
	return flags.Str("body"), nil
}

func parseMachineAndProtocolFields(flags ParsedFlags) (*envelope.MachineLineFields, map[string]any, error) {
	var ml *envelope.MachineLineFields
	if flags.Has("key") || flags.Has("state") || flags.Has("pr") || flags.Has("head") ||
		flags.Has("commit") || flags.Has("url") || flags.Has("title") || flags.Has("status") ||
		flags.Has("step") || flags.Has("pct") || flags.Has("action") ||
		flags.Has("asof") || flags.Has("re") || flags.Has("ref-id") || flags.Has("jira") || flags.Has("turn") {
		var prPtr *int
		if flags.Has("pr") {
			p, err := strconv.Atoi(flags.Str("pr"))
			if err != nil {
				return nil, nil, buserr.New("usage", "--pr must be an integer")
			}
			prPtr = &p
		}
		var headPtr *string
		if h := flags.Str("head"); h != "" {
			headPtr = &h
		} else if c := flags.Str("commit"); c != "" {
			headPtr = &c
		}
		extra := map[string]string{}
		for _, k := range []string{"url", "title", "status", "step", "pct", "action", "asof", "re", "turn"} {
			if flags.Has(k) {
				extra[k] = flags.Str(k)
			}
		}
		if flags.Has("ref-id") {
			extra["ref_id"] = flags.Str("ref-id")
		} else if flags.Has("jira") {
			extra["ref_id"] = flags.Str("jira")
		}
		if len(extra) == 0 {
			extra = nil
		}
		ml = &envelope.MachineLineFields{
			Key:   flags.Str("key"),
			PR:    prPtr,
			Head:  headPtr,
			State: flags.Str("state"),
			Extra: extra,
		}
	}

	var pf map[string]any
	fj := flags.Str("fields-json")
	if fj == "" {
		fj = flags.Str("fields")
	}
	if fj != "" {
		if err := json.Unmarshal([]byte(fj), &pf); err != nil {
			return nil, nil, buserr.New("usage", "--fields / --fields-json must be valid JSON object")
		}
	}
	if fkv := flags.Strs("field"); len(fkv) > 0 {
		if pf == nil {
			pf = map[string]any{}
		}
		for _, item := range fkv {
			k, v, ok := strings.Cut(item, "=")
			if !ok || k == "" {
				return nil, nil, buserr.New("usage", "--field expects KEY=VALUE")
			}
			pf[k] = parseTypedFieldValue(v)
		}
	}
	return ml, pf, nil
}

func parseTypedFieldValue(raw string) any {
	if raw == "true" {
		return true
	}
	if raw == "false" {
		return false
	}
	if n, err := strconv.ParseInt(raw, 10, 64); err == nil && strconv.FormatInt(n, 10) == raw {
		return n
	}
	return raw
}

func cmdSend(ctx context.Context, rt *Runtime, rest []string, flags ParsedFlags) (int, error) {
	to := flags.Str("to")
	marker := flags.Str("marker")
	subject := flags.Str("subject")
	var posBody string
	if to == "" && marker == "" && subject == "" && len(rest) >= 3 {
		to, marker, subject = rest[0], rest[1], rest[2]
		if len(rest) > 3 {
			posBody = strings.Join(rest[3:], " ")
		}
	}
	if to == "" || marker == "" || subject == "" {
		return ExitUsage, buserr.New("usage", "usage: agent-bus send <to> <marker> <subject> [body...] | --to RECIPIENT --marker MARKER --subject SUBJECT [--body TEXT]")
	}
	body, err := readBodyArg(flags, rt)
	if err != nil {
		return ExitError, err
	}
	if body == "-" {
		b, rErr := io.ReadAll(rt.Stdin)
		if rErr != nil {
			return ExitError, rErr
		}
		body = string(b)
	}
	if body == "" && posBody != "" {
		if posBody == "-" {
			b, rErr := io.ReadAll(rt.Stdin)
			if rErr != nil {
				return ExitError, rErr
			}
			body = string(b)
		} else {
			body = posBody
		}
	}
	ml, pf, err := parseMachineAndProtocolFields(flags)
	if err != nil {
		return ExitUsage, err
	}
	ttl, err := bus.ParseTTLDuration(flags.Str("ttl"))
	if err != nil {
		return ExitUsage, err
	}

	bc, err := rt.openBus(ctx, flags, false, true, false)
	if err != nil {
		return ExitError, err
	}
	defer func() { _ = bc.Close() }()

	res, err := bc.Send(ctx, bus.SendOptions{
		To:             to,
		Marker:         strings.ToUpper(marker),
		Subject:        subject,
		Body:           body,
		Thread:         flags.Str("thread"),
		Room:           flags.Str("room"),
		Needs:          flags.Str("needs"),
		ReplyTo:        flags.Str("reply-to"),
		Refs:           flags.Strs("ref"),
		TTLSeconds:     ttl,
		Record:         flags.Bool("record") && !flags.Bool("no-record"),
		SubmissionID:   flags.Str("submission-id"),
		ProtocolFields: pf,
		MachineFields:  ml,
	})
	if err != nil {
		return buserr.Classify(err).CLIExit, err
	}

	failed, _ := res["failed"].([]router.RouteFailure)
	ackFailed, _ := res["ack_failed"].([]map[string]any)
	code := ExitOK
	if len(failed) > 0 || len(ackFailed) > 0 {
		code = ExitPartial
	}
	envObj, _ := res["envelope"].(*envelope.Envelope)
	idStr := ""
	if envObj != nil {
		idStr = envObj.ID
	}
	rt.print(flags, res, fmt.Sprintf("sent %s -> %s (%s)", idStr, to, strings.ToUpper(marker)))
	return code, nil
}

func cmdRetry(ctx context.Context, rt *Runtime, rest []string, flags ParsedFlags) (int, error) {
	subID := flags.Str("submission-id")
	if subID == "" && len(rest) > 0 {
		subID = rest[0]
	}
	if subID == "" {
		return ExitUsage, buserr.New("usage", "usage: agent-bus retry <submission-id>")
	}
	bc, err := rt.openBus(ctx, flags, false, true, false)
	if err != nil {
		return ExitError, err
	}
	defer func() { _ = bc.Close() }()
	res, err := bc.Router.RetrySubmission(ctx, subID)
	if err != nil {
		return buserr.Classify(err).CLIExit, err
	}
	out := bus.FormatSendResult(res, subID)
	code := ExitOK
	if len(res.Failed) > 0 {
		code = ExitPartial
	}
	rt.print(flags, out, fmt.Sprintf("retried %s (%d route(s))", subID, len(res.Receipts)))
	return code, nil
}

func cmdReply(ctx context.Context, rt *Runtime, rest []string, flags ParsedFlags) (int, error) {
	id := flags.Str("id")
	var posBody string
	if id == "" && len(rest) > 0 {
		id = rest[0]
		if len(rest) > 1 {
			posBody = strings.Join(rest[1:], " ")
		}
	}
	if id == "" {
		return ExitUsage, buserr.New("usage", "usage: agent-bus reply <message-id> <body...|--body TEXT>")
	}
	body, err := readBodyArg(flags, rt)
	if err != nil {
		return ExitError, err
	}
	if body == "" && posBody != "" {
		if posBody == "-" {
			b, rErr := io.ReadAll(rt.Stdin)
			if rErr != nil {
				return ExitError, rErr
			}
			body = string(b)
		} else {
			body = posBody
		}
	}
	if body == "" {
		return ExitUsage, buserr.New("usage", "reply requires --body or --body-file")
	}
	bc, err := rt.openBus(ctx, flags, false, true, false)
	if err != nil {
		return ExitError, err
	}
	defer func() { _ = bc.Close() }()
	res, err := bc.Reply(ctx, bus.ReplyOptions{
		ID:           id,
		Body:         body,
		Marker:       flags.Str("marker"),
		Needs:        flags.Str("needs"),
		Keep:         flags.Bool("keep"),
		SubmissionID: flags.Str("submission-id"),
		Refs:         flags.Strs("ref"),
	})
	if err != nil {
		return buserr.Classify(err).CLIExit, err
	}
	failed, _ := res["failed"].([]router.RouteFailure)
	ackFailed, _ := res["ack_failed"].([]map[string]any)
	code := ExitOK
	if len(failed) > 0 || len(ackFailed) > 0 {
		code = ExitPartial
	}
	rt.print(flags, res, fmt.Sprintf("replied to %s", id))
	return code, nil
}

func cmdReact(ctx context.Context, rt *Runtime, rest []string, flags ParsedFlags, add bool) error {
	id := flags.Str("id")
	emoji := flags.Str("emoji")
	args := rest
	if id == "" && len(args) > 0 {
		id = args[0]
		args = args[1:]
	}
	if emoji == "" && len(args) > 0 {
		emoji = args[0]
	}
	verb := "react"
	if !add {
		verb = "unreact"
	}
	if id == "" || emoji == "" {
		return buserr.New("usage", fmt.Sprintf("usage: agent-bus %s <message-id> <emoji> [--room ROOM]", verb))
	}
	bc, err := rt.openBus(ctx, flags, false, false, false)
	if err != nil {
		return err
	}
	defer func() { _ = bc.Close() }()
	opts := bus.ReactOptions{
		TargetID: id,
		Emoji:    emoji,
		Room:     flags.Str("room"),
	}
	var res map[string]any
	if add {
		res, err = bc.React(ctx, opts)
	} else {
		res, err = bc.Unreact(ctx, opts)
	}
	if err != nil {
		return err
	}
	em, _ := res["emoji"].(string)
	tid, _ := res["target_id"].(string)
	if len(tid) > 12 {
		tid = tid[:12]
	}
	rt.print(flags, res, fmt.Sprintf("%s %s on %s", verb, em, tid))
	return nil
}

func cmdReactions(ctx context.Context, rt *Runtime, rest []string, flags ParsedFlags) error {
	id := flags.Str("id")
	if id == "" && len(rest) > 0 {
		id = rest[0]
	}
	limit := 0
	if flags.Has("limit") {
		n, err := flags.PositiveInt("limit")
		if err != nil {
			return err
		}
		limit = n
	}
	bc, err := rt.openBus(ctx, flags, true, false, flags.Bool("no-register"))
	if err != nil {
		return err
	}
	defer func() { _ = bc.Close() }()
	res, err := bc.Reactions(ctx, bus.ReactionsListOptions{
		TargetID: id,
		Room:     flags.Str("room"),
		Actor:    flags.Str("actor"),
		Limit:    limit,
	})
	if err != nil {
		return err
	}
	human := "no reactions"
	if list, ok := res["reactions"].([]reactions.ReactionSummary); ok && len(list) > 0 {
		lines := make([]string, 0, len(list))
		for _, item := range list {
			parts := make([]string, 0, len(item.Groups))
			for _, g := range item.Groups {
				label := g.Emoji
				if g.Unicode != "" {
					label = g.Unicode + " " + g.Emoji
				}
				parts = append(parts, fmt.Sprintf("%s (%d)", label, g.Count))
			}
			tid := item.TargetID
			if len(tid) > 12 {
				tid = tid[:12]
			}
			lines = append(lines, fmt.Sprintf("%s  %s", tid, strings.Join(parts, ", ")))
		}
		human = strings.Join(lines, "\n")
	}
	rt.print(flags, res, human)
	return nil
}

func formatInboxLines(rows []map[string]any) string {
	if len(rows) == 0 {
		return "inbox empty"
	}
	lines := make([]string, 0, len(rows))
	for _, r := range rows {
		id, _ := r["id"].(string)
		if len(id) > 8 {
			id = id[:8]
		}
		marker, _ := r["marker"].(string)
		from, _ := r["from"].(string)
		subj, _ := r["subject"].(string)
		handled, _ := r["handled"].(bool)
		mark := ""
		if handled {
			mark = " [handled]"
		}
		lines = append(lines, fmt.Sprintf("%s  %-10s  from=%-14s  %s%s", id, marker, from, subj, mark))
	}
	return strings.Join(lines, "\n")
}

func cmdInbox(ctx context.Context, rt *Runtime, flags ParsedFlags) error {
	readOnly := flags.Bool("peek") || flags.Bool("metadata-only") || flags.Bool("all") || flags.Bool("include-handled")
	bc, err := rt.openBus(ctx, flags, readOnly, true, false)
	if err != nil {
		return err
	}
	defer func() { _ = bc.Close() }()
	if bc.Protocol != nil {
		if _, err := bc.Protocol.ReadyForWork(ctx); err != nil {
			return err
		}
	}
	var needs []string
	if flags.Has("needs") {
		needs = flags.CSV("needs")
	}
	var markersList []string
	for _, m := range flags.CSV("marker") {
		markersList = append(markersList, strings.ToUpper(m))
	}
	limit := 0
	if flags.Has("limit") {
		limit, err = flags.PositiveInt("limit")
		if err != nil {
			return err
		}
	}
	_, rows, err := bc.Inbox(ctx, bus.InboxOptions{
		Thread:         flags.Str("thread"),
		Room:           flags.Str("room"),
		Markers:        markersList,
		Needs:          needs,
		InfoOnly:       flags.Bool("info-only"),
		MetadataOnly:   flags.Bool("metadata-only"),
		Chronological:  flags.Bool("chronological"),
		IncludeHandled: flags.Bool("all") || flags.Bool("include-handled"),
		Peek:           flags.Bool("peek"),
		Limit:          limit,
	})
	if err != nil {
		return err
	}
	rt.print(flags, rows, formatInboxLines(rows))
	return nil
}

func cmdWait(ctx context.Context, rt *Runtime, flags ParsedFlags) (int, error) {
	timeoutSec := 30
	if flags.Has("timeout") {
		t, err := flags.NonnegInt("timeout")
		if err != nil {
			return ExitUsage, err
		}
		timeoutSec = t
	}
	bc, err := rt.openBus(ctx, flags, !flags.Bool("auto-receipt"), true, false)
	if err != nil {
		return ExitError, err
	}
	defer func() { _ = bc.Close() }()

	var needs []string
	if flags.Has("needs") {
		needs = flags.CSV("needs")
	}
	var markersList []string
	for _, m := range flags.CSV("marker") {
		markersList = append(markersList, strings.ToUpper(m))
	}

	var roomPtr *string
	if rm := flags.Str("room"); rm != "" {
		roomPtr = &rm
	}
	if bc.Identity != nil && bc.Identity.ActorKind == identity.ActorKindOperator {
		watchRoom := flags.Str("viewing-room")
		if watchRoom == "" && roomPtr != nil {
			watchRoom = *roomPtr
		}
		_ = bc.Identity.SetPresence(ctx, identity.PresenceViewing, watchRoom)
		defer func() {
			clearCtx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
			defer cancel()
			_ = bc.Identity.SetPresence(clearCtx, identity.PresenceActive, "")
		}()
	}

	deadline := time.Now().Add(time.Duration(timeoutSec) * time.Second)
	var gotItems []router.InboxItem
	var errMu sync.Mutex
	var lastErr error
	_, watchErr := bus.WatchInbox(ctx, bc.Router, bus.WatchOptions{
		Filter: router.ReceiveFilter{
			Thread:         flags.Str("thread"),
			Room:           roomPtr,
			Markers:        markersList,
			Needs:          needs,
			IncludeHandled: flags.Bool("include-handled"),
			DryRun:         true,
		},
		Once:     true,
		Claim:    flags.Bool("auto-receipt"),
		Deadline: deadline,
		Interval: 150 * time.Millisecond,
		OnBatch: func(items []router.InboxItem) {
			if len(gotItems) == 0 && len(items) > 0 {
				gotItems = items
			}
		},
		OnError: func(e error) {
			if e != nil {
				errMu.Lock()
				lastErr = e
				errMu.Unlock()
			}
		},
	})
	if watchErr != nil {
		return buserr.Classify(watchErr).CLIExit, watchErr
	}
	if len(gotItems) > 0 {
		rows := make([]map[string]any, 0, len(gotItems))
		for _, m := range gotItems {
			if m.Envelope == nil {
				continue
			}
			b, _ := json.Marshal(m.Envelope)
			var row map[string]any
			_ = json.Unmarshal(b, &row)
			kind := m.Kind
			if kind == "" {
				kind = "agent"
			}
			row["adapter"] = m.Adapter
			row["cursor"] = m.Cursor
			row["held"] = m.Held
			row["handled"] = m.Handled
			row["kind"] = kind
			rows = append(rows, row)
		}
		rt.print(flags, rows, formatInboxLines(rows))
		return ExitOK, nil
	}
	errMu.Lock()
	surfacedErr := lastErr
	errMu.Unlock()
	if surfacedErr != nil {
		return buserr.Classify(surfacedErr).CLIExit, surfacedErr
	}
	rt.print(flags, []map[string]any{}, "timeout: no matching messages")
	return ExitTimeout, nil
}

func cmdWatch(ctx context.Context, rt *Runtime, flags ParsedFlags) (int, error) {
	bc, err := rt.openBus(ctx, flags, !flags.Bool("auto-receipt"), true, false)
	if err != nil {
		return ExitError, err
	}
	defer func() { _ = bc.Close() }()

	intervalMS := 500
	if flags.Has("interval") {
		iv, err := flags.PositiveInt("interval")
		if err != nil {
			return ExitUsage, err
		}
		intervalMS = iv
	}
	var roomPtr *string
	if rm := flags.Str("room"); rm != "" {
		roomPtr = &rm
	}
	if bc.Identity != nil && bc.Identity.ActorKind == identity.ActorKindOperator {
		watchRoom := flags.Str("viewing-room")
		if watchRoom == "" && roomPtr != nil {
			watchRoom = *roomPtr
		}
		_ = bc.Identity.SetPresence(ctx, identity.PresenceViewing, watchRoom)
		defer func() {
			clearCtx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
			defer cancel()
			_ = bc.Identity.SetPresence(clearCtx, identity.PresenceActive, "")
		}()
	}
	var deadline time.Time
	if flags.Has("timeout") {
		ts, err := flags.NonnegInt("timeout")
		if err != nil {
			return ExitUsage, err
		}
		if ts > 0 {
			deadline = time.Now().Add(time.Duration(ts) * time.Second)
		} else {
			deadline = time.Now()
		}
	}
	var markersList []string
	for _, m := range flags.CSV("marker") {
		markersList = append(markersList, strings.ToUpper(m))
	}
	cnt, err := bus.WatchInbox(ctx, bc.Router, bus.WatchOptions{
		Filter: router.ReceiveFilter{
			Thread:  flags.Str("thread"),
			Room:    roomPtr,
			Markers: markersList,
		},
		Interval: time.Duration(intervalMS) * time.Millisecond,
		Deadline: deadline,
		Once:     flags.Bool("once"),
		Claim:    flags.Bool("auto-receipt"),
		OnBatch: func(items []router.InboxItem) {
			for _, item := range items {
				if flags.Bool("json") {
					b, _ := json.Marshal(item)
					rt.rawOut(string(b))
					continue
				}
				rt.out(fmt.Sprintf("%s  %s  from=%s  %s", item.Envelope.ID, item.Envelope.Marker, item.Envelope.From, item.Envelope.Subject))
			}
		},
	})
	if err != nil {
		return buserr.Classify(err).CLIExit, err
	}
	if cnt == 0 && (flags.Bool("once") || !deadline.IsZero()) {
		return ExitTimeout, nil
	}
	return ExitOK, nil
}

func cmdThreads(ctx context.Context, rt *Runtime, flags ParsedFlags) error {
	bc, err := rt.openBus(ctx, flags, true, true, false)
	if err != nil {
		return err
	}
	defer func() { _ = bc.Close() }()
	rows, err := bc.Threads(ctx)
	if err != nil {
		return err
	}
	rt.print(flags, rows, fmt.Sprintf("%d thread(s)", len(rows)))
	return nil
}

func cmdAck(ctx context.Context, rt *Runtime, rest []string, flags ParsedFlags) (int, error) {
	var ids []string
	if id := flags.Str("id"); id != "" {
		ids = append(ids, id)
	}
	ids = append(ids, rest...)
	bc, err := rt.openBus(ctx, flags, false, true, false)
	if err != nil {
		return ExitError, err
	}
	defer func() { _ = bc.Close() }()

	var needs []string
	if flags.Has("needs") {
		needs = flags.CSV("needs")
	}
	var markersList []string
	for _, m := range flags.CSV("marker") {
		markersList = append(markersList, strings.ToUpper(m))
	}
	res, err := bc.Ack(ctx, bus.AckOptions{
		IDs:      ids,
		All:      flags.Bool("all"),
		InfoOnly: flags.Bool("info-only"),
		Markers:  markersList,
		Needs:    needs,
		Thread:   flags.Str("thread"),
		Room:     flags.Str("room"),
		NoReply:  flags.Bool("no-reply"),
	})
	if err != nil {
		return buserr.Classify(err).CLIExit, err
	}
	code := ExitOK
	if failed, _ := res["failed"].([]map[string]any); len(failed) > 0 {
		code = ExitPartial
	}
	rt.print(flags, res, fmt.Sprintf("acked %v message(s)", res["acked"]))
	return code, nil
}
