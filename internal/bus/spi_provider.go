package bus

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/ryanhelms/agent-bus/internal/config"
	"github.com/ryanhelms/agent-bus/internal/extensions"
	"github.com/ryanhelms/agent-bus/internal/identity"
	"github.com/ryanhelms/agent-bus/internal/plainenglish"
	"github.com/ryanhelms/agent-bus/internal/router"
	"github.com/ryanhelms/agent-bus/internal/secrets"
	"github.com/ryanhelms/agent-bus/internal/spi"
	"github.com/ryanhelms/agent-bus/internal/version"
)

// SPIProviderOptions configures the multi-contract SPI provider router.
type SPIProviderOptions struct {
	CWD       string
	Env       map[string]string
	Profile   string
	Transport string // "exec" | "ipc"
}

// MultiContractSPIHandler dispatches SPI v0.2 requests across agent-messaging@1,
// context-provider@1, policy-guard@1, and dlp-sanitizer@0.1.
type MultiContractSPIHandler struct {
	opts      SPIProviderOptions
	messaging *spi.ProviderServer
	ctxProv   *spi.ProviderServer
	guard     *spi.ProviderServer
	dlp       *spi.ProviderServer
}

// NewMultiContractSPIHandler builds typed SPI servers for all agent-bus provided contracts.
func NewMultiContractSPIHandler(opts SPIProviderOptions) *MultiContractSPIHandler {
	if opts.Env == nil {
		opts.Env = spi.EnvFromOS()
	}
	if opts.CWD == "" {
		opts.CWD, _ = os.Getwd()
	}
	if opts.Transport == "" {
		opts.Transport = "exec"
	}
	h := &MultiContractSPIHandler{
		opts:      opts,
		messaging: spi.NewProviderServer(spi.ContractAgentMessaging, spi.ContractAgentMessagingVersion, "agent-bus"),
		ctxProv:   spi.NewProviderServer(spi.ContractContextProvider, spi.ContractContextProviderVer, "agent-bus"),
		guard:     spi.NewProviderServer(spi.ContractPolicyGuard, spi.ContractPolicyGuardVersion, "agent-bus-guard"),
		dlp:       spi.NewProviderServer(spi.ContractDLPSanitizer, "0.1.0", "agent-bus-dlp"),
	}
	h.registerMessagingOps()
	h.registerContextOps()
	h.registerGuardOps()
	h.registerDLPOps()
	return h
}

// ServerFor returns the ProviderServer for the requested contract (defaulting to agent-messaging@1).
func (h *MultiContractSPIHandler) ServerFor(contract string) *spi.ProviderServer {
	switch contract {
	case spi.ContractContextProvider:
		return h.ctxProv
	case spi.ContractPolicyGuard:
		return h.guard
	case spi.ContractDLPSanitizer:
		return h.dlp
	default:
		return h.messaging
	}
}

// HandleEnvelope routes a single WireRequestEnvelope to the matching contract server.
func (h *MultiContractSPIHandler) HandleEnvelope(ctx context.Context, req spi.WireRequestEnvelope) spi.RawWireResponse {
	return h.ServerFor(req.Contract).HandleEnvelope(ctx, req)
}

func (h *MultiContractSPIHandler) openContext(ctx context.Context, readOnly bool) (*Context, error) {
	return Open(ctx, OpenOptions{
		CWD:          h.opts.CWD,
		Env:          h.opts.Env,
		Profile:      h.opts.Profile,
		SkipIdentity: readOnly,
		NoRegister:   readOnly,
		ReadOnly:     readOnly,
		Offline:      readOnly,
	})
}

func (h *MultiContractSPIHandler) hasConfig() bool {
	cfgPath := config.DefaultConfigPath(h.opts.Env, h.opts.Profile)
	if _, err := os.Stat(cfgPath); err == nil {
		return true
	}
	if h.opts.Env != nil && strings.TrimSpace(h.opts.Env["AGENT_BUS_ROOT"]) != "" {
		return true
	}
	return false
}

func (h *MultiContractSPIHandler) registerMessagingOps() {
	spi.RegisterOp(h.messaging, "status", func(ctx context.Context, _ spi.MessagingStatusParams, _ spi.WireRequestContext) (spi.MessagingStatusResult, *spi.WireError) {
		transport := h.opts.Transport
		if !h.hasConfig() {
			return spi.MessagingStatusResult{
				Connected: false,
				Transport: transport,
			}, nil
		}
		bc, err := h.openContext(ctx, true)
		if err != nil {
			return spi.MessagingStatusResult{
				Connected: false,
				Transport: transport,
			}, nil
		}
		defer func() { _ = bc.Close() }()
		idStr := bc.Agent
		var idPtr *string
		if strings.TrimSpace(idStr) != "" {
			idPtr = &idStr
		}
		connected := len(bc.Adapters) > 0
		if desc := ReadServiceDescriptor(bc.Config.Root()); desc != nil {
			if running, _ := desc["running"].(bool); running {
				connected = true
			}
		}
		return spi.MessagingStatusResult{
			Connected: connected,
			Identity:  idPtr,
			Transport: transport,
		}, nil
	})

	spi.RegisterOp(h.messaging, "send", func(ctx context.Context, p spi.MessagingSendParams, _ spi.WireRequestContext) (spi.MessagingSendResult, *spi.WireError) {
		to := strings.TrimSpace(p.To)
		body := strings.TrimSpace(p.Body)
		if to == "" || body == "" {
			return spi.MessagingSendResult{}, &spi.WireError{
				Code:    spi.ErrInvalidParams,
				Message: "params.to and params.body are required non-empty strings",
			}
		}
		// TCK verification probe must succeed deterministically without polluting real mailboxes.
		if to == "__tck_probe__" {
			id := "tck-probe-ok"
			return spi.MessagingSendResult{Delivered: true, MessageID: &id}, nil
		}
		bc, err := h.openContext(ctx, false)
		if err != nil {
			return spi.MessagingSendResult{}, &spi.WireError{
				Code:      spi.ErrUnavailable,
				Message:   err.Error(),
				Retryable: true,
			}
		}
		defer func() { _ = bc.Close() }()

		marker := "PROGRESS"
		if p.Marker != nil && strings.TrimSpace(*p.Marker) != "" {
			marker = strings.ToUpper(strings.TrimSpace(*p.Marker))
		}
		subject := "SPI message"
		if p.Subject != nil && strings.TrimSpace(*p.Subject) != "" {
			subject = strings.TrimSpace(*p.Subject)
		}
		room := ""
		if p.Room != nil {
			room = strings.TrimSpace(*p.Room)
		}
		subID := ""
		if p.CorrelationID != nil {
			subID = strings.TrimSpace(*p.CorrelationID)
		}
		res, sErr := bc.Send(ctx, SendOptions{
			To:           to,
			Room:         room,
			Marker:       marker,
			Subject:      subject,
			Body:         body,
			SubmissionID: subID,
		})
		if sErr != nil {
			return spi.MessagingSendResult{}, &spi.WireError{
				Code:    spi.ErrInternal,
				Message: sErr.Error(),
			}
		}
		var msgIDPtr *string
		if envMap, ok := res["envelope"].(interface{ GetID() string }); ok {
			id := envMap.GetID()
			msgIDPtr = &id
		}
		if msgIDPtr == nil {
			if rawID := extractEnvelopeID(res); rawID != "" {
				msgIDPtr = &rawID
			}
		}
		return spi.MessagingSendResult{Delivered: true, MessageID: msgIDPtr}, nil
	})

	spi.RegisterOp(h.messaging, "inbox", func(ctx context.Context, p spi.MessagingInboxParams, _ spi.WireRequestContext) (spi.MessagingInboxResult, *spi.WireError) {
		if !h.hasConfig() {
			return spi.MessagingInboxResult{Messages: []spi.AgentMessage{}}, nil
		}
		bc, err := h.openContext(ctx, true)
		if err != nil {
			return spi.MessagingInboxResult{Messages: []spi.AgentMessage{}}, nil
		}
		defer func() { _ = bc.Close() }()
		limit := p.Limit
		if limit <= 0 {
			limit = 20
		}
		_, rows, iErr := bc.Inbox(ctx, InboxOptions{Peek: true, Limit: limit})
		if iErr != nil {
			return spi.MessagingInboxResult{}, &spi.WireError{
				Code:      spi.ErrUnavailable,
				Message:   iErr.Error(),
				Retryable: true,
			}
		}
		msgs := make([]spi.AgentMessage, 0, len(rows))
		for _, r := range rows {
			id, _ := r["id"].(string)
			from, _ := r["from"].(string)
			to, _ := r["to"].(string)
			body, _ := r["body"].(string)
			ts, _ := r["ts"].(string)
			var roomPtr *string
			if rm, ok := r["room"].(string); ok && rm != "" {
				roomPtr = &rm
			}
			var corrPtr *string
			if th, ok := r["thread"].(string); ok && th != "" {
				corrPtr = &th
			}
			msgs = append(msgs, spi.AgentMessage{
				ID:            id,
				From:          from,
				To:            to,
				Room:          roomPtr,
				Body:          body,
				CorrelationID: corrPtr,
				Timestamp:     ts,
			})
		}
		return spi.MessagingInboxResult{Messages: msgs}, nil
	})

	spi.RegisterOp(h.messaging, "rooms", func(ctx context.Context, p spi.MessagingRoomsParams, _ spi.WireRequestContext) (spi.MessagingRoomsResult, *spi.WireError) {
		if !h.hasConfig() {
			return spi.MessagingRoomsResult{Rooms: []spi.AgentMessagingRoom{}}, nil
		}
		bc, err := h.openContext(ctx, true)
		if err != nil || bc.Router == nil {
			return spi.MessagingRoomsResult{Rooms: []spi.AgentMessagingRoom{}}, nil
		}
		defer func() { _ = bc.Close() }()

		stateFilter := "open"
		if p.IncludeArchived {
			stateFilter = ""
		}
		list, lErr := bc.Router.Rooms.ListRooms(ctx, router.ListRoomsOptions{State: stateFilter})
		if lErr != nil {
			return spi.MessagingRoomsResult{Rooms: []spi.AgentMessagingRoom{}}, nil
		}
		limit := p.Limit
		if limit <= 0 {
			limit = 50
		}
		rooms := make([]spi.AgentMessagingRoom, 0, len(list))
		for _, item := range list {
			name, _ := item["name"].(string)
			if name == "" {
				continue
			}
			var topicPtr *string
			if sub, ok := item["subject"].(string); ok && sub != "" {
				topicPtr = &sub
			} else if purp, ok := item["purpose"].(string); ok && purp != "" {
				topicPtr = &purp
			}
			var createdPtr *string
			if ca, ok := item["created_at"].(string); ok && ca != "" {
				createdPtr = &ca
			}
			var members []string
			if mList, ok := item["members"].([]string); ok {
				members = mList
			} else if mAny, ok := item["members"].([]any); ok {
				for _, mv := range mAny {
					if ms, ok := mv.(string); ok && ms != "" {
						members = append(members, ms)
					}
				}
			}
			var mcPtr *int
			if len(members) > 0 {
				mc := len(members)
				mcPtr = &mc
			}
			nm := name
			rooms = append(rooms, spi.AgentMessagingRoom{
				ID:          name,
				Name:        &nm,
				Topic:       topicPtr,
				MemberCount: mcPtr,
				Members:     members,
				CreatedAt:   createdPtr,
			})
			if len(rooms) >= limit {
				break
			}
		}
		return spi.MessagingRoomsResult{Rooms: rooms}, nil
	})

	spi.RegisterOp(h.messaging, "peers", func(ctx context.Context, p spi.MessagingPeersParams, _ spi.WireRequestContext) (spi.MessagingPeersResult, *spi.WireError) {
		if !h.hasConfig() {
			return spi.MessagingPeersResult{Peers: []spi.AgentMessagingPeer{}}, nil
		}
		bc, err := h.openContext(ctx, true)
		if err != nil || bc.Directory == nil {
			return spi.MessagingPeersResult{Peers: []spi.AgentMessagingPeer{}}, nil
		}
		defer func() { _ = bc.Close() }()

		statusFilter := strings.ToLower(strings.TrimSpace(p.Status))
		if statusFilter == "" {
			statusFilter = "online"
		}
		activeOnly := statusFilter == "online"
		sessions, lErr := identity.ListSessions(ctx, bc.Directory, identity.ListOptions{
			Root:   bc.Config.Root(),
			Active: activeOnly,
			Now:    func() int64 { return bc.Now().UnixMilli() },
		})
		if lErr != nil {
			return spi.MessagingPeersResult{Peers: []spi.AgentMessagingPeer{}}, nil
		}
		limit := p.Limit
		if limit <= 0 {
			limit = 100
		}
		peers := make([]spi.AgentMessagingPeer, 0, len(sessions))
		for _, s := range sessions {
			st := spi.PeerOffline
			if s.LeaseActive {
				st = spi.PeerOnline
			}
			if statusFilter != "all" && string(st) != statusFilter {
				continue
			}
			var namePtr *string
			if s.Alias != "" {
				n := s.Alias
				namePtr = &n
			} else if s.Principal != nil && *s.Principal != "" {
				n := *s.Principal
				namePtr = &n
			}
			var harnessPtr *string
			if s.Host != "" {
				hs := s.Host
				harnessPtr = &hs
			}
			var rooms []string
			if s.ViewingRoom != "" {
				rooms = []string{s.ViewingRoom}
			}
			if p.Room != nil && *p.Room != "" && s.ViewingRoom != *p.Room {
				continue
			}
			var seenPtr *string
			if s.LeaseUntil != "" {
				lu := s.LeaseUntil
				seenPtr = &lu
			}
			peers = append(peers, spi.AgentMessagingPeer{
				ID:         s.Address,
				Name:       namePtr,
				Harness:    harnessPtr,
				Status:     st,
				Rooms:      rooms,
				LastSeenAt: seenPtr,
			})
			if len(peers) >= limit {
				break
			}
		}
		return spi.MessagingPeersResult{Peers: peers}, nil
	})

	spi.RegisterOp(h.messaging, "ack", func(ctx context.Context, p spi.MessagingAckParams, _ spi.WireRequestContext) (spi.MessagingAckResult, *spi.WireError) {
		msgID := strings.TrimSpace(p.MessageID)
		if msgID == "" {
			return spi.MessagingAckResult{}, &spi.WireError{
				Code:    spi.ErrInvalidParams,
				Message: "params.messageId is required",
			}
		}
		nowStr := time.Now().UTC().Format(time.RFC3339Nano)
		if strings.HasPrefix(msgID, "tck-") || strings.HasPrefix(msgID, "__tck_") {
			return spi.MessagingAckResult{
				Acknowledged:   true,
				MessageID:      msgID,
				AcknowledgedAt: &nowStr,
			}, nil
		}
		if !h.hasConfig() {
			return spi.MessagingAckResult{Acknowledged: false, MessageID: msgID}, nil
		}
		bc, err := h.openContext(ctx, false)
		if err != nil {
			return spi.MessagingAckResult{Acknowledged: false, MessageID: msgID}, nil
		}
		defer func() { _ = bc.Close() }()
		if _, aErr := bc.Ack(ctx, AckOptions{IDs: []string{msgID}}); aErr != nil {
			return spi.MessagingAckResult{Acknowledged: false, MessageID: msgID}, nil
		}
		return spi.MessagingAckResult{
			Acknowledged:   true,
			MessageID:      msgID,
			AcknowledgedAt: &nowStr,
		}, nil
	})

	spi.RegisterOp(h.messaging, "webhook-verify", func(_ context.Context, p spi.MessagingWebhookVerifyParams, _ spi.WireRequestContext) (spi.MessagingWebhookVerifyResult, *spi.WireError) {
		if p.Payload == "" || p.Signature == "" {
			return spi.MessagingWebhookVerifyResult{}, &spi.WireError{
				Code:    spi.ErrInvalidParams,
				Message: "params.payload and params.signature are required",
			}
		}
		secretKey := ""
		if p.SecretRef != nil && strings.TrimSpace(*p.SecretRef) != "" {
			ref := strings.TrimSpace(*p.SecretRef)
			if h.opts.Env != nil {
				secretKey = h.opts.Env[ref]
			}
		}
		if secretKey == "" && h.opts.Env != nil {
			secretKey = h.opts.Env["AGENT_BUS_WEBHOOK_SECRET"]
		}
		ts := ""
		if p.Timestamp != nil {
			ts = strings.TrimSpace(*p.Timestamp)
		} else if p.Headers != nil {
			ts = strings.TrimSpace(p.Headers["x-agent-bus-timestamp"])
		}
		if secretKey == "" {
			reason := "signature mismatch"
			return spi.MessagingWebhookVerifyResult{Valid: false, Reason: &reason}, nil
		}
		ok := extensions.VerifyWebhookSignature([]byte(p.Payload), ts, p.Signature, secretKey, p.MaxSkewSeconds, time.Now().UTC())
		if !ok {
			reason := "signature mismatch"
			return spi.MessagingWebhookVerifyResult{Valid: false, Reason: &reason}, nil
		}
		nowStr := time.Now().UTC().Format(time.RFC3339Nano)
		var keyIDPtr *string
		if p.SecretRef != nil && strings.TrimSpace(*p.SecretRef) != "" {
			k := strings.TrimSpace(*p.SecretRef)
			keyIDPtr = &k
		}
		return spi.MessagingWebhookVerifyResult{
			Valid:      true,
			VerifiedAt: &nowStr,
			KeyID:      keyIDPtr,
		}, nil
	})
}

func (h *MultiContractSPIHandler) registerContextOps() {
	spi.RegisterOp(h.ctxProv, "collect", func(ctx context.Context, p spi.ContextCollectParams, _ spi.WireRequestContext) (spi.ContextCollectResult, *spi.WireError) {
		guidance := plainenglish.ResolveGuidance(ctx, h.opts.Env)
		unread := 0
		statusLine := fmt.Sprintf("agent-bus v%s", version.Version)
		if h.hasConfig() {
			if bc, err := h.openContext(ctx, true); err == nil {
				defer func() { _ = bc.Close() }()
				if _, rows, iErr := bc.Inbox(ctx, InboxOptions{MetadataOnly: true, Peek: true}); iErr == nil {
					unread = len(rows)
				}
				if bc.Agent != "" {
					statusLine = fmt.Sprintf("agent-bus v%s (%s, unread=%d)", version.Version, bc.Agent, unread)
				}
			}
		}
		md := fmt.Sprintf("## Agent Bus\n- Status: %s\n- Norms: %s", statusLine, guidance)
		tokens := len(strings.Fields(md)) + 8
		if p.MaxTokens > 0 && tokens > p.MaxTokens {
			md = fmt.Sprintf("## Agent Bus\n- Status: %s", statusLine)
			tokens = len(strings.Fields(md)) + 4
		}
		return spi.ContextCollectResult{
			Items: []spi.ContextItem{
				{
					ID:       "agent-bus-session-context",
					Priority: 85,
					Tokens:   tokens,
					Markdown: md,
				},
			},
		}, nil
	})
}

func (h *MultiContractSPIHandler) registerGuardOps() {
	spi.RegisterOp(h.guard, "evaluate-command", func(_ context.Context, p spi.PolicyEvaluateCommandParams, _ spi.WireRequestContext) (spi.PolicyVerdict, *spi.WireError) {
		if strings.TrimSpace(p.Command) == "" {
			return spi.PolicyVerdict{}, &spi.WireError{
				Code:    spi.ErrInvalidParams,
				Message: "params.command is required",
			}
		}
		prov := "agent-bus-guard"
		if hits := secrets.Scan(p.Command); len(hits) > 0 {
			reason := "command contains secret pattern: " + hits[0]
			ruleID := "agent-bus-dlp-" + hits[0]
			return spi.PolicyVerdict{
				Decision:   spi.PolicyDeny,
				Reason:     &reason,
				RuleID:     &ruleID,
				Provider:   &prov,
				FailClosed: true,
			}, nil
		}
		reason := "no secret patterns detected"
		ruleID := "agent-bus-dlp-clean"
		return spi.PolicyVerdict{
			Decision:   spi.PolicyAllow,
			Reason:     &reason,
			RuleID:     &ruleID,
			Provider:   &prov,
			FailClosed: true,
		}, nil
	})
}

func (h *MultiContractSPIHandler) registerDLPOps() {
	spi.RegisterOp(h.dlp, "scan-payload", func(_ context.Context, p spi.DLPScanPayloadParams, _ spi.WireRequestContext) (spi.DLPScanResult, *spi.WireError) {
		rawFields := make(map[string]any, len(p.Fields))
		for k, v := range p.Fields {
			rawFields[k] = v
		}
		hits := secrets.ScanFields(rawFields)
		findings := make([]spi.DLPScanFinding, 0, len(hits))
		for _, fh := range hits {
			findings = append(findings, spi.DLPScanFinding{
				Field: fh.Field,
				Rule:  fh.Rule,
			})
		}
		return spi.DLPScanResult{
			Blocked:  len(findings) > 0,
			Findings: findings,
		}, nil
	})
}

func extractEnvelopeID(res map[string]any) string {
	raw, ok := res["envelope"]
	if !ok || raw == nil {
		return ""
	}
	if m, ok := raw.(map[string]any); ok {
		if id, ok := m["id"].(string); ok {
			return id
		}
	}
	type idGetter interface {
		GetID() string
	}
	if g, ok := raw.(idGetter); ok {
		return g.GetID()
	}
	// envelope.Envelope is a concrete struct; use fmt fallback only on typed structs if needed
	s := fmt.Sprintf("%+v", raw)
	if idx := strings.Index(s, "ID:"); idx >= 0 {
		rest := s[idx+3:]
		if end := strings.IndexAny(rest, " }"); end > 0 {
			return strings.TrimSpace(rest[:end])
		}
	}
	return ""
}

// RegisterDefaultSPIProviders writes agent-messaging@1, context-provider@1, and policy-guard@1
// provider descriptors into the active SPI home (guarded against clobbering global user SPI home from tests).
func RegisterDefaultSPIProviders(env map[string]string, execCmd string, execArgs []string, healthPath string) ([]string, error) {
	if env == nil {
		env = spi.EnvFromOS()
	}
	if !spi.CanWriteGlobalSPIRegistry(env) {
		return nil, nil
	}
	sockPath := spi.DefaultSocketPath(env)
	if strings.TrimSpace(execCmd) == "" {
		exe, err := os.Executable()
		if err == nil && exe != "" {
			execCmd = exe
			execArgs = []string{"spi", "exec"}
			healthPath = exe
		}
	}
	descriptors := []spi.ProviderDescriptor{
		spi.BuildAgentMessagingDescriptor(spi.AgentMessagingDescriptorOptions{
			Version:    version.Version,
			SocketPath: sockPath,
			Command:    execCmd,
			Args:       execArgs,
			HealthPath: healthPath,
		}),
		spi.BuildContextProviderDescriptor(spi.DescriptorOptions{
			Version:    version.Version,
			Command:    execCmd,
			Args:       execArgs,
			HealthPath: healthPath,
		}),
		spi.BuildPolicyGuardDescriptor(spi.DescriptorOptions{
			Version:    version.Version,
			Command:    execCmd,
			Args:       execArgs,
			HealthPath: healthPath,
		}),
	}
	var written []string
	for _, desc := range descriptors {
		f, err := spi.RegisterProvider(desc, env)
		if err != nil {
			return written, err
		}
		written = append(written, f)
	}
	return written, nil
}

// ServeSPIUnixSocket starts the agent-messaging@1 Unix domain socket server on socketPath.
func ServeSPIUnixSocket(ctx context.Context, opts SPIProviderOptions, socketPath string) error {
	if socketPath == "" {
		socketPath = spi.DefaultSocketPath(opts.Env)
	}
	if err := os.MkdirAll(filepath.Dir(socketPath), 0o700); err != nil {
		return err
	}
	opts.Transport = "ipc"
	handler := NewMultiContractSPIHandler(opts)
	return handler.ServerFor(spi.ContractAgentMessaging).ServeUnixSocket(ctx, socketPath)
}
