package protocol

import (
	"context"
	"crypto/ed25519"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"sync"
	"time"

	"github.com/ryanhelms/agent-bus/internal/crypto"
	"github.com/ryanhelms/agent-bus/internal/errors"
	"github.com/ryanhelms/agent-bus/internal/natsutil"
)

// ActivationRecord represents a verified protocol state in the chain (or genesis sequence 0).
type ActivationRecord struct {
	Revision  string   `json:"revision"`
	Sequence  int      `json:"sequence"`
	Digest    string   `json:"digest"`
	Bundle    *Bundle  `json:"bundle"`
	Source    string   `json:"source"`
	Previous  *string  `json:"previous"`
	Action    string   `json:"action"`
	Target    *string  `json:"target,omitempty"`
	Actor     *string  `json:"actor"`
	At        *string  `json:"at"`
	Namespace string   `json:"namespace,omitempty"`
	Managed   bool     `json:"managed,omitempty"`
	Fences    []string `json:"fences,omitempty"`
}

// ReceiptData is the canonical signed receipt payload for session protocol alignment.
type ReceiptData struct {
	Session  string  `json:"session"`
	Agent    string  `json:"agent"`
	Revision string  `json:"revision"`
	Sequence int     `json:"sequence"`
	Status   string  `json:"status"`
	Detail   *string `json:"detail"`
	At       string  `json:"at"`
}

// ReceiptRecord wraps ReceiptData with a cryptographic or session proof.
type ReceiptRecord struct {
	Data  ReceiptData `json:"data"`
	Proof any         `json:"proof"`
}

// ReceiptIdentity abstracts signing and verification of protocol receipts.
type ReceiptIdentity interface {
	Address() string
	AgentName() string
	SignProtocolReceipt(data map[string]any) (any, error)
	VerifyProtocolReceipt(data map[string]any, proof any) bool
}

// PublishOptions configures Publish, Rollback, Resume, and AbortStage.
type PublishOptions struct {
	Actor            string
	ExpectedRevision string
	Reason           string
}

// RegistryOptions configures OpenRegistry.
type RegistryOptions struct {
	Root           string
	Store          Store
	Builtin        *Bundle
	ProtoConfig    map[string]any
	Env            map[string]string
	Pool           *natsutil.ConnectionPool
	Publishers     []string
	Verification   ed25519.PublicKey
	Signing        ed25519.PrivateKey
	Identity       ReceiptIdentity
	ValidateFunc   func(any) (*Bundle, error)
	BeforeActivate func(ctx context.Context, prev, next *ActivationRecord, staged map[string]any) error
}

// WatchOptions configures Registry.Watch.
type WatchOptions struct {
	PollInterval time.Duration
	OnError      func(error)
}

type anchorState struct {
	V         int      `json:"v"`
	Namespace string   `json:"namespace"`
	Sequence  int      `json:"sequence"`
	Previous  *string  `json:"previous"`
	Action    string   `json:"action"`
	Target    *string  `json:"target"`
	Actor     *string  `json:"actor"`
	At        *string  `json:"at"`
	Digest    string   `json:"digest"`
	Managed   bool     `json:"managed"`
	Fences    []string `json:"fences"`
	Revision  string   `json:"revision"`
	Source    string   `json:"source"`
}

// Registry manages signed append-only protocol activations, rollback, crash-safe staging, and receipts.
type Registry struct {
	mu             sync.Mutex
	root           string
	store          Store
	builtin        *Bundle
	protoCfg       map[string]any
	publishers     []string
	pubKey         ed25519.PublicKey
	privKey        ed25519.PrivateKey
	identity       ReceiptIdentity
	validateFn     func(any) (*Bundle, error)
	beforeActivate func(ctx context.Context, prev, next *ActivationRecord, staged map[string]any) error
}

// OpenRegistry opens or initializes a Registry over the configured Store.
func OpenRegistry(opts RegistryOptions) (*Registry, error) {
	builtin := opts.Builtin
	if builtin == nil {
		builtin = BuiltinProtocol()
	}
	validateFn := opts.ValidateFunc
	if validateFn == nil {
		validateFn = ValidateBundle
	}
	store := opts.Store
	if store == nil {
		var err error
		store, err = createProtocolStoreFromConfig(opts.Root, opts.ProtoConfig, opts.Env, opts.Pool)
		if err != nil {
			return nil, err
		}
	}

	var publishers []string
	if len(opts.Publishers) > 0 {
		publishers = slices.Clone(opts.Publishers)
	} else if opts.ProtoConfig != nil {
		if rawPubs, ok := opts.ProtoConfig["publishers"]; ok {
			if parr, ok := coerceAnySlice(rawPubs); ok {
				for _, p := range parr {
					if ps, ok := p.(string); ok {
						publishers = append(publishers, ps)
					}
				}
			}
		}
	}

	return &Registry{
		root:           opts.Root,
		store:          store,
		builtin:        builtin.Clone(),
		protoCfg:       opts.ProtoConfig,
		publishers:     publishers,
		pubKey:         opts.Verification,
		privKey:        opts.Signing,
		identity:       opts.Identity,
		validateFn:     validateFn,
		beforeActivate: opts.BeforeActivate,
	}, nil
}

// Store returns the backing Store.
func (r *Registry) Store() Store { return r.store }

func (r *Registry) resolveKeys() (ed25519.PublicKey, ed25519.PrivateKey) {
	pub := r.pubKey
	priv := r.privKey
	if pub == nil && r.root != "" {
		if loaded, err := VerificationKey(r.root, r.protoCfg); err == nil {
			pub = loaded
		}
	}
	if priv == nil && r.root != "" {
		if loaded, err := SigningKey(r.root, r.protoCfg); err == nil {
			priv = loaded
		}
	}
	return pub, priv
}

// BuiltinGenesis constructs the deterministic genesis record (sequence 0).
func BuiltinGenesis(builtin *Bundle) (*ActivationRecord, error) {
	if builtin == nil {
		builtin = BuiltinProtocol()
	}
	dig, err := builtin.Digest()
	if err != nil {
		return nil, err
	}
	rev, err := Hash([]any{"agent-bus-protocol-builtin-v1", dig})
	if err != nil {
		return nil, err
	}
	return &ActivationRecord{
		Revision: rev,
		Sequence: 0,
		Digest:   dig,
		Bundle:   builtin.Clone(),
		Source:   "builtin",
		Previous: nil,
		Action:   "builtin",
		Actor:    nil,
		At:       nil,
	}, nil
}

// VerifyActivationRow verifies signature, sequence, previous linkage, digest, and bundle schema of a single raw activation entry.
func VerifyActivationRow(raw map[string]any, prev *ActivationRecord, pubKey ed25519.PublicKey, validateFn func(any) (*Bundle, error)) (*ActivationRecord, error) {
	actMap, okAct := raw["activation"].(map[string]any)
	sig, okSig := raw["signature"].(string)
	if !okAct || !okSig || sig == "" {
		return nil, errors.New("protocol_invalid", "Malformed signed activation row")
	}
	if pubKey == nil {
		return nil, errors.New("protocol_invalid", "Verification public key unavailable")
	}
	if !crypto.VerifyDomain(ActivationSignDomain, actMap, sig, pubKey, "base64", false, true) {
		return nil, errors.New("protocol_invalid", "Activation signature verification failed")
	}

	seq64, okSeq := asSafeInt(actMap["sequence"])
	if !okSeq || int(seq64) != prev.Sequence+1 {
		return nil, errors.New("protocol_rewind", fmt.Sprintf("Sequence continuity broken (expected %d, got %v)", prev.Sequence+1, actMap["sequence"]))
	}
	prevHash, okPrev := actMap["previous"].(string)
	if !okPrev || prevHash != prev.Revision {
		return nil, errors.New("protocol_rewind", "Previous revision mismatch in activation chain")
	}

	rawBundle := actMap["bundle"]
	if validateFn == nil {
		validateFn = ValidateBundle
	}
	bundle, err := validateFn(rawBundle)
	if err != nil {
		if busE, ok := errors.AsBusError(err); ok {
			if rev, revErr := Hash(raw); revErr == nil {
				attachProtocolErrorRevision(busE, rev, int(seq64))
			}
		}
		return nil, err
	}
	if err := CheckCapabilities(bundle); err != nil {
		if busE, ok := errors.AsBusError(err); ok {
			if rev, revErr := Hash(raw); revErr == nil {
				attachProtocolErrorRevision(busE, rev, int(seq64))
			}
		}
		return nil, err
	}

	dig, err := bundle.Digest()
	if err != nil {
		return nil, err
	}
	actDig, _ := actMap["digest"].(string)
	if actDig != dig {
		return nil, errors.New("protocol_invalid", "Activation bundle digest mismatch")
	}

	rev, err := Hash(raw)
	if err != nil {
		return nil, err
	}
	ns, _ := actMap["namespace"].(string)
	action, _ := actMap["action"].(string)
	actor, _ := actMap["actor"].(string)
	at, _ := actMap["at"].(string)
	managed, _ := actMap["managed"].(bool)
	var target *string
	if ts, ok := actMap["target"].(string); ok && ts != "" {
		target = &ts
	}
	var prevPtr *string
	prevCopy := prev.Revision
	prevPtr = &prevCopy
	var actorPtr, atPtr *string
	if actor != "" {
		actorPtr = &actor
	}
	if at != "" {
		atPtr = &at
	}

	var fences []string
	if fArr, ok := coerceAnySlice(actMap["fences"]); ok {
		for _, f := range fArr {
			if fs, ok := f.(string); ok {
				fences = append(fences, fs)
			}
		}
	}

	return &ActivationRecord{
		Revision:  rev,
		Sequence:  int(seq64),
		Digest:    dig,
		Bundle:    bundle,
		Source:    ns,
		Previous:  prevPtr,
		Action:    action,
		Target:    target,
		Actor:     actorPtr,
		At:        atPtr,
		Namespace: ns,
		Managed:   managed,
		Fences:    fences,
	}, nil
}

func attachProtocolErrorRevision(busE *errors.BusError, rev string, seq int) {
	det, ok := busE.Details.(map[string]any)
	if !ok || det == nil {
		det = map[string]any{}
	}
	det["revision"] = rev
	det["sequence"] = seq
	busE.Details = det
}

func (r *Registry) anchorPath() string {
	if r.root == "" {
		return ""
	}
	pub, _ := r.resolveKeys()
	fp := ""
	if pub != nil {
		fp, _ = PublicKeyFingerprint(pub)
	}
	if fp == "" {
		return ""
	}
	dirHash, _ := Hash([]any{r.store.Namespace(), r.store.Location(), fp})
	return filepath.Join(r.root, "protocol-state", dirHash, "verified.json")
}

func (r *Registry) readAnchor() *anchorState {
	p := r.anchorPath()
	if p == "" {
		return nil
	}
	data, err := os.ReadFile(p)
	if err != nil {
		return nil
	}
	var st anchorState
	if err := json.Unmarshal(data, &st); err != nil {
		return nil
	}
	return &st
}

func (r *Registry) writeAnchor(head *ActivationRecord) {
	if head == nil || head.Sequence == 0 {
		return
	}
	p := r.anchorPath()
	if p == "" {
		return
	}
	fences := head.Fences
	if fences == nil {
		fences = []string{}
	}
	st := anchorState{
		V:         1,
		Namespace: r.store.Namespace(),
		Sequence:  head.Sequence,
		Previous:  head.Previous,
		Action:    head.Action,
		Target:    head.Target,
		Actor:     head.Actor,
		At:        head.At,
		Digest:    head.Digest,
		Managed:   head.Managed,
		Fences:    fences,
		Revision:  head.Revision,
		Source:    r.store.Namespace(),
	}
	data, err := json.MarshalIndent(&st, "", "  ")
	if err != nil {
		return
	}
	data = append(data, '\n')
	_ = os.MkdirAll(filepath.Dir(p), 0o700)
	_ = os.WriteFile(p, data, 0o600)
}

func (r *Registry) loadChain(ctx context.Context) ([]*ActivationRecord, error) {
	genesis, err := BuiltinGenesis(r.builtin)
	if err != nil {
		return nil, err
	}
	chain := []*ActivationRecord{genesis}
	anchor := r.readAnchor()
	pub, _ := r.resolveKeys()

	prev := genesis
	for seq := 1; ; seq++ {
		raw, err := r.store.Read(ctx, "versions."+SeqStr(seq))
		if err != nil {
			return nil, err
		}
		if raw == nil {
			break
		}
		rec, err := VerifyActivationRow(raw, prev, pub, r.validateFn)
		if err != nil {
			return nil, err
		}
		if anchor != nil && rec.Sequence == anchor.Sequence && rec.Revision != anchor.Revision {
			return nil, errors.New("protocol_rewind", fmt.Sprintf("Protocol revision mismatch against verified anchor at seq %d", rec.Sequence))
		}
		chain = append(chain, rec)
		prev = rec
	}

	head := chain[len(chain)-1]
	if anchor != nil && head.Sequence < anchor.Sequence {
		return nil, errors.New("protocol_rewind", fmt.Sprintf("Protocol sequence regressed from %d to %d", anchor.Sequence, head.Sequence))
	}
	r.writeAnchor(head)
	return chain, nil
}

// Current verifies the entire activation chain and returns the head ActivationRecord.
func (r *Registry) Current(ctx context.Context) (*ActivationRecord, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	chain, err := r.loadChain(ctx)
	if err != nil {
		return nil, err
	}
	return chain[len(chain)-1], nil
}

// Versions returns all verified activation records ordered newest first.
func (r *Registry) Versions(ctx context.Context) ([]*ActivationRecord, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	chain, err := r.loadChain(ctx)
	if err != nil {
		return nil, err
	}
	out := make([]*ActivationRecord, len(chain))
	for i := range chain {
		out[len(chain)-1-i] = chain[i]
	}
	return out, nil
}

// Get resolves a verified ActivationRecord by revision hash.
func (r *Registry) Get(ctx context.Context, revision string) (*ActivationRecord, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	chain, err := r.loadChain(ctx)
	if err != nil {
		return nil, err
	}
	for _, rec := range chain {
		if rec.Revision == revision {
			return rec, nil
		}
	}
	return nil, errors.New("protocol_revision", fmt.Sprintf("Protocol revision %s not found", revision))
}

func (r *Registry) checkPublisherAuth(actor string) (ed25519.PrivateKey, error) {
	if len(r.publishers) > 0 && !slices.Contains(r.publishers, actor) {
		return nil, errors.New("protocol_forbidden", fmt.Sprintf("Actor %q is not authorized to publish protocol changes", actor))
	}
	_, priv := r.resolveKeys()
	if priv == nil {
		return nil, errors.New("protocol_forbidden", "Protocol signing key not initialized")
	}
	return priv, nil
}

// Staged returns the active un-promoted staged record (if any) when not aborted.
func (r *Registry) Staged(ctx context.Context) (*ActivationRecord, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	chain, err := r.loadChain(ctx)
	if err != nil {
		return nil, err
	}
	head := chain[len(chain)-1]
	nextSeq := SeqStr(head.Sequence + 1)
	raw, err := r.store.Read(ctx, "stages."+nextSeq)
	if err != nil || raw == nil {
		return nil, err
	}
	abortRaw, _ := r.store.Read(ctx, "aborts."+nextSeq)
	if abortRaw != nil {
		return nil, nil
	}
	pub, _ := r.resolveKeys()
	return VerifyActivationRow(raw, head, pub, r.validateFn)
}

// StagedProof returns the raw signed `{activation, signature}` map for the active staged revision if present.
func (r *Registry) StagedProof(ctx context.Context) (map[string]any, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	chain, err := r.loadChain(ctx)
	if err != nil {
		return nil, err
	}
	head := chain[len(chain)-1]
	nextSeq := SeqStr(head.Sequence + 1)
	abortRaw, _ := r.store.Read(ctx, "aborts."+nextSeq)
	if abortRaw != nil {
		return nil, nil
	}
	return r.store.Read(ctx, "stages."+nextSeq)
}

func (r *Registry) commitTransition(ctx context.Context, bundleRaw any, action string, target *string, opts PublishOptions) (*ActivationRecord, error) {
	priv, err := r.checkPublisherAuth(opts.Actor)
	if err != nil {
		return nil, err
	}
	bundle, err := r.validateFn(bundleRaw)
	if err != nil {
		return nil, err
	}
	if err := CheckCapabilities(bundle); err != nil {
		return nil, err
	}

	r.mu.Lock()
	chain, err := r.loadChain(ctx)
	if err != nil {
		r.mu.Unlock()
		return nil, err
	}
	head := chain[len(chain)-1]
	if opts.ExpectedRevision != "" && opts.ExpectedRevision != head.Revision {
		r.mu.Unlock()
		return nil, errors.New("protocol_conflict", fmt.Sprintf("Expected revision %s but current head is %s", opts.ExpectedRevision, head.Revision))
	}

	nextSeq := head.Sequence + 1
	seqKey := SeqStr(nextSeq)

	// Reject new publish if an un-aborted staged transition is waiting at nextSeq.
	existingStage, err := r.store.Read(ctx, "stages."+seqKey)
	if err != nil {
		r.mu.Unlock()
		return nil, err
	}
	existingAbort, _ := r.store.Read(ctx, "aborts."+seqKey)
	if existingStage != nil && existingAbort == nil {
		r.mu.Unlock()
		return nil, errors.New("protocol_staged", fmt.Sprintf("Staged transition already exists at sequence %d; resume or abort first", nextSeq))
	}

	dig, err := bundle.Digest()
	if err != nil {
		r.mu.Unlock()
		return nil, err
	}
	at := time.Now().UTC().Format("2006-01-02T15:04:05.000Z")
	var targetAny any
	if target != nil {
		targetAny = *target
	}
	actDoc := map[string]any{
		"v":         1,
		"namespace": r.store.Namespace(),
		"sequence":  nextSeq,
		"previous":  head.Revision,
		"action":    action,
		"target":    targetAny,
		"actor":     opts.Actor,
		"at":        at,
		"digest":    dig,
		"bundle":    bundle.CanonicalMap(),
		"managed":   false,
		"fences":    []any{},
	}
	if nextSeq == 1 {
		actDoc["baseline"] = r.builtin.CanonicalMap()
	}

	sig, err := crypto.SignDomain(ActivationSignDomain, actDoc, priv, "base64", true)
	if err != nil {
		r.mu.Unlock()
		return nil, errors.Wrap("protocol_invalid", "sign protocol activation", err)
	}
	row := map[string]any{
		"activation": actDoc,
		"signature":  sig,
	}

	createdStage, err := r.store.Create(ctx, "stages."+seqKey, row)
	if err != nil {
		r.mu.Unlock()
		return nil, err
	}
	if !createdStage {
		r.mu.Unlock()
		return nil, errors.New("protocol_conflict", "Concurrent stage claimed sequence "+seqKey)
	}
	r.mu.Unlock()

	pub, _ := r.resolveKeys()
	verifiedNext, err := VerifyActivationRow(row, head, pub, r.validateFn)
	if err != nil {
		return nil, err
	}
	if r.beforeActivate != nil {
		if err := r.beforeActivate(ctx, head, verifiedNext, row); err != nil {
			return nil, err
		}
	}

	createdVer, err := r.store.Create(ctx, "versions."+seqKey, row)
	if err != nil {
		return nil, err
	}
	if !createdVer {
		return nil, errors.New("protocol_conflict", "Concurrent activation won sequence "+seqKey)
	}
	r.mu.Lock()
	r.writeAnchor(verifiedNext)
	r.mu.Unlock()
	return verifiedNext, nil
}

// Publish publishes a new signed protocol bundle revision using compare-and-swap on expectedRevision.
func (r *Registry) Publish(ctx context.Context, bundle any, opts PublishOptions) (*ActivationRecord, error) {
	return r.commitTransition(ctx, bundle, "publish", nil, opts)
}

// Rollback appends a new activation restoring a target historical revision's bundle.
func (r *Registry) Rollback(ctx context.Context, targetRevision string, opts PublishOptions) (*ActivationRecord, error) {
	targetRec, err := r.Get(ctx, targetRevision)
	if err != nil {
		return nil, err
	}
	return r.commitTransition(ctx, targetRec.Bundle, "rollback", &targetRevision, opts)
}

// SwitchWireCodec publishes a signed protocol revision setting or clearing the fleet wire_codec directive.
// When clear is true, wire_codec is unset (returning peers to local config) and the wire-protobuf-v2
// capability gate is removed. When clear is false, codec must be "json-v1", "protobuf-v2", or "auto";
// selecting "protobuf-v2" adds the "wire-protobuf-v2" capability so older peers fence via protocol_barrier.
func (r *Registry) SwitchWireCodec(ctx context.Context, codec string, clear bool, opts PublishOptions) (*ActivationRecord, error) {
	if !clear {
		switch codec {
		case WireCodecJSONV1, WireCodecProtobufV2, WireCodecAuto:
		default:
			return nil, errors.New("invalid_protocol", fmt.Sprintf("Invalid wire_codec %q (expected json-v1, protobuf-v2, or auto)", codec))
		}
	}
	head, err := r.Current(ctx)
	if err != nil {
		return nil, err
	}
	if opts.ExpectedRevision != "" && opts.ExpectedRevision != head.Revision {
		return nil, errors.New("protocol_conflict", fmt.Sprintf("Expected revision %s but current head is %s", opts.ExpectedRevision, head.Revision))
	}
	nextB := head.Bundle.Clone()
	if clear {
		nextB.WireCodec = ""
		nextB.Capabilities = slices.DeleteFunc(slices.Clone(nextB.Capabilities), func(c string) bool {
			return c == CapWireProtobufV2
		})
	} else {
		nextB.WireCodec = codec
		if codec == WireCodecProtobufV2 {
			if !slices.Contains(nextB.Capabilities, CapWireProtobufV2) {
				nextB.Capabilities = append(nextB.Capabilities, CapWireProtobufV2)
			}
		} else {
			nextB.Capabilities = slices.DeleteFunc(slices.Clone(nextB.Capabilities), func(c string) bool {
				return c == CapWireProtobufV2
			})
		}
	}
	if nextB.Capabilities == nil {
		nextB.Capabilities = []string{}
	}
	publishOpts := opts
	if publishOpts.ExpectedRevision == "" {
		publishOpts.ExpectedRevision = head.Revision
	}
	return r.Publish(ctx, nextB, publishOpts)
}

// Resume completes an interrupted staged transition after running BeforeActivate again.
func (r *Registry) Resume(ctx context.Context, opts PublishOptions) (*ActivationRecord, error) {
	if _, err := r.checkPublisherAuth(opts.Actor); err != nil {
		return nil, err
	}
	r.mu.Lock()
	chain, err := r.loadChain(ctx)
	if err != nil {
		r.mu.Unlock()
		return nil, err
	}
	head := chain[len(chain)-1]
	if opts.ExpectedRevision != "" && opts.ExpectedRevision != head.Revision {
		r.mu.Unlock()
		return nil, errors.New("protocol_conflict", "Expected revision mismatch on resume")
	}
	nextSeq := SeqStr(head.Sequence + 1)
	raw, err := r.store.Read(ctx, "stages."+nextSeq)
	if err != nil || raw == nil {
		r.mu.Unlock()
		return nil, errors.New("protocol_staged", "No staged transition found to resume")
	}
	abortRaw, _ := r.store.Read(ctx, "aborts."+nextSeq)
	if abortRaw != nil {
		r.mu.Unlock()
		return nil, errors.New("protocol_staged", "Staged transition was already aborted")
	}
	pub, _ := r.resolveKeys()
	r.mu.Unlock()

	verifiedNext, err := VerifyActivationRow(raw, head, pub, r.validateFn)
	if err != nil {
		return nil, err
	}
	if r.beforeActivate != nil {
		if err := r.beforeActivate(ctx, head, verifiedNext, raw); err != nil {
			return nil, err
		}
	}
	created, err := r.store.Create(ctx, "versions."+nextSeq, raw)
	if err != nil {
		return nil, err
	}
	if !created {
		return nil, errors.New("protocol_conflict", "Version already promoted concurrently")
	}
	r.mu.Lock()
	r.writeAnchor(verifiedNext)
	r.mu.Unlock()
	return verifiedNext, nil
}

// AbortStage marks an interrupted staged transition aborted so future publishes can proceed.
func (r *Registry) AbortStage(ctx context.Context, opts PublishOptions) (map[string]any, error) {
	priv, err := r.checkPublisherAuth(opts.Actor)
	if err != nil {
		return nil, err
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	chain, err := r.loadChain(ctx)
	if err != nil {
		return nil, err
	}
	head := chain[len(chain)-1]
	if opts.ExpectedRevision != "" && opts.ExpectedRevision != head.Revision {
		return nil, errors.New("protocol_conflict", "Expected revision mismatch on abort")
	}
	nextSeq := SeqStr(head.Sequence + 1)
	stageRaw, err := r.store.Read(ctx, "stages."+nextSeq)
	if err != nil || stageRaw == nil {
		return nil, errors.New("protocol_staged", "No staged transition found to abort")
	}
	stageRev, _ := Hash(stageRaw)
	reason := opts.Reason
	if reason == "" {
		reason = "aborted"
	}
	abortDoc := map[string]any{
		"v":              1,
		"namespace":      r.store.Namespace(),
		"sequence":       head.Sequence + 1,
		"attempt":        0,
		"stage_revision": stageRev,
		"actor":          opts.Actor,
		"reason":         reason,
		"at":             time.Now().UTC().Format("2006-01-02T15:04:05.000Z"),
	}
	sig, err := crypto.SignDomain(AbortSignDomain, abortDoc, priv, "base64", true)
	if err != nil {
		return nil, err
	}
	row := map[string]any{"abort": abortDoc, "signature": sig}
	ok, err := r.store.Create(ctx, "aborts."+nextSeq, row)
	if err != nil {
		return nil, err
	}
	if !ok {
		return nil, errors.New("protocol_conflict", "Abort record already exists")
	}
	return row, nil
}

// Receipt records an authenticated session delivery/loaded/unsupported receipt.
func (r *Registry) Receipt(ctx context.Context, session, agent, revision, status string, detail ...string) (map[string]any, error) {
	if session == "" || agent == "" || (status != "delivered" && status != "loaded" && status != "unsupported") {
		return nil, errors.New("protocol_receipt", "Invalid session, agent or protocol receipt status")
	}
	if r.identity != nil && (r.identity.Address() != session || r.identity.AgentName() != agent) {
		return nil, errors.New("protocol_receipt", "Session identity does not match receipt owner")
	}
	if r.identity == nil {
		return nil, errors.New("protocol_receipt", "Identity signer required to issue protocol receipt")
	}

	chain, err := r.loadChain(ctx)
	if err != nil {
		return nil, err
	}
	var rec *ActivationRecord
	for _, c := range chain {
		if c.Revision == revision {
			rec = c
			break
		}
	}
	if rec == nil {
		return nil, errors.New("protocol_revision", "Unknown protocol revision "+revision)
	}

	var detailVal any
	if len(detail) > 0 && detail[0] != "" {
		detailVal = detail[0]
	}
	dataMap := map[string]any{
		"session":  session,
		"agent":    agent,
		"revision": rec.Revision,
		"sequence": rec.Sequence,
		"status":   status,
		"detail":   detailVal,
		"at":       time.Now().UTC().Format("2006-01-02T15:04:05.000Z"),
	}
	proof, err := r.identity.SignProtocolReceipt(dataMap)
	if err != nil {
		return nil, errors.Wrap("protocol_receipt", "sign protocol receipt", err)
	}
	row := map[string]any{
		"data":  dataMap,
		"proof": proof,
	}

	sessionHash, _ := Hash(session)
	key := fmt.Sprintf("receipts.%s.%s", sessionHash, SeqStr(rec.Sequence))
	keep := func(oldVal, nextVal map[string]any) bool {
		oldData, ok1 := oldVal["data"].(map[string]any)
		nextData, ok2 := nextVal["data"].(map[string]any)
		if !ok1 || !ok2 {
			return false
		}
		if oldData["status"] == "delivered" && nextData["status"] == "loaded" {
			return true
		}
		return oldData["status"] == nextData["status"]
	}

	stored, err := r.store.Receipt(ctx, key, row, keep)
	if err != nil {
		r.bufferOfflineReceipt(key, row)
		return map[string]any{"synced": false, "data": dataMap}, nil
	}
	return map[string]any{"synced": true, "stored": stored}, nil
}

func (r *Registry) offlineReceiptsPath() string {
	p := r.anchorPath()
	if p == "" {
		return ""
	}
	return filepath.Join(filepath.Dir(p), "offline-receipts.json")
}

func (r *Registry) bufferOfflineReceipt(key string, row map[string]any) {
	p := r.offlineReceiptsPath()
	if p == "" {
		return
	}
	existing := map[string]map[string]any{}
	if data, err := os.ReadFile(p); err == nil {
		_ = json.Unmarshal(data, &existing)
	}
	existing[key] = row
	if out, err := json.MarshalIndent(existing, "", "  "); err == nil {
		_ = os.MkdirAll(filepath.Dir(p), 0o700)
		_ = os.WriteFile(p, out, 0o600)
	}
}

// FlushReceipts syncs any offline buffered receipts to the store and returns all verified stored receipts.
func (r *Registry) FlushReceipts(ctx context.Context) error {
	p := r.offlineReceiptsPath()
	if p == "" {
		return nil
	}
	data, err := os.ReadFile(p)
	if err != nil {
		return nil
	}
	buffered := map[string]map[string]any{}
	if err := json.Unmarshal(data, &buffered); err != nil {
		return nil
	}
	remaining := map[string]map[string]any{}
	for key, row := range buffered {
		if _, err := r.store.Receipt(ctx, key, row, nil); err != nil {
			remaining[key] = row
		}
	}
	if len(remaining) == 0 {
		_ = os.Remove(p)
	} else if out, err := json.MarshalIndent(remaining, "", "  "); err == nil {
		_ = os.WriteFile(p, out, 0o600)
	}
	return nil
}

// Receipts returns all verified receipts from the store (filtering out tampered receipts cleanly).
func (r *Registry) Receipts(ctx context.Context) ([]ReceiptRecord, error) {
	_ = r.FlushReceipts(ctx)
	keys, err := r.store.ReceiptKeys(ctx)
	if err != nil {
		return nil, err
	}
	var out []ReceiptRecord
	for _, key := range keys {
		raw, err := r.store.Read(ctx, key)
		if err != nil || raw == nil {
			continue
		}
		dataMap, ok := raw["data"].(map[string]any)
		if !ok {
			continue
		}
		proof := raw["proof"]
		if r.identity != nil && !r.identity.VerifyProtocolReceipt(dataMap, proof) {
			continue
		}
		seq64, _ := asSafeInt(dataMap["sequence"])
		var detPtr *string
		if ds, ok := dataMap["detail"].(string); ok && ds != "" {
			detPtr = &ds
		}
		out = append(out, ReceiptRecord{
			Data: ReceiptData{
				Session:  fmt.Sprint(dataMap["session"]),
				Agent:    fmt.Sprint(dataMap["agent"]),
				Revision: fmt.Sprint(dataMap["revision"]),
				Sequence: int(seq64),
				Status:   fmt.Sprint(dataMap["status"]),
				Detail:   detPtr,
				At:       fmt.Sprint(dataMap["at"]),
			},
			Proof: proof,
		})
	}
	return out, nil
}

// Watch subscribes/polls for protocol revision updates and invokes onChange on initial head and transitions.
func (r *Registry) Watch(ctx context.Context, onChange func(*ActivationRecord), opts ...WatchOptions) (func(), error) {
	var cfg WatchOptions
	if len(opts) > 0 {
		cfg = opts[0]
	}
	if cfg.PollInterval <= 0 {
		cfg.PollInterval = 250 * time.Millisecond
	}

	cur, err := r.Current(ctx)
	if err != nil {
		return nil, err
	}
	lastRev := cur.Revision
	if onChange != nil {
		onChange(cur)
	}

	stopCh := make(chan struct{})
	var closeOnce sync.Once
	var mu sync.Mutex

	check := func() {
		next, err := r.Current(ctx)
		if err != nil {
			if cfg.OnError != nil {
				cfg.OnError(err)
			}
			return
		}
		mu.Lock()
		changed := next.Revision != lastRev
		if changed {
			lastRev = next.Revision
		}
		mu.Unlock()
		if changed && onChange != nil {
			onChange(next)
		}
	}

	stopSub, _ := r.store.Subscribe(ctx, check)
	go func() {
		ticker := time.NewTicker(cfg.PollInterval)
		defer ticker.Stop()
		for {
			select {
			case <-stopCh:
				return
			case <-ctx.Done():
				return
			case <-ticker.C:
				check()
			}
		}
	}()

	return func() {
		closeOnce.Do(func() {
			close(stopCh)
			if stopSub != nil {
				stopSub()
			}
		})
	}, nil
}

// Close releases store resources.
func (r *Registry) Close() error {
	if r.store != nil {
		return r.store.Close()
	}
	return nil
}
