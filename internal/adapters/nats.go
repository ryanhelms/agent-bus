package adapters

import (
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/nats-io/nats.go"
	"github.com/nats-io/nkeys"

	"github.com/ryanhelms/agent-bus/internal/crypto"
	"github.com/ryanhelms/agent-bus/internal/envelope"
	"github.com/ryanhelms/agent-bus/internal/errors"
	"github.com/ryanhelms/agent-bus/internal/identity"
	"github.com/ryanhelms/agent-bus/internal/natsutil"
	"github.com/ryanhelms/agent-bus/internal/secrets"
)

const NatsDefaultMaxSize = 256 * 1024

// NatsOptions parameterizes NewNatsAdapter.
type NatsOptions struct {
	Name                     string
	Agent                    string
	Principal                string
	Config                   natsutil.ClientConfig
	Identity                 *identity.Session
	Env                      map[string]string
	MaxSize                  int
	PollMS                   int
	Pool                     *natsutil.ConnectionPool
	EnrollmentCredentialsDir string
}

// NatsAdapter implements NATS RPC client + Curve xkv1 sealed session exchanges + wake subscriptions.
type NatsAdapter struct {
	name           string
	agent          string
	principal      string
	cfg            natsutil.ClientConfig
	paths          natsutil.NamespaceSubjects
	ident          *identity.Session
	env            map[string]string
	maxSize        int
	timeout        time.Duration
	pollDur        time.Duration
	pool           *natsutil.ConnectionPool
	enrollCredsDir string

	mu       sync.Mutex
	protoRef func(context.Context) (*envelope.ProtocolRef, error)
	js       *natsutil.JSClient
	release  func()
	closed   bool
}

// SetProtocolRef registers a callback that stamps active protocol references on NATS room RPCs.
func (n *NatsAdapter) SetProtocolRef(fn func(context.Context) (*envelope.ProtocolRef, error)) {
	n.mu.Lock()
	n.protoRef = fn
	n.mu.Unlock()
}

// NewNatsAdapter initializes a NatsAdapter for a given agent/session and NATS config.
func NewNatsAdapter(opts NatsOptions) (*NatsAdapter, error) {
	name := opts.Name
	if name == "" {
		name = "nats"
	}
	principal := opts.Principal
	if principal == "" {
		principal = opts.Agent
	}
	ns := opts.Config.Namespace
	if ns == "" {
		ns = natsutil.DefaultNamespace
	}
	paths, err := natsutil.Subjects(ns)
	if err != nil {
		return nil, err
	}
	maxSz := opts.MaxSize
	if maxSz <= 0 {
		maxSz = NatsDefaultMaxSize
	}
	to := 5 * time.Second
	if opts.Config.TimeoutMS > 0 {
		to = time.Duration(opts.Config.TimeoutMS) * time.Millisecond
	}
	poll := 1500 * time.Millisecond
	if opts.PollMS > 0 {
		poll = time.Duration(opts.PollMS) * time.Millisecond
	}
	return &NatsAdapter{
		name:           name,
		agent:          opts.Agent,
		principal:      principal,
		cfg:            opts.Config,
		paths:          paths,
		ident:          opts.Identity,
		env:            opts.Env,
		maxSize:        maxSz,
		timeout:        to,
		pollDur:        poll,
		pool:           opts.Pool,
		enrollCredsDir: opts.EnrollmentCredentialsDir,
	}, nil
}

func (n *NatsAdapter) Name() string      { return n.name }
func (n *NatsAdapter) Type() string      { return "nats" }
func (n *NatsAdapter) Agent() string     { return n.agent }
func (n *NatsAdapter) Principal() string { return n.principal }
func (n *NatsAdapter) Capabilities() Capabilities {
	return Capabilities{
		Send:         true,
		Receive:      true,
		Threads:      true,
		Attachments:  true,
		History:      true,
		Rooms:        true,
		PrivateRooms: true,
		Invite:       true,
		Archive:      true,
		Wake:         true,
		MaxSize:      n.maxSize,
	}
}

func (n *NatsAdapter) CredentialSpec() []CredentialSpec {
	uEnv := n.cfg.UserEnv
	if uEnv == "" {
		uEnv = "AGENT_BUS_NATS_USER"
	}
	pEnv := n.cfg.PasswordEnv
	if pEnv == "" {
		pEnv = "AGENT_BUS_NATS_PASSWORD"
	}
	return []CredentialSpec{
		{Name: "AGENT_BUS_NATS_USER", Kind: "key", Env: uEnv, Required: false, Scope: "per-agent", Description: "the NATS login restricted to this agent's subjects"},
		{Name: "AGENT_BUS_NATS_PASSWORD", Kind: "secret", Env: pEnv, Required: false, Scope: "per-agent", Description: "the secret for this agent's scoped NATS login"},
	}
}

func (n *NatsAdapter) Mint(agent, _ string, _ func(string) string) (*IssueResult, error) {
	dir := strings.TrimSpace(n.enrollCredsDir)
	if dir == "" {
		servers := n.cfg.Servers
		if len(servers) == 0 {
			servers = []string{"nats://127.0.0.1:4222"}
		}
		allLoopback := true
		for _, rawURL := range servers {
			u, err := url.Parse(rawURL)
			if err != nil {
				allLoopback = false
				break
			}
			h := u.Hostname()
			if h != "localhost" && h != "127.0.0.1" && h != "::1" {
				allLoopback = false
				break
			}
		}
		hasAuthCfg := n.cfg.TokenEnv != "" || n.cfg.UserEnv != "" || n.cfg.PasswordEnv != "" ||
			n.cfg.CredsFile != "" || n.cfg.TLS != nil ||
			n.env["AGENT_BUS_NATS_USER"] != "" || n.env["AGENT_BUS_NATS_PASSWORD"] != ""
		if allLoopback && !hasAuthCfg {
			return &IssueResult{Credentials: map[string]string{}}, nil
		}
		return nil, errors.New("credential_missing", "configure a directory of operator-provisioned per-agent NATS credentials before enrolling this agent")
	}

	credFile := filepath.Join(dir, natsutil.AgentToken(agent)+".json")
	rawBytes, err := os.ReadFile(credFile)
	if err != nil {
		return nil, errors.Wrap("credential_missing", fmt.Sprintf("missing provisioned NATS credentials for %s at %s", agent, credFile), err)
	}
	var parsed map[string]any
	if err := json.Unmarshal(rawBytes, &parsed); err != nil {
		return nil, errors.Wrap("bad_config", "decode provisioned NATS credential file "+credFile, err)
	}
	creds := map[string]string{}
	if uVal, ok := parsed["user"].(string); ok && uVal != "" {
		creds["AGENT_BUS_NATS_USER"] = uVal
	}
	if pVal, ok := parsed["password"].(string); ok && pVal != "" {
		secrets.RegisterSecret(pVal)
		creds["AGENT_BUS_NATS_PASSWORD"] = pVal
	}
	if len(creds) == 0 {
		return nil, errors.New("credential_missing", "provisioned NATS credential file is missing credentials at "+credFile)
	}
	return &IssueResult{Credentials: creds}, nil
}

func (n *NatsAdapter) Issue(agent, role string, lookup func(string) string) (*IssueResult, error) {
	creds := map[string]string{}
	if lookup != nil {
		for _, k := range []string{"AGENT_BUS_NATS_USER", "AGENT_BUS_NATS_PASSWORD", "NATS_USER", "NATS_PASSWORD", "NATS_CREDS"} {
			if v := lookup(k); v != "" {
				creds[k] = v
			}
		}
	}
	return &IssueResult{
		Credentials: creds,
		Config: map[string]any{
			"type":      "nats",
			"servers":   n.cfg.Servers,
			"namespace": n.paths.Namespace,
		},
	}, nil
}

func (n *NatsAdapter) OnEnroll(_ string, cfg map[string]any) (map[string]any, error) {
	if cfg == nil {
		return map[string]any{"type": "nats"}, nil
	}
	return cfg, nil
}

func (n *NatsAdapter) Revoke(agent string) (*RevokeGuidance, error) {
	return &RevokeGuidance{
		Rotate: []string{"AGENT_BUS_NATS_PASSWORD"},
		Notes:  []string{"NATS: remove login/grants for " + agent + " from broker configuration and reload nats-server."},
	}, nil
}

func (n *NatsAdapter) connect(ctx context.Context) (*natsutil.JSClient, error) {
	n.mu.Lock()
	if n.closed {
		n.mu.Unlock()
		return nil, errors.New("nats_unavailable", "adapter is closed")
	}
	if n.js != nil && n.js.Conn != nil && !n.js.Conn.IsClosed() {
		js := n.js
		n.mu.Unlock()
		return js, nil
	}
	n.mu.Unlock()

	var client *natsutil.JSClient
	var rel func()
	var err error
	if n.pool != nil {
		client, rel, err = n.pool.Acquire(ctx, n.cfg, n.env)
	} else {
		client, err = natsutil.OpenJetStream(ctx, n.cfg, n.env)
		if client != nil {
			rel = client.Close
		}
	}
	if err != nil {
		return nil, errors.Wrap("nats_unavailable", "connect to NATS", err)
	}

	n.mu.Lock()
	defer n.mu.Unlock()
	if n.closed {
		if rel != nil {
			rel()
		}
		return nil, errors.New("nats_unavailable", "adapter is closed")
	}
	n.js = client
	n.release = rel
	return client, nil
}

func (n *NatsAdapter) Close() error {
	n.mu.Lock()
	n.closed = true
	rel := n.release
	n.js = nil
	n.release = nil
	n.mu.Unlock()
	if rel != nil {
		rel()
	}
	return nil
}

func randomHex16() string {
	var b [16]byte
	_, _ = rand.Read(b[:])
	return hex.EncodeToString(b[:])
}

// RPC invokes a NATS authority operation cleanly using nc.RTT() liveness probe and optional Curve sealing.
func (n *NatsAdapter) RPC(ctx context.Context, op string, input any) (json.RawMessage, error) {
	if n.agent == "" {
		return nil, errors.New("no_agent", "a NATS agent identity is required")
	}
	client, err := n.connect(ctx)
	if err != nil {
		return nil, err
	}
	nc := client.Conn

	rpcCtx, cancel := context.WithTimeout(ctx, n.timeout)
	defer cancel()

	// Core NATS liveness check prior to mutating/request RPC.
	for {
		if _, err := nc.RTT(); err == nil {
			break
		}
		if nc.IsClosed() || rpcCtx.Err() != nil {
			if nc.IsClosed() {
				n.mu.Lock()
				n.js = nil
				n.mu.Unlock()
			}
			return nil, errors.New("nats_unavailable", "NATS connection is unavailable")
		}
		select {
		case <-rpcCtx.Done():
			return nil, errors.New("nats_unavailable", "NATS authority timed out on RTT")
		case <-time.After(50 * time.Millisecond):
		}
	}

	n.mu.Lock()
	protoFn := n.protoRef
	n.mu.Unlock()

	var inputAny any = input
	if protoFn != nil && (op == "create" || op == "update" || op == "invite" || op == "join" || op == "leave" || op == "archive") {
		ref, rErr := protoFn(rpcCtx)
		if rErr != nil {
			return nil, rErr
		}
		if ref != nil {
			m := map[string]any{}
			if b, mErr := json.Marshal(input); mErr == nil {
				_ = json.Unmarshal(b, &m)
			}
			m["protocol"] = ref
			inputAny = m
		}
	}

	addrTok := natsutil.AgentToken(n.principal)
	replySubj := n.paths.Reply + addrTok + "." + randomHex16()
	nonce := randomHex16()

	wire := map[string]any{
		"v":     1,
		"op":    op,
		"input": inputAny,
		"nonce": nonce,
	}

	var curveKP nkeys.KeyPair
	if n.ident != nil {
		curveKP, err = crypto.NewCurveKeyPair()
		if err != nil {
			return nil, err
		}
		defer curveKP.Wipe()
		respPub, _ := curveKP.PublicKey()
		proof, err := n.ident.SignBusOperation(n.principal, n.agent, op, map[string]any{
			"input":        inputAny,
			"reply":        replySubj,
			"response_key": respPub,
		})
		if err != nil {
			return nil, err
		}
		wire["endpoint"] = n.agent
		wire["response_key"] = respPub
		wire["proof"] = proof
	}

	wireBytes, err := json.Marshal(wire)
	if err != nil {
		return nil, err
	}

	sub, err := nc.SubscribeSync(replySubj)
	if err != nil {
		return nil, errors.Wrap("nats_unavailable", "subscribe RPC reply", err)
	}
	defer func() { _ = sub.Unsubscribe() }()
	_ = sub.AutoUnsubscribe(1)

	if err := nc.PublishRequest(n.paths.RPC+addrTok, replySubj, wireBytes); err != nil {
		return nil, errors.Wrap("nats_unavailable", "publish NATS RPC", err)
	}
	_ = nc.Flush()

	msg, err := sub.NextMsgWithContext(rpcCtx)
	if err != nil {
		return nil, errors.New("nats_unavailable", "NATS authority did not answer this agent")
	}
	if len(msg.Data) == 0 {
		return nil, errors.New("nats_unavailable", "NATS authority returned empty reply")
	}

	var envelopeResp struct {
		V           int             `json:"v"`
		ResponseKey string          `json:"response_key"`
		Sealed      string          `json:"sealed"`
		Result      json.RawMessage `json:"result"`
		Error       *struct {
			Code    string `json:"code"`
			Message string `json:"message"`
		} `json:"error"`
	}
	if err := json.Unmarshal(msg.Data, &envelopeResp); err != nil {
		return nil, errors.New("bad_response", "NATS authority returned malformed JSON")
	}

	if curveKP != nil {
		if envelopeResp.Sealed != "" {
			sealedRaw, err := base64.StdEncoding.DecodeString(envelopeResp.Sealed)
			if err != nil {
				return nil, errors.New("bad_response", "NATS session response invalid base64")
			}
			clear, err := crypto.CurveOpen(curveKP, sealedRaw, envelopeResp.ResponseKey)
			if err != nil {
				return nil, errors.New("bad_response", "NATS session response failed authentication")
			}
			envelopeResp = struct {
				V           int             `json:"v"`
				ResponseKey string          `json:"response_key"`
				Sealed      string          `json:"sealed"`
				Result      json.RawMessage `json:"result"`
				Error       *struct {
					Code    string `json:"code"`
					Message string `json:"message"`
				} `json:"error"`
			}{}
			if err := json.Unmarshal(clear, &envelopeResp); err != nil {
				return nil, errors.New("bad_response", "NATS authority returned malformed sealed JSON")
			}
		} else if envelopeResp.Error == nil {
			return nil, errors.New("bad_response", "Expected a sealed NATS session reply")
		}
	}

	if envelopeResp.V != 1 {
		return nil, errors.New("bad_response", "unsupported NATS authority response")
	}
	if envelopeResp.Error != nil {
		return nil, errors.New(envelopeResp.Error.Code, envelopeResp.Error.Message)
	}
	return envelopeResp.Result, nil
}

func (n *NatsAdapter) Health(ctx context.Context) (map[string]any, error) {
	started := time.Now()
	if _, err := n.RPC(ctx, "health", map[string]any{}); err != nil {
		return map[string]any{"ok": false, "type": "nats", "error": err.Error()}, err
	}
	return map[string]any{"ok": true, "type": "nats", "ms": time.Since(started).Milliseconds()}, nil
}

func (n *NatsAdapter) Send(ctx context.Context, env *envelope.Envelope, opts SendOptions) (*SendReceipt, error) {
	if err := envelope.Validate(env); err != nil {
		return nil, err
	}
	if envelope.BodyBytes(env.Body) > n.maxSize {
		return nil, errors.New("too_large", "body exceeds NATS adapter max_size")
	}
	targets := opts.Recipients
	if targets == nil {
		targets = []string{env.To}
	}
	raw, err := n.RPC(ctx, "send", map[string]any{
		"envelope":   env,
		"recipients": targets,
		"system":     opts.System,
	})
	if err != nil {
		return nil, err
	}
	var receipt SendReceipt
	if err := json.Unmarshal(raw, &receipt); err != nil {
		return nil, errors.Wrap("bad_response", "decode send receipt", err)
	}
	if receipt.Adapter == "" {
		receipt.Adapter = n.name
	}
	return &receipt, nil
}

func (n *NatsAdapter) History(ctx context.Context, filter HistoryFilter) ([]InboundMessage, error) {
	const pageSize = 200
	limit := filter.Limit
	if limit <= 0 {
		limit = 100000
	}
	cursor := filter.Since
	var out []InboundMessage

	for len(out) < limit {
		pageLim := pageSize
		if limit-len(out) < pageLim {
			pageLim = limit - len(out)
		}
		req := map[string]any{"limit": pageLim}
		if filter.Address != "" {
			req["address"] = filter.Address
		}
		if filter.Box != "" {
			req["box"] = filter.Box
		}
		if filter.Thread != "" {
			req["thread"] = filter.Thread
		}
		if filter.Room != nil {
			req["room"] = *filter.Room
		}
		if cursor != "" {
			req["since"] = cursor
		}

		raw, err := n.RPC(ctx, "history", req)
		if err != nil {
			return nil, err
		}
		var page struct {
			Messages []struct {
				Cursor   string             `json:"cursor"`
				Envelope *envelope.Envelope `json:"envelope"`
			} `json:"messages"`
			More bool `json:"more"`
		}
		if err := json.Unmarshal(raw, &page); err != nil {
			return nil, errors.Wrap("bad_response", "decode history page", err)
		}
		for _, m := range page.Messages {
			if m.Envelope != nil {
				if m.Envelope.Refs == nil {
					m.Envelope.Refs = []string{}
				}
				if m.Envelope.Via == nil {
					m.Envelope.Via = []string{}
				}
			}
			out = append(out, InboundMessage{
				Adapter:  n.name,
				Cursor:   m.Cursor,
				Envelope: m.Envelope,
			})
			cursor = m.Cursor
		}
		if !page.More || len(page.Messages) == 0 {
			break
		}
	}
	return out, nil
}

func (n *NatsAdapter) Subscribe(ctx context.Context, filter HistoryFilter, onMsg func(InboundMessage)) (func(), error) {
	since := filter.Since
	if since == "" {
		raw, err := n.RPC(ctx, "tail", map[string]any{})
		if err == nil {
			var s string
			if json.Unmarshal(raw, &s) == nil {
				since = s
			}
		}
	}
	client, err := n.connect(ctx)
	if err != nil {
		return nil, err
	}

	wakeCh := make(chan struct{}, 1)
	sub, err := client.Conn.Subscribe(n.paths.Wake+natsutil.AgentToken(n.principal), func(_ *nats.Msg) {
		select {
		case wakeCh <- struct{}{}:
		default:
		}
	})
	if err != nil {
		return nil, err
	}

	stopCh := make(chan struct{})
	var closeOnce sync.Once
	var cursorMu sync.Mutex
	cursor := since

	drain := func() {
		cursorMu.Lock()
		cur := cursor
		cursorMu.Unlock()

		f := filter
		f.Since = cur
		rows, err := n.History(ctx, f)
		if err != nil {
			return
		}
		for _, r := range rows {
			cursorMu.Lock()
			if r.Cursor > cursor {
				cursor = r.Cursor
			}
			cursorMu.Unlock()
			if onMsg != nil {
				onMsg(r)
			}
		}
	}

	go func() {
		drain()
		ticker := time.NewTicker(n.pollDur)
		defer ticker.Stop()
		for {
			select {
			case <-stopCh:
				return
			case <-ctx.Done():
				return
			case <-wakeCh:
				drain()
			case <-ticker.C:
				drain()
			}
		}
	}()

	return func() {
		closeOnce.Do(func() {
			close(stopCh)
			_ = sub.Unsubscribe()
		})
	}, nil
}

func (n *NatsAdapter) CreateRoom(ctx context.Context, in CreateRoomInput) (*CreateRoomResult, error) {
	raw, err := n.RPC(ctx, "create", in)
	if err != nil {
		return nil, err
	}
	var res CreateRoomResult
	if err := json.Unmarshal(raw, &res); err != nil {
		return nil, err
	}
	return &res, nil
}

func (n *NatsAdapter) UpdateRoom(ctx context.Context, in UpdateRoomInput) (*Room, error) {
	raw, err := n.RPC(ctx, "update", in)
	if err != nil {
		return nil, err
	}
	var rm Room
	if err := json.Unmarshal(raw, &rm); err != nil {
		return nil, err
	}
	return &rm, nil
}

func (n *NatsAdapter) Invite(ctx context.Context, room string, addresses []string) ([]InviteOutcome, error) {
	raw, err := n.RPC(ctx, "invite", map[string]any{"name": room, "addresses": addresses})
	if err != nil {
		return nil, err
	}
	var out []InviteOutcome
	if err := json.Unmarshal(raw, &out); err != nil {
		return nil, err
	}
	return out, nil
}

func (n *NatsAdapter) Join(ctx context.Context, room string) (*Room, error) {
	raw, err := n.RPC(ctx, "join", map[string]any{"name": room})
	if err != nil {
		return nil, err
	}
	var rm Room
	if err := json.Unmarshal(raw, &rm); err != nil {
		return nil, err
	}
	return &rm, nil
}

func (n *NatsAdapter) Leave(ctx context.Context, room string) (*Room, error) {
	raw, err := n.RPC(ctx, "leave", map[string]any{"name": room})
	if err != nil {
		return nil, err
	}
	var rm Room
	if err := json.Unmarshal(raw, &rm); err != nil {
		return nil, err
	}
	return &rm, nil
}

func (n *NatsAdapter) ArchiveRoom(ctx context.Context, room string) (*Room, error) {
	raw, err := n.RPC(ctx, "archive", map[string]any{"name": room})
	if err != nil {
		return nil, err
	}
	var rm Room
	if err := json.Unmarshal(raw, &rm); err != nil {
		return nil, err
	}
	return &rm, nil
}

func (n *NatsAdapter) Members(ctx context.Context, room string) ([]RoomMember, error) {
	raw, err := n.RPC(ctx, "members", map[string]any{"name": room})
	if err != nil {
		return nil, err
	}
	var out []RoomMember
	if err := json.Unmarshal(raw, &out); err != nil {
		return nil, err
	}
	return out, nil
}

func (n *NatsAdapter) VisibleRoom(ctx context.Context, room string) (*Room, error) {
	raw, err := n.RPC(ctx, "lookup", map[string]any{"name": room})
	if err != nil {
		return nil, err
	}
	if strings.TrimSpace(string(raw)) == "null" {
		return nil, nil
	}
	var rm Room
	if err := json.Unmarshal(raw, &rm); err != nil {
		return nil, err
	}
	return &rm, nil
}

func (n *NatsAdapter) ListRooms(ctx context.Context, stateFilter ...string) ([]Room, error) {
	req := map[string]any{}
	if len(stateFilter) > 0 && stateFilter[0] != "" {
		req["state"] = stateFilter[0]
	}
	raw, err := n.RPC(ctx, "list", req)
	if err != nil {
		return nil, err
	}
	var out []Room
	if err := json.Unmarshal(raw, &out); err != nil {
		return nil, err
	}
	return out, nil
}

// ProtocolBarrier invokes the synchronous authority protocol reload barrier RPC.
func (n *NatsAdapter) ProtocolBarrier(ctx context.Context, previous, next, staged any) (map[string]any, error) {
	raw, err := n.RPC(ctx, "protocol_barrier", map[string]any{
		"previous": previous,
		"next":     next,
		"staged":   staged,
	})
	if err != nil {
		return nil, err
	}
	var res map[string]any
	if err := json.Unmarshal(raw, &res); err != nil {
		return nil, err
	}
	return res, nil
}
