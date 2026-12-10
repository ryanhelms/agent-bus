// Package authority implements the NATS JetStream Messaging Authority:
// event-journal replay over $JS.API.STREAM.MSG.GET, replay-nonce verification
// via ABNONCE_<ns>, Curve xkv1 sealed RPC request/reply, room ACLs,
// protocol barriers, and graceful in-flight RPC drain.
package authority

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"slices"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/nats-io/nats.go"
	"github.com/nats-io/nkeys"

	"github.com/ryanhelms/agent-bus/internal/adapters"
	"github.com/ryanhelms/agent-bus/internal/crypto"
	"github.com/ryanhelms/agent-bus/internal/envelope"
	"github.com/ryanhelms/agent-bus/internal/errors"
	"github.com/ryanhelms/agent-bus/internal/identity"
	"github.com/ryanhelms/agent-bus/internal/natsutil"
	"github.com/ryanhelms/agent-bus/internal/protocol"
	"github.com/ryanhelms/agent-bus/internal/secrets"
)

const PageSize = 200

// Options configures a NATS Messaging Authority instance.
type Options struct {
	Client          natsutil.ClientConfig
	Env             map[string]string
	Provision       bool
	Admins          []string
	Directory       identity.Directory
	Registry        map[string]any
	ProtocolRuntime *protocol.Runtime
	MaxPayloadBytes int
	OnReady         func()
}

type storedRow struct {
	seq      uint64
	cursor   string
	envelope *envelope.Envelope
}

type roomEntry struct {
	room    adapters.Room
	members map[string]adapters.RoomMember
}

// Authority maintains canonical NATS state replayed from ABUS_<ns> and serves RPC requests.
type Authority struct {
	opts      Options
	paths     natsutil.NamespaceSubjects
	js        *natsutil.JSClient
	curve     nkeys.KeyPair
	curvePub  string
	admins    map[string]struct{}
	dir       identity.Directory
	registry  map[string]any
	protoRT   *protocol.Runtime
	nonces    map[string]int64

	mu          sync.RWMutex
	lastSeq     uint64
	inboxes     map[string][]storedRow
	outboxes    map[string][]storedRow
	seenIDs     map[string]struct{}
	rooms       map[string]*roomEntry
	bindings    map[string]string
	lastProtoID string

	draining atomic.Bool
	inFlight sync.WaitGroup
}

// New constructs an initialized Authority over js. Call Setup and Serve to start serving RPCs.
func New(js *natsutil.JSClient, opts Options) (*Authority, error) {
	ns := opts.Client.Namespace
	if ns == "" {
		ns = natsutil.DefaultNamespace
	}
	paths, err := natsutil.Subjects(ns)
	if err != nil {
		return nil, err
	}
	curveKP, err := crypto.NewCurveKeyPair()
	if err != nil {
		return nil, err
	}
	curvePub, err := curveKP.PublicKey()
	if err != nil {
		curveKP.Wipe()
		return nil, err
	}
	admins := make(map[string]struct{}, len(opts.Admins))
	for _, a := range opts.Admins {
		admins[a] = struct{}{}
	}
	return &Authority{
		opts:     opts,
		paths:    paths,
		js:       js,
		curve:    curveKP,
		curvePub: curvePub,
		admins:   admins,
		dir:      opts.Directory,
		registry: opts.Registry,
		protoRT:  opts.ProtocolRuntime,
		nonces:   make(map[string]int64),
		inboxes:  make(map[string][]storedRow),
		outboxes: make(map[string][]storedRow),
		seenIDs:  make(map[string]struct{}),
		rooms:    make(map[string]*roomEntry),
		bindings: make(map[string]string),
	}, nil
}

// Paths returns the canonical namespace subjects handled by this authority.
func (a *Authority) Paths() natsutil.NamespaceSubjects { return a.paths }

// Close wipes ephemeral Curve key material. Does not close external js unless managed by Serve.
func (a *Authority) Close() {
	if a.curve != nil {
		a.curve.Wipe()
	}
}

// Setup ensures streams (if provision=true) and replays the canonical ABUS_<ns> log via direct STREAM.MSG.GET.
func (a *Authority) Setup(ctx context.Context, provision bool) error {
	if provision {
		if _, _, err := a.js.ProvisionNamespaceStreams(ctx, a.paths.Namespace); err != nil {
			return err
		}
	}
	return a.replayStream(ctx)
}

func (a *Authority) replayStream(ctx context.Context) error {
	infoMsg, err := a.js.Conn.RequestWithContext(ctx, "$JS.API.STREAM.INFO."+a.paths.Stream, nil)
	if err != nil {
		return errors.Wrap("nats_unavailable", "query event stream info "+a.paths.Stream, err)
	}
	var info struct {
		Error *struct {
			Description string `json:"description"`
		} `json:"error"`
		State struct {
			FirstSeq uint64 `json:"first_seq"`
			LastSeq  uint64 `json:"last_seq"`
		} `json:"state"`
	}
	if err := json.Unmarshal(infoMsg.Data, &info); err != nil {
		return errors.Wrap("bad_response", "decode event stream info", err)
	}
	if info.Error != nil {
		return errors.New("nats_unavailable", info.Error.Description)
	}
	if info.State.LastSeq == 0 {
		return nil
	}

	a.mu.RLock()
	start := a.lastSeq + 1
	a.mu.RUnlock()
	if info.State.FirstSeq > start {
		start = info.State.FirstSeq
	}

	getSubj := "$JS.API.STREAM.MSG.GET." + a.paths.Stream
	for seq := start; seq <= info.State.LastSeq; seq++ {
		req, _ := json.Marshal(map[string]uint64{"seq": seq})
		msg, err := a.js.Conn.RequestWithContext(ctx, getSubj, req)
		if err != nil {
			return errors.Wrap("nats_unavailable", fmt.Sprintf("read %s seq %d", a.paths.Stream, seq), err)
		}
		var resp struct {
			Error *struct {
				Code int `json:"code"`
			} `json:"error"`
			Message *struct {
				Seq  uint64 `json:"seq"`
				Data string `json:"data"`
			} `json:"message"`
		}
		if err := json.Unmarshal(msg.Data, &resp); err != nil || resp.Message == nil {
			continue
		}
		rawBytes, err := base64.StdEncoding.DecodeString(resp.Message.Data)
		if err != nil {
			continue
		}
		a.mu.Lock()
		if resp.Message.Seq > a.lastSeq {
			a.applyEventLocked(resp.Message.Seq, rawBytes)
			a.lastSeq = resp.Message.Seq
		}
		a.mu.Unlock()
	}
	return nil
}

func (a *Authority) publishEvent(ctx context.Context, evt map[string]any) (uint64, error) {
	evt["v"] = 1
	raw, err := json.Marshal(evt)
	if err != nil {
		return 0, err
	}
	ack, err := a.js.JS.Publish(a.paths.Events, raw, nats.Context(ctx))
	if err != nil {
		return 0, errors.Wrap("nats_unavailable", "publish JetStream event", err)
	}
	a.mu.Lock()
	if ack.Sequence > a.lastSeq {
		a.applyEventLocked(ack.Sequence, raw)
		a.lastSeq = ack.Sequence
	}
	a.mu.Unlock()
	return ack.Sequence, nil
}

func (a *Authority) applyEventLocked(seq uint64, raw []byte) {
	var evt map[string]any
	if json.Unmarshal(raw, &evt) != nil {
		return
	}
	kind, _ := evt["kind"].(string)
	cursor := natsutil.CursorFor(seq)

	switch kind {
	case "create":
		rBytes, _ := json.Marshal(evt["room"])
		var rm adapters.Room
		if json.Unmarshal(rBytes, &rm) == nil && rm.Name != "" {
			if rm.Refs == nil {
				rm.Refs = []string{}
			}
			a.rooms[rm.Name] = &roomEntry{
				room: rm,
				members: map[string]adapters.RoomMember{
					rm.Owner: {Address: rm.Owner, Status: "member", At: rm.CreatedAt},
				},
			}
		}
	case "update":
		name, _ := evt["name"].(string)
		ent := a.rooms[name]
		if ent == nil {
			return
		}
		if changes, ok := evt["changes"].(map[string]any); ok {
			if p, ok := changes["purpose"].(string); ok {
				ent.room.Purpose = p
			}
			if sub, has := changes["subject"]; has {
				if sub == nil {
					ent.room.Subject = nil
				} else if ss, ok := sub.(string); ok {
					ent.room.Subject = &ss
				}
			}
			if refsRaw, has := changes["refs"].([]any); has {
				refs := make([]string, 0, len(refsRaw))
				for _, r := range refsRaw {
					if rs, ok := r.(string); ok {
						refs = append(refs, rs)
					}
				}
				ent.room.Refs = refs
			}
		}
	case "members":
		name, _ := evt["name"].(string)
		ent := a.rooms[name]
		if ent == nil {
			return
		}
		if changes, ok := evt["changes"].([]any); ok {
			for _, item := range changes {
				pair, ok := item.([]any)
				if !ok || len(pair) < 2 {
					continue
				}
				addr, _ := pair[0].(string)
				st, _ := pair[1].(string)
				if addr != "" && st != "" {
					ent.members[addr] = adapters.RoomMember{Address: addr, Status: st}
				}
			}
		}
	case "archive":
		name, _ := evt["name"].(string)
		at, _ := evt["at"].(string)
		if ent := a.rooms[name]; ent != nil {
			ent.room.State = "archived"
			if at != "" {
				ent.room.ArchivedAt = &at
			}
		}
	case "binding":
		ep, _ := evt["endpoint"].(string)
		pr, _ := evt["principal"].(string)
		if ep != "" && pr != "" {
			a.bindings[ep] = pr
		}
	case "protocol":
		if refMap, ok := evt["ref"].(map[string]any); ok {
			if rev, ok := refMap["revision"].(string); ok {
				a.lastProtoID = rev
			}
		}
	case "post":
		eBytes, _ := json.Marshal(evt["envelope"])
		var env envelope.Envelope
		if json.Unmarshal(eBytes, &env) != nil {
			return
		}
		if env.Refs == nil {
			env.Refs = []string{}
		}
		if env.Via == nil {
			env.Via = []string{}
		}
		if _, dup := a.seenIDs[env.ID]; dup {
			return
		}
		a.seenIDs[env.ID] = struct{}{}
		row := storedRow{seq: seq, cursor: cursor, envelope: &env}
		a.outboxes[env.From] = append(a.outboxes[env.From], row)
		if tgts, ok := evt["targets"].([]any); ok {
			for _, t := range tgts {
				if ts, ok := t.(string); ok && ts != "" {
					a.inboxes[ts] = append(a.inboxes[ts], storedRow{seq: seq, cursor: cursor, envelope: env.Clone()})
				}
			}
		}
	}
}

func (a *Authority) checkReplayNonce(ctx context.Context, actor, op, nonce string) error {
	if nonce == "" {
		return nil
	}
	msgID := fmt.Sprintf("%s-%s-%s", a.paths.Namespace, op, nonce)
	subj := fmt.Sprintf("%s.nonces.%s", a.paths.Namespace, crypto.SHA256Hex([]byte(actor+"\x00"+msgID))[:24])
	ack, err := a.js.JS.Publish(subj, nil, nats.MsgId(msgID), nats.Context(ctx))
	if err == nil {
		if ack.Duplicate {
			return errors.New("operation_replayed", "duplicate NATS RPC nonce")
		}
		return nil
	}
	// Fallback local memory window if nonce stream missing in stripped test fixture
	a.mu.Lock()
	defer a.mu.Unlock()
	now := time.Now().UnixMilli()
	if exp, ok := a.nonces[msgID]; ok && exp > now {
		return errors.New("operation_replayed", "duplicate NATS RPC nonce")
	}
	a.nonces[msgID] = now + 90_000
	return nil
}

// Serve runs the RPC subscription loop until ctx cancels, then drains all in-flight RPCs gracefully.
func (a *Authority) Serve(ctx context.Context) error {
	defer a.Close()
	if err := a.Setup(ctx, a.opts.Provision); err != nil {
		return err
	}

	sub, err := a.js.Conn.Subscribe(a.paths.RPC+"*", func(msg *nats.Msg) {
		if a.draining.Load() {
			return
		}
		a.inFlight.Add(1)
		go func(m *nats.Msg) {
			defer a.inFlight.Done()
			a.handleRPCMsg(ctx, m)
		}(msg)
	})
	if err != nil {
		return errors.Wrap("nats_unavailable", "subscribe authority RPC "+a.paths.RPC+"*", err)
	}
	_ = a.js.Conn.Flush()
	if a.opts.OnReady != nil {
		a.opts.OnReady()
	}

	<-ctx.Done()
	_ = sub.Unsubscribe()
	return a.Drain(5 * time.Second)
}

// Drain stops accepting new RPCs and waits up to timeout for active RPCs (including protocol barriers) to finish.
func (a *Authority) Drain(timeout time.Duration) error {
	a.draining.Store(true)
	done := make(chan struct{})
	go func() {
		a.inFlight.Wait()
		close(done)
	}()
	select {
	case <-done:
		return nil
	case <-time.After(timeout):
		return errors.New("timeout", "authority drain timed out waiting for in-flight RPCs")
	}
}

func (a *Authority) handleRPCMsg(ctx context.Context, msg *nats.Msg) {
	if msg.Reply == "" {
		return
	}
	actorTok := strings.TrimPrefix(msg.Subject, a.paths.RPC)
	actor, okTok := natsutil.TokenAgent(actorTok)
	if !okTok {
		a.sendReply(msg.Reply, "", map[string]any{"v": 1, "error": map[string]any{"code": "bad_address", "message": "invalid actor token"}})
		return
	}

	var req struct {
		V           int            `json:"v"`
		Op          string         `json:"op"`
		Input       map[string]any `json:"input"`
		Nonce       string         `json:"nonce"`
		Endpoint    string         `json:"endpoint"`
		ResponseKey string         `json:"response_key"`
		Proof       map[string]any `json:"proof"`
	}
	if err := json.Unmarshal(msg.Data, &req); err != nil {
		a.sendReply(msg.Reply, "", map[string]any{"v": 1, "error": map[string]any{"code": "usage", "message": "malformed NATS RPC JSON"}})
		return
	}

	endpoint := actor
	if req.ResponseKey != "" {
		if err := crypto.ValidateCurvePublicKey(req.ResponseKey); err != nil {
			a.sendReply(msg.Reply, "", map[string]any{"v": 1, "error": map[string]any{"code": "bad_response_key", "message": "Invalid NATS session response key"}})
			return
		}
		if a.dir != nil && req.Proof != nil {
			ok, err := identity.VerifyBusOperation(ctx, a.dir, a.registry, actor, req.Endpoint, req.Op, map[string]any{
				"input":        req.Input,
				"reply":        msg.Reply,
				"response_key": req.ResponseKey,
			}, req.Proof)
			if err != nil || !ok {
				a.sendReply(msg.Reply, req.ResponseKey, map[string]any{"v": 1, "error": map[string]any{"code": "identity", "message": "NATS session proof verification failed"}})
				return
			}
		}
		if req.Endpoint != "" {
			endpoint = req.Endpoint
		}
	}

	if req.Op != "health" && req.Op != "history" && req.Op != "tail" && req.Op != "lookup" && req.Op != "list" && req.Op != "members" {
		if err := a.checkReplayNonce(ctx, actor, req.Op, req.Nonce); err != nil {
			be, _ := errors.AsBusError(err)
			a.sendReply(msg.Reply, req.ResponseKey, map[string]any{"v": 1, "error": map[string]any{"code": be.Code, "message": be.Message}})
			return
		}
	}

	if endpoint != actor {
		a.mu.RLock()
		owner := a.bindings[endpoint]
		a.mu.RUnlock()
		if owner != "" && owner != actor {
			a.sendReply(msg.Reply, req.ResponseKey, map[string]any{"v": 1, "error": map[string]any{"code": "identity", "message": "Session endpoint belongs to a different broker principal"}})
			return
		}
		if owner == "" {
			if _, bErr := a.publishEvent(ctx, map[string]any{
				"kind":      "binding",
				"endpoint":  endpoint,
				"principal": actor,
			}); bErr != nil {
				meta := errors.Classify(bErr)
				a.sendReply(msg.Reply, req.ResponseKey, map[string]any{"v": 1, "error": map[string]any{"code": meta.Code, "message": secrets.ScrubText(bErr.Error())}})
				return
			}
		}
	}

	res, err := a.dispatch(ctx, endpoint, req.Op, req.Input)
	if err != nil {
		meta := errors.Classify(err)
		code := meta.Code
		msgText := err.Error()
		if be, ok := errors.AsBusError(err); ok {
			code = be.Code
			msgText = be.Message
		}
		msgText = secrets.ScrubText(msgText)
		a.sendReply(msg.Reply, req.ResponseKey, map[string]any{
			"v": 1,
			"error": map[string]any{
				"code":    code,
				"message": msgText,
			},
		})
		return
	}
	a.sendReply(msg.Reply, req.ResponseKey, map[string]any{
		"v":      1,
		"result": res,
	})
}

func (a *Authority) sendReply(replySubj, responseKey string, payload map[string]any) {
	if a.js.Conn.IsClosed() {
		return
	}
	raw, err := json.Marshal(payload)
	if err != nil {
		return
	}
	if responseKey != "" {
		sealed, sealErr := crypto.CurveSeal(a.curve, raw, responseKey)
		if sealErr != nil {
			fallback, _ := json.Marshal(map[string]any{
				"v":     1,
				"error": map[string]any{"code": "bad_response_key", "message": "Invalid NATS session response key"},
			})
			_ = a.js.Conn.Publish(replySubj, fallback)
			return
		}
		envelope, _ := json.Marshal(map[string]any{
			"v":            1,
			"response_key": a.curvePub,
			"sealed":       base64.StdEncoding.EncodeToString(sealed),
		})
		_ = a.js.Conn.Publish(replySubj, envelope)
		return
	}
	_ = a.js.Conn.Publish(replySubj, raw)
}

func (a *Authority) dispatch(ctx context.Context, actor, op string, input map[string]any) (any, error) {
	if input == nil {
		input = map[string]any{}
	}
	switch op {
	case "health":
		return map[string]any{"ok": true, "namespace": a.paths.Namespace}, nil
	case "tail":
		a.mu.RLock()
		cur := natsutil.CursorFor(a.lastSeq)
		a.mu.RUnlock()
		return cur, nil
	case "history":
		return a.opHistory(actor, input)
	case "send":
		return a.opSend(ctx, actor, input)
	case "create":
		return a.opCreateRoom(ctx, actor, input)
	case "update":
		return a.opUpdateRoom(ctx, actor, input)
	case "invite":
		return a.opInvite(ctx, actor, input)
	case "join":
		return a.opJoin(ctx, actor, input)
	case "leave":
		return a.opLeave(ctx, actor, input)
	case "archive":
		return a.opArchive(ctx, actor, input)
	case "members":
		return a.opMembers(actor, input)
	case "lookup":
		return a.opLookup(actor, input)
	case "list":
		return a.opList(actor, input)
	case "protocol_barrier":
		return a.opProtocolBarrier(ctx)
	default:
		return nil, errors.New("usage", fmt.Sprintf("unknown authority RPC op %q", op))
	}
}

func (a *Authority) opProtocolBarrier(ctx context.Context) (any, error) {
	if a.protoRT == nil {
		return map[string]any{"ok": true}, nil
	}
	head, err := a.protoRT.Reload(ctx)
	if err != nil {
		return nil, err
	}
	a.mu.RLock()
	prev := a.lastProtoID
	a.mu.RUnlock()
	if head.Sequence > 0 && prev != head.Revision {
		_, err := a.publishEvent(ctx, map[string]any{
			"kind":     "protocol",
			"previous": prev,
			"ref": map[string]any{
				"id":       head.Bundle.ID,
				"sequence": head.Sequence,
				"revision": head.Revision,
				"digest":   head.Digest,
			},
		})
		if err != nil {
			return nil, err
		}
	}
	return map[string]any{
		"ok":       true,
		"revision": head.Revision,
		"sequence": head.Sequence,
	}, nil
}

func (a *Authority) opHistory(actor string, input map[string]any) (any, error) {
	if addr, ok := input["address"].(string); ok && addr != "" && addr != actor {
		return nil, errors.New("forbidden", "a connection can read only its own mailbox")
	}
	box, _ := input["box"].(string)
	since := uint64(0)
	if s, ok := input["since"].(string); ok && s != "" {
		n, ok := natsutil.ParseCursor(s)
		if !ok {
			return nil, errors.New("bad_cursor", "invalid history cursor")
		}
		since = n
	}
	limit := PageSize
	if lv, ok := input["limit"].(float64); ok && int(lv) > 0 && int(lv) < limit {
		limit = int(lv)
	}
	threadFilter, _ := input["thread"].(string)
	var roomFilter *string
	if r, has := input["room"]; has && r != nil {
		rs, _ := r.(string)
		roomFilter = &rs
	}

	a.mu.RLock()
	var rows []storedRow
	if box == "outbox" {
		rows = a.outboxes[actor]
	} else {
		rows = a.inboxes[actor]
	}
	chosen := make([]map[string]any, 0, limit+1)
	for _, r := range rows {
		if r.seq <= since {
			continue
		}
		if threadFilter != "" && r.envelope.Thread != threadFilter {
			continue
		}
		if roomFilter != nil && (r.envelope.Room == nil || *r.envelope.Room != *roomFilter) {
			continue
		}
		chosen = append(chosen, map[string]any{
			"cursor":   r.cursor,
			"envelope": r.envelope,
		})
		if len(chosen) > limit {
			break
		}
	}
	a.mu.RUnlock()

	more := len(chosen) > limit
	if more {
		chosen = chosen[:limit]
	}
	return map[string]any{"messages": chosen, "more": more}, nil
}

func (a *Authority) opSend(ctx context.Context, actor string, input map[string]any) (any, error) {
	envBytes, err := json.Marshal(input["envelope"])
	if err != nil {
		return nil, errors.New("invalid_envelope", "malformed envelope")
	}
	var env envelope.Envelope
	if err := json.Unmarshal(envBytes, &env); err != nil {
		return nil, errors.New("invalid_envelope", "malformed envelope JSON")
	}
	if env.Refs == nil {
		env.Refs = []string{}
	}
	if env.Via == nil {
		env.Via = []string{}
	}
	if err := envelope.Validate(&env); err != nil {
		return nil, err
	}
	if env.From != actor {
		return nil, errors.New("identity", fmt.Sprintf("connection is bound to %s, not %s", actor, env.From))
	}
	if hits := secrets.ScanFields(map[string]any{"subject": env.Subject, "body": env.Body}); len(hits) > 0 {
		return nil, errors.New("secret_detected", "message blocked: secret pattern "+hits[0].Rule)
	}
	if a.protoRT != nil {
		if _, err := a.protoRT.Accept(ctx, &env); err != nil {
			return nil, err
		}
	}

	system, _ := input["system"].(bool)
	var targets []string
	if recipsRaw, hasRecips := input["recipients"].([]any); hasRecips {
		targets = []string{}
		for _, r := range recipsRaw {
			if rs, ok := r.(string); ok && rs != "" {
				targets = append(targets, rs)
			}
		}
	} else {
		targets = []string{env.To}
	}

	a.mu.RLock()
	if env.Room != nil {
		ent := a.rooms[*env.Room]
		if ent == nil {
			a.mu.RUnlock()
			return nil, errors.New("no_room", "no room "+*env.Room)
		}
		if !system {
			if ent.room.State != "open" {
				a.mu.RUnlock()
				return nil, errors.New("room_archived", "the room is archived")
			}
			if ent.members[actor].Status != "member" {
				a.mu.RUnlock()
				return nil, errors.New("not_member", "sender is not a room member")
			}
		}
		for _, t := range targets {
			st := ent.members[t].Status
			isInvite := system && env.Marker == "INVITE" && st == "invited"
			if (env.To != ent.room.Name && t != env.To) || (st != "member" && !isInvite) {
				a.mu.RUnlock()
				return nil, errors.New("not_member", "a recipient is not eligible for this room")
			}
		}
	}
	_, duplicate := a.seenIDs[env.ID]
	a.mu.RUnlock()

	if !duplicate {
		if !slices.Contains(env.Via, "nats") {
			env.Via = append(env.Via, "nats")
		}
		if _, err := a.publishEvent(ctx, map[string]any{
			"kind":     "post",
			"envelope": &env,
			"targets":  targets,
		}); err != nil {
			return nil, err
		}
		a.mu.RLock()
		wakeSet := map[string]struct{}{}
		for _, t := range targets {
			w := t
			if p, ok := a.bindings[t]; ok && p != "" {
				w = p
			}
			wakeSet[w] = struct{}{}
		}
		a.mu.RUnlock()
		for w := range wakeSet {
			_ = a.js.Conn.Publish(a.paths.Wake+natsutil.AgentToken(w), []byte(env.ID))
		}
		_ = a.js.Conn.Flush()
	}

	return adapters.SendReceipt{
		Adapter:   "nats",
		ID:        env.ID,
		Ref:       fmt.Sprintf("nats:%s/%s", a.paths.Namespace, env.ID),
		Duplicate: duplicate,
		Delivered: targets,
	}, nil
}

func (a *Authority) opCreateRoom(ctx context.Context, actor string, input map[string]any) (any, error) {
	name, _ := input["name"].(string)
	if !envelope.RoomRe.MatchString(name) {
		return nil, errors.New("bad_room_name", "invalid room name "+name)
	}
	var refs []string
	if rawRefs, ok := input["refs"].([]any); ok {
		for _, r := range rawRefs {
			if rs, ok := r.(string); ok {
				refs = append(refs, rs)
			}
		}
	}
	cleanRefs, err := envelope.ValidateRefs(refs)
	if err != nil {
		return nil, errors.New("bad_room_refs", "refs must be a list of links with no whitespace")
	}

	a.mu.RLock()
	ex := a.rooms[name]
	a.mu.RUnlock()
	if ex != nil {
		return adapters.CreateRoomResult{Room: ex.room, Created: false}, nil
	}

	purpose, _ := input["purpose"].(string)
	var subject *string
	if s, ok := input["subject"].(string); ok && s != "" {
		subject = &s
	}
	priv, _ := input["private"].(bool)
	nowISO := time.Now().UTC().Format("2006-01-02T15:04:05.000Z")
	rm := adapters.Room{
		ID:        name,
		Name:      name,
		Purpose:   purpose,
		Subject:   subject,
		Private:   priv,
		Owner:     actor,
		State:     "open",
		CreatedAt: nowISO,
		Address:   fmt.Sprintf("nats:%s/%s", a.paths.Namespace, name),
		Refs:      cleanRefs,
	}
	if _, err := a.publishEvent(ctx, map[string]any{
		"kind": "create",
		"room": rm,
	}); err != nil {
		return nil, err
	}
	return adapters.CreateRoomResult{Room: rm, Created: true}, nil
}

func (a *Authority) isAdmin(actor string) bool {
	_, ok := a.admins[actor]
	return ok
}

func (a *Authority) opUpdateRoom(ctx context.Context, actor string, input map[string]any) (any, error) {
	name, _ := input["name"].(string)
	a.mu.RLock()
	ent := a.rooms[name]
	a.mu.RUnlock()
	if ent == nil {
		return nil, errors.New("no_room", "no room "+name)
	}
	if ent.room.State != "open" {
		return nil, errors.New("room_archived", "the room is archived")
	}
	if ent.room.Owner != actor && !a.isAdmin(actor) {
		return nil, errors.New("forbidden", "only the owner or an admin may update "+name)
	}

	changes := map[string]any{}
	if p, has := input["purpose"]; has {
		changes["purpose"] = p
	}
	if s, has := input["subject"]; has {
		changes["subject"] = s
	}
	if rRaw, has := input["refs"].([]any); has {
		refs := make([]string, 0, len(rRaw))
		for _, r := range rRaw {
			if rs, ok := r.(string); ok {
				refs = append(refs, rs)
			}
		}
		cleanRefs, err := envelope.ValidateRefs(refs)
		if err != nil {
			return nil, errors.New("bad_room_refs", "refs must be a list of links with no whitespace")
		}
		changes["refs"] = cleanRefs
	}
	if _, err := a.publishEvent(ctx, map[string]any{
		"kind":    "update",
		"name":    name,
		"changes": changes,
	}); err != nil {
		return nil, err
	}
	a.mu.RLock()
	updated := a.rooms[name].room
	a.mu.RUnlock()
	return updated, nil
}

func (a *Authority) opInvite(ctx context.Context, actor string, input map[string]any) (any, error) {
	name, _ := input["name"].(string)
	a.mu.RLock()
	ent := a.rooms[name]
	if ent == nil {
		a.mu.RUnlock()
		return nil, errors.New("no_room", "no room "+name)
	}
	if ent.room.State != "open" {
		a.mu.RUnlock()
		return nil, errors.New("room_archived", "the room is archived")
	}
	if ent.members[actor].Status != "member" {
		a.mu.RUnlock()
		return nil, errors.New("not_member", actor+" is not a member of "+name)
	}
	var addrs []string
	if arr, ok := input["addresses"].([]any); ok {
		for _, v := range arr {
			if s, ok := v.(string); ok && s != "" {
				addrs = append(addrs, s)
			}
		}
	}
	var outcomes []adapters.InviteOutcome
	var changes [][]string
	for _, addr := range addrs {
		st := ent.members[addr].Status
		if st == "member" || st == "invited" {
			outcomes = append(outcomes, adapters.InviteOutcome{Address: addr, Status: "already_" + st})
			continue
		}
		outcomes = append(outcomes, adapters.InviteOutcome{Address: addr, Status: "invited"})
		changes = append(changes, []string{addr, "invited"})
	}
	a.mu.RUnlock()

	if len(changes) > 0 {
		if _, err := a.publishEvent(ctx, map[string]any{
			"kind":    "members",
			"name":    name,
			"changes": changes,
		}); err != nil {
			return nil, err
		}
	}
	return outcomes, nil
}

func (a *Authority) opJoin(ctx context.Context, actor string, input map[string]any) (any, error) {
	name, _ := input["name"].(string)
	a.mu.RLock()
	ent := a.rooms[name]
	if ent == nil {
		a.mu.RUnlock()
		return nil, errors.New("no_room", "no room "+name)
	}
	if ent.room.State != "open" {
		a.mu.RUnlock()
		return nil, errors.New("room_archived", "the room is archived")
	}
	st := ent.members[actor].Status
	priv := ent.room.Private
	rm := ent.room
	a.mu.RUnlock()

	if st != "member" {
		if st != "invited" && priv {
			return nil, errors.New("not_invited", name+" is private")
		}
		if _, err := a.publishEvent(ctx, map[string]any{
			"kind":    "members",
			"name":    name,
			"changes": [][]string{{actor, "member"}},
		}); err != nil {
			return nil, err
		}
	}
	return rm, nil
}

func (a *Authority) opLeave(ctx context.Context, actor string, input map[string]any) (any, error) {
	name, _ := input["name"].(string)
	a.mu.RLock()
	ent := a.rooms[name]
	if ent == nil {
		a.mu.RUnlock()
		return nil, errors.New("no_room", "no room "+name)
	}
	st := ent.members[actor].Status
	rm := ent.room
	a.mu.RUnlock()

	if st == "member" {
		if _, err := a.publishEvent(ctx, map[string]any{
			"kind":    "members",
			"name":    name,
			"changes": [][]string{{actor, "left"}},
		}); err != nil {
			return nil, err
		}
	}
	return rm, nil
}

func (a *Authority) opArchive(ctx context.Context, actor string, input map[string]any) (any, error) {
	name, _ := input["name"].(string)
	a.mu.RLock()
	ent := a.rooms[name]
	if ent == nil {
		a.mu.RUnlock()
		return nil, errors.New("no_room", "no room "+name)
	}
	if ent.room.Owner != actor && !a.isAdmin(actor) {
		a.mu.RUnlock()
		return nil, errors.New("forbidden", "only owner or admin may archive "+name)
	}
	state := ent.room.State
	rm := ent.room
	a.mu.RUnlock()

	if state == "open" {
		nowISO := time.Now().UTC().Format("2006-01-02T15:04:05.000Z")
		if _, err := a.publishEvent(ctx, map[string]any{
			"kind": "archive",
			"name": name,
			"at":   nowISO,
		}); err != nil {
			return nil, err
		}
		a.mu.RLock()
		rm = a.rooms[name].room
		a.mu.RUnlock()
	}
	return rm, nil
}

func (a *Authority) opMembers(actor string, input map[string]any) (any, error) {
	name, _ := input["name"].(string)
	a.mu.RLock()
	defer a.mu.RUnlock()
	ent := a.rooms[name]
	if ent == nil {
		return nil, errors.New("no_room", "no room "+name)
	}
	out := make([]adapters.RoomMember, 0, len(ent.members))
	for _, m := range ent.members {
		out = append(out, m)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Address < out[j].Address })
	return out, nil
}

func (a *Authority) opLookup(actor string, input map[string]any) (any, error) {
	name, _ := input["name"].(string)
	a.mu.RLock()
	defer a.mu.RUnlock()
	ent := a.rooms[name]
	if ent == nil {
		return nil, nil
	}
	st := ent.members[actor].Status
	if ent.room.Private && st != "member" && st != "invited" && !a.isAdmin(actor) {
		return nil, nil
	}
	return ent.room, nil
}

func (a *Authority) opList(actor string, input map[string]any) (any, error) {
	want, _ := input["state"].(string)
	a.mu.RLock()
	defer a.mu.RUnlock()
	out := []adapters.Room{}
	for _, ent := range a.rooms {
		if want != "" && ent.room.State != want {
			continue
		}
		st := ent.members[actor].Status
		if ent.room.Private && st != "member" && st != "invited" && !a.isAdmin(actor) {
			continue
		}
		out = append(out, ent.room)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Name < out[j].Name })
	return out, nil
}
