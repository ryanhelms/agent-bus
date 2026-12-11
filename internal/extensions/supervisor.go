package extensions

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	stderrors "errors"
	"fmt"
	"os"
	"slices"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/nats-io/nats.go"

	buserr "github.com/ryanhelms/agent-bus/internal/errors"
	"github.com/ryanhelms/agent-bus/internal/events"
	"github.com/ryanhelms/agent-bus/internal/identity"
	"github.com/ryanhelms/agent-bus/internal/natsutil"
	"github.com/ryanhelms/agent-bus/internal/protocol"
	"github.com/ryanhelms/agent-bus/internal/secrets"
	"github.com/ryanhelms/agent-bus/internal/version"
)

// FSMState represents an extension's observed lifecycle state inside ExtensionSupervisor.
type FSMState string

const (
	FSMDiscovered  FSMState = "discovered"
	FSMHydrating   FSMState = "hydrating"
	FSMVerifying   FSMState = "verifying"
	FSMStarting    FSMState = "starting"
	FSMHandshaking FSMState = "handshaking"
	FSMReady       FSMState = "ready"
	FSMDegraded    FSMState = "degraded"
	FSMBackoff     FSMState = "backoff"
	FSMQuarantined FSMState = "quarantined"
	FSMDraining    FSMState = "draining"
	FSMStopped     FSMState = "stopped"
	FSMPaused      FSMState = "paused"
	FSMUnsupported FSMState = "unsupported"
)

// SupervisedExtensionState is published to `ABEXT_STATE_<ns>/<name>` on every transition.
type SupervisedExtensionState struct {
	Name                string         `json:"name"`
	SupervisorID        string         `json:"supervisor_id"`
	FSMState            FSMState       `json:"fsm_state"`
	Driver              string         `json:"driver"`
	Runtime             string         `json:"runtime,omitempty"`
	Version             string         `json:"version"`
	Repository          string         `json:"repository,omitempty"`
	ReleaseTag          string         `json:"release_tag,omitempty"`
	Enabled             bool           `json:"enabled"`
	Paused              bool           `json:"paused"`
	Mode                string         `json:"mode"`
	Rooms               []string       `json:"rooms,omitempty"`
	Markers             []string       `json:"markers,omitempty"`
	EnvVars             []string       `json:"env_vars,omitempty"`
	PID                 int            `json:"pid,omitempty"`
	StartedAt           string         `json:"started_at,omitempty"`
	UpdatedAt           string         `json:"updated_at"`
	RestartsTotal       int            `json:"restarts_total"`
	ConsecutiveFailures int            `json:"consecutive_failures"`
	NextRetryAt         string         `json:"next_retry_at,omitempty"`
	LastError           string         `json:"last_error,omitempty"`
	LastSeq             uint64         `json:"last_seq"`
	DLQCount            int            `json:"dlq_count"`
	Health              map[string]any `json:"health,omitempty"`
	RecentStderr        []string       `json:"recent_stderr,omitempty"`
	TarballSHA256       string         `json:"tarball_sha256,omitempty"`
	EntrypointSHA256    string         `json:"entrypoint_sha256,omitempty"`
}

// SupervisorNodeInfo advertises a supervisor node's detected runtimes and held leases in `ABEXT_STATE_<ns>/_supervisor.<id>`.
type SupervisorNodeInfo struct {
	SupervisorID string              `json:"supervisor_id"`
	Version      string              `json:"version"`
	Namespace    string              `json:"namespace"`
	Capabilities []RuntimeCapability `json:"capabilities"`
	ActiveLeases []string            `json:"active_leases"`
	UpdatedAt    string              `json:"updated_at"`
}

// ExtensionLease models an exclusive JetStream KV TTL lease under `ABEXT_LEASES_<ns>/<name>`.
type ExtensionLease struct {
	SupervisorID string `json:"supervisor_id"`
	Extension    string `json:"extension"`
	AcquiredAt   string `json:"acquired_at"`
	RenewedAt    string `json:"renewed_at"`
}

// SupervisorOptions parameterizes NewExtensionSupervisor.
type SupervisorOptions struct {
	SupervisorID       string
	JS                 *natsutil.JSClient
	NatsConfig         natsutil.ClientConfig
	Env                map[string]string
	StateDir           string
	Agent              string
	Identity           *identity.Session
	Protocol           *protocol.Runtime
	Events             *events.BusEventBus
	Logf               func(format string, args ...any)
	LeaseTTL           time.Duration
	LeaseRenewInterval time.Duration
	ReconcileInterval  time.Duration
	HealthInterval     time.Duration
	BackoffBase        time.Duration
	BackoffMax         time.Duration
}

type managedWorker struct {
	opMu                sync.Mutex
	name                string
	record              *InstalledExtensionRecord
	configDigest        string
	driverKind          string
	fsmState            FSMState
	host                *ExtensionHost
	ext                 Extension
	watchStop           chan struct{}
	leaseRev            uint64
	leaseHeld           bool
	leaseAcquiredAt     string
	startedAt           string
	restartsTotal       int
	consecutiveFailures int
	crashTimes          []time.Time
	nextRetryAt         time.Time
	lastError           string
	lastHealth          map[string]any
	lastHealthAt        time.Time
	lastStderr          []string
}

// ExtensionSupervisor is the GoF Facade orchestrating language-agnostic plugin supervision
// over JetStream KV Watch reconciliation, distributed TTL leases, explicit Lifecycle FSM,
// backoff/quarantine circuit breaking, blue/green upgrades, and Control Bus Request-Reply RPCs.
type ExtensionSupervisor struct {
	mu           sync.Mutex
	supervisorID string
	js           *natsutil.JSClient
	natsCfg      natsutil.ClientConfig
	buckets      natsutil.ExtensionPackageBucketNames
	env          map[string]string
	stateDir     string
	agent        string
	identity     *identity.Session
	protocol     *protocol.Runtime
	events       *events.BusEventBus
	logf         func(format string, args ...any)

	leaseTTL       time.Duration
	leaseRenew     time.Duration
	reconcileEvery time.Duration
	healthEvery    time.Duration
	backoffBase    time.Duration
	backoffMax     time.Duration

	pkgStore     *NatsPackageStore
	extStore     *KVExtensionStore
	capabilities []RuntimeCapability
	workers      map[string]*managedWorker

	running     bool
	cancel      context.CancelFunc
	doneCh      chan struct{}
	reconcileCh chan struct{}
	ctrlSub     *nats.Subscription
	watcher     nats.KeyWatcher
}

// NewExtensionSupervisor constructs a JetStream-backed ExtensionSupervisor Facade.
func NewExtensionSupervisor(ctx context.Context, opts SupervisorOptions) (*ExtensionSupervisor, error) {
	if opts.JS == nil {
		return nil, buserr.New("bad_config", "ExtensionSupervisor requires a JetStream client")
	}
	ns, err := natsutil.ValidateNamespace(opts.NatsConfig.Namespace)
	if err != nil {
		return nil, err
	}
	opts.NatsConfig.Namespace = ns
	buckets, err := natsutil.ExtensionPackageBuckets(ns)
	if err != nil {
		return nil, err
	}
	supID := strings.TrimSpace(opts.SupervisorID)
	if supID == "" {
		host, _ := os.Hostname()
		host = sanitizeSupervisorSegment(host)
		if host == "" {
			host = "node"
		}
		var rb [4]byte
		_, _ = rand.Read(rb[:])
		supID = fmt.Sprintf("%s-%s", host, hex.EncodeToString(rb[:]))
	}
	leaseTTL := opts.LeaseTTL
	if leaseTTL <= 0 {
		leaseTTL = 15 * time.Second
	}
	leaseRenew := opts.LeaseRenewInterval
	if leaseRenew <= 0 {
		leaseRenew = leaseTTL / 3
		if leaseRenew < 250*time.Millisecond {
			leaseRenew = 250 * time.Millisecond
		}
	}
	reconcileEvery := opts.ReconcileInterval
	if reconcileEvery <= 0 {
		reconcileEvery = 5 * time.Second
	}
	healthEvery := opts.HealthInterval
	if healthEvery <= 0 {
		healthEvery = 30 * time.Second
	}
	backoffBase := opts.BackoffBase
	if backoffBase <= 0 {
		backoffBase = 1 * time.Second
	}
	backoffMax := opts.BackoffMax
	if backoffMax <= 0 {
		backoffMax = 30 * time.Second
	}
	logf := opts.Logf
	if logf == nil {
		logf = func(string, ...any) {}
	}

	// Ensure all 6 supervisor JetStream buckets exist cleanly.
	if _, err := opts.JS.KV(buckets.Registry, true); err != nil {
		return nil, err
	}
	if _, err := opts.JS.ObjectStore(buckets.Blobs, true); err != nil {
		return nil, err
	}
	if _, err := opts.JS.KV(buckets.State, true); err != nil {
		return nil, err
	}
	if _, err := opts.JS.KVWithTTL(buckets.Leases, leaseTTL, true); err != nil {
		return nil, err
	}
	if _, err := opts.JS.KV(buckets.Checkpoint, true); err != nil {
		return nil, err
	}
	if _, err := opts.JS.KV(buckets.DLQ, true); err != nil {
		return nil, err
	}

	pkgStore, err := NewNatsPackageStoreWithClient(opts.JS, ns)
	if err != nil {
		return nil, err
	}
	extStore, err := NewKVExtensionStore(ctx, KVStoreOptions{
		Client:       opts.JS,
		ClientConfig: opts.NatsConfig,
		Env:          opts.Env,
		Bucket:       buckets.Checkpoint,
		DLQBucket:    buckets.DLQ,
		Prefix:       "ext",
	})
	if err != nil {
		return nil, err
	}

	caps := DetectRuntimeCapabilities(ctx, opts.Env)
	return &ExtensionSupervisor{
		supervisorID:   supID,
		js:             opts.JS,
		natsCfg:        opts.NatsConfig,
		buckets:        buckets,
		env:            opts.Env,
		stateDir:       opts.StateDir,
		agent:          opts.Agent,
		identity:       opts.Identity,
		protocol:       opts.Protocol,
		events:         opts.Events,
		logf:           logf,
		leaseTTL:       leaseTTL,
		leaseRenew:     leaseRenew,
		reconcileEvery: reconcileEvery,
		healthEvery:    healthEvery,
		backoffBase:    backoffBase,
		backoffMax:     backoffMax,
		pkgStore:       pkgStore,
		extStore:       extStore,
		capabilities:   caps,
		workers:        make(map[string]*managedWorker),
		reconcileCh:    make(chan struct{}, 1),
	}, nil
}

func sanitizeSupervisorSegment(s string) string {
	s = strings.ToLower(strings.TrimSpace(s))
	var b strings.Builder
	for _, r := range s {
		if (r >= 'a' && r <= 'z') || (r >= '0' && r <= '9') || r == '-' || r == '_' {
			b.WriteRune(r)
		} else if r == '.' || r == ' ' {
			b.WriteByte('-')
		}
		if b.Len() >= 24 {
			break
		}
	}
	return strings.Trim(b.String(), "-_")
}

// ID returns this supervisor node's unique identifier.
func (s *ExtensionSupervisor) ID() string { return s.supervisorID }

// Capabilities returns the runtime capabilities detected on this supervisor node.
func (s *ExtensionSupervisor) Capabilities() []RuntimeCapability {
	return slices.Clone(s.capabilities)
}

// Start boots the KV Watch reconciler, Control Bus RPC listener, lease renewer,
// and initial synchronous reconciliation pass.
func (s *ExtensionSupervisor) Start(ctx context.Context) error {
	s.mu.Lock()
	if s.running {
		s.mu.Unlock()
		return nil
	}
	runCtx, cancel := context.WithCancel(ctx)
	s.cancel = cancel
	s.doneCh = make(chan struct{})
	s.running = true
	s.mu.Unlock()

	// Subscribe to Control Bus RPCs (`<ns>.ext.ctrl.*.*`).
	ctrlSubj, err := natsutil.ExtensionControlWildcard(s.natsCfg.Namespace)
	if err != nil {
		cancel()
		return err
	}
	sub, err := s.js.Conn.Subscribe(ctrlSubj, s.handleControlMessage)
	if err != nil {
		cancel()
		return buserr.Wrap("network", "subscribe extension control bus", err)
	}
	_ = s.js.Conn.Flush()

	// Open live JetStream KV Watcher on `ABEXT_REGISTRY_<ns>` for zero-restart hot reload.
	regKV, err := s.js.KV(s.buckets.Registry, true)
	if err != nil {
		_ = sub.Unsubscribe()
		cancel()
		return err
	}
	watcher, err := regKV.WatchAll(nats.IgnoreDeletes())
	if err != nil {
		_ = sub.Unsubscribe()
		cancel()
		return buserr.Wrap("network", "watch extension registry KV", err)
	}
	// Replace with full watch including deletes/purges so uninstalls trigger immediate stop!
	_ = watcher.Stop()
	watcher, err = regKV.WatchAll()
	if err != nil {
		_ = sub.Unsubscribe()
		cancel()
		return buserr.Wrap("network", "watch extension registry KV", err)
	}

	s.mu.Lock()
	s.ctrlSub = sub
	s.watcher = watcher
	s.mu.Unlock()

	// Advertise node capabilities immediately and run initial synchronous reconciliation!
	s.publishNodeInfo(runCtx)
	s.reconcileAll(runCtx)
	s.publishNodeInfo(runCtx)

	go s.runLoop(runCtx, watcher)
	return nil
}

// Close gracefully drains all supervised extensions, releases leases, and stops background loops.
func (s *ExtensionSupervisor) Close(ctx context.Context) error {
	s.mu.Lock()
	if !s.running {
		s.mu.Unlock()
		return nil
	}
	s.running = false
	cancel := s.cancel
	doneCh := s.doneCh
	ctrlSub := s.ctrlSub
	watcher := s.watcher
	s.ctrlSub = nil
	s.watcher = nil
	s.mu.Unlock()

	if ctrlSub != nil {
		_ = ctrlSub.Unsubscribe()
	}
	if watcher != nil {
		_ = watcher.Stop()
	}
	if cancel != nil {
		cancel()
	}
	if doneCh != nil {
		select {
		case <-doneCh:
		case <-ctx.Done():
		case <-time.After(5 * time.Second):
		}
	}

	s.mu.Lock()
	names := make([]string, 0, len(s.workers))
	for n := range s.workers {
		names = append(names, n)
	}
	s.mu.Unlock()

	for _, name := range names {
		s.stopAndReleaseWorker(ctx, name, false)
	}
	// Remove node heartbeat key on clean shutdown.
	if kv, err := s.js.KV(s.buckets.State, false); err == nil {
		_ = kv.Delete("_supervisor." + s.supervisorID)
	}
	return nil
}

// Snapshot returns the current supervised extension states managed by this node.
func (s *ExtensionSupervisor) Snapshot() (loaded []string, failed map[string]string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	for name, w := range s.workers {
		switch w.fsmState {
		case FSMReady, FSMDegraded:
			loaded = append(loaded, name)
		case FSMBackoff, FSMQuarantined, FSMUnsupported:
			if w.lastError != "" {
				if failed == nil {
					failed = map[string]string{}
				}
				failed[name] = w.lastError
			}
		}
	}
	sort.Strings(loaded)
	return loaded, failed
}

func (s *ExtensionSupervisor) triggerReconcile() {
	select {
	case s.reconcileCh <- struct{}{}:
	default:
	}
}

func (s *ExtensionSupervisor) runLoop(ctx context.Context, watcher nats.KeyWatcher) {
	defer close(s.doneCh)

	leaseTick := time.NewTicker(s.leaseRenew)
	reconcileTick := time.NewTicker(s.reconcileEvery)
	healthTick := time.NewTicker(min(s.healthEvery, 5*time.Second))
	defer leaseTick.Stop()
	defer reconcileTick.Stop()
	defer healthTick.Stop()

	watchUpdates := watcher.Updates()
	for {
		select {
		case <-ctx.Done():
			return
		case entry, ok := <-watchUpdates:
			if !ok {
				watchUpdates = nil
				continue
			}
			if entry != nil {
				s.triggerReconcile()
			}
		case <-s.reconcileCh:
			s.reconcileAll(ctx)
			s.publishNodeInfo(ctx)
		case <-reconcileTick.C:
			s.reconcileAll(ctx)
			s.publishNodeInfo(ctx)
		case <-leaseTick.C:
			s.renewLeases(ctx)
			s.publishNodeInfo(ctx)
		case <-healthTick.C:
			s.probeHealth(ctx)
		}
	}
}

func recordConfigDigest(rec *InstalledExtensionRecord) string {
	if rec == nil {
		return ""
	}
	payload := map[string]any{
		"name":              rec.Name,
		"version":           rec.Version,
		"tarball_sha256":    rec.TarballSHA256,
		"entrypoint_sha256": rec.EntrypointSHA256,
		"enabled":           rec.Enabled,
		"mode":              rec.Mode,
		"rooms":             rec.Rooms,
		"markers":           rec.Markers,
		"env_vars":          rec.EnvVars,
		"supervision":       rec.Manifest.Supervision,
	}
	raw, _ := json.Marshal(payload)
	sum := sha256.Sum256(raw)
	return hex.EncodeToString(sum[:])
}

func (s *ExtensionSupervisor) reconcileAll(ctx context.Context) {
	if ctx.Err() != nil {
		return
	}
	recs, err := s.pkgStore.ListRecords(ctx)
	if err != nil {
		s.logf("WARNING: supervisor list registry failed: %s", secrets.ScrubText(err.Error()))
		return
	}
	desired := make(map[string]*InstalledExtensionRecord, len(recs))
	for _, r := range recs {
		if r != nil && r.Name != "" {
			desired[r.Name] = r
		}
	}

	// 1. Stop workers removed from registry (hot uninstall).
	s.mu.Lock()
	var removed []string
	for name := range s.workers {
		if _, ok := desired[name]; !ok {
			removed = append(removed, name)
		}
	}
	s.mu.Unlock()
	for _, name := range removed {
		s.stopAndReleaseWorker(ctx, name, true)
	}

	// 2. Reconcile each desired record in deterministic sorted order.
	names := make([]string, 0, len(desired))
	for n := range desired {
		names = append(names, n)
	}
	sort.Strings(names)
	for _, name := range names {
		s.reconcileOne(ctx, desired[name])
	}
}

func (s *ExtensionSupervisor) reconcileOne(ctx context.Context, rec *InstalledExtensionRecord) {
	if ctx.Err() != nil || rec == nil {
		return
	}
	name := rec.Name
	digest := recordConfigDigest(rec)

	s.mu.Lock()
	w, exists := s.workers[name]
	if !exists {
		w = &managedWorker{
			name:     name,
			record:   rec,
			fsmState: FSMDiscovered,
		}
		s.workers[name] = w
	}
	s.mu.Unlock()

	w.opMu.Lock()
	defer w.opMu.Unlock()

	s.mu.Lock()
	curState := w.fsmState
	curDigest := w.configDigest
	nextRetry := w.nextRetryAt
	hasHost := w.host != nil
	leaseHeld := w.leaseHeld
	s.mu.Unlock()

	// Disabled in registry -> gracefully drain & stop, release lease.
	if !rec.Enabled {
		if hasHost || leaseHeld || curState != FSMStopped {
			s.stopWorkerHost(ctx, w)
			s.releaseLease(ctx, w)
			s.mu.Lock()
			w.record = rec
			w.configDigest = digest
			w.fsmState = FSMStopped
			w.lastError = ""
			w.nextRetryAt = time.Time{}
			s.mu.Unlock()
			s.publishWorkerState(ctx, w, true)
		}
		return
	}

	// Check runtime capability BEFORE claiming lease so incompatible nodes (e.g. distroless)
	// never block capable polyglot nodes from claiming the lease!
	drv, err := ResolveRuntimeDriver(rec)
	if err != nil {
		s.markUnsupported(ctx, w, rec, digest, "unknown", err)
		return
	}
	if err := drv.CanRun(ctx, rec, s.env); err != nil {
		s.markUnsupported(ctx, w, rec, digest, drv.Kind(), err)
		return
	}

	// Quarantined workers stay halted unless config/version changed (e.g., operator deployed a fix) or unquarantine RPC ran.
	if curState == FSMQuarantined && curDigest == digest {
		return
	}

	// Backoff window still active unless config/version changed!
	if curState == FSMBackoff && curDigest == digest && time.Now().Before(nextRetry) {
		return
	}

	// Already running desired version/config and holding lease -> check pause state only.
	if hasHost && leaseHeld && curDigest == digest && (curState == FSMReady || curState == FSMPaused || curState == FSMDegraded) {
		paused, _ := s.extStore.IsPaused(ctx, name)
		wantState := curState
		if paused && curState != FSMPaused {
			wantState = FSMPaused
		} else if !paused && curState == FSMPaused {
			wantState = FSMReady
		}
		if wantState != curState {
			s.mu.Lock()
			w.fsmState = wantState
			s.mu.Unlock()
			s.publishWorkerState(ctx, w, true)
		}
		return
	}

	// Acquire or confirm distributed TTL lease in `ABEXT_LEASES_<ns>`.
	if !s.ensureLease(ctx, w) {
		// Another active supervisor owns this extension; stay cleanly standby without overwriting its state.
		if hasHost {
			s.stopWorkerHost(ctx, w)
		}
		return
	}

	// Blue/Green upgrade or initial boot!
	isUpgrade := hasHost && curDigest != "" && curDigest != digest
	s.startOrSwapWorker(ctx, w, drv, rec, digest, isUpgrade)
}

func (s *ExtensionSupervisor) markUnsupported(ctx context.Context, w *managedWorker, rec *InstalledExtensionRecord, digest, driverKind string, err error) {
	msg := secrets.ScrubText(err.Error())
	s.mu.Lock()
	wasUnsupported := w.fsmState == FSMUnsupported && w.lastError == msg
	w.record = rec
	w.configDigest = digest
	w.driverKind = driverKind
	w.fsmState = FSMUnsupported
	w.lastError = msg
	s.mu.Unlock()
	if !wasUnsupported {
		s.logf("WARNING: skipped extension %s: %s", rec.Name, msg)
	}
	// Only publish unsupported state if NO other active supervisor holds a lease on this extension!
	if !s.isLeasedByOther(ctx, rec.Name) {
		s.publishWorkerState(ctx, w, true)
	}
}

func (s *ExtensionSupervisor) startOrSwapWorker(ctx context.Context, w *managedWorker, drv RuntimeDriver, rec *InstalledExtensionRecord, digest string, isUpgrade bool) {
	oldHost := w.host
	oldExt := w.ext
	oldStop := w.watchStop

	s.setWorkerTransition(ctx, w, rec, drv.Kind(), FSMHydrating, "")
	if _, _, err := HydratePackage(ctx, s.pkgStore, rec, s.stateDir); err != nil {
		s.handleStartFailure(ctx, w, rec, digest, isUpgrade, oldHost != nil, err)
		return
	}

	s.setWorkerTransition(ctx, w, rec, drv.Kind(), FSMVerifying, "")
	ext, err := drv.Build(ctx, s.pkgStore, rec, s.stateDir, s.env)
	if err != nil {
		s.handleStartFailure(ctx, w, rec, digest, isUpgrade, oldHost != nil, err)
		return
	}

	s.setWorkerTransition(ctx, w, rec, drv.Kind(), FSMStarting, "")
	src := NewNatsEventSource(NatsEventSourceOptions{
		Name:     "nats",
		Config:   s.natsCfg,
		Env:      s.env,
		Agent:    s.agent,
		Identity: s.identity,
	})
	host := NewExtensionHost(HostOptions{
		EventSource:          src,
		Store:                s.extStore,
		Identity:             s.identity,
		Protocol:             s.protocol,
		Events:               s.events,
		AttachRuntimeOnStart: true,
	})
	if err := host.Register(ext); err != nil {
		_ = host.Close(context.Background())
		s.handleStartFailure(ctx, w, rec, digest, isUpgrade, oldHost != nil, err)
		return
	}

	s.setWorkerTransition(ctx, w, rec, drv.Kind(), FSMHandshaking, "")
	if err := host.Start(ctx); err != nil {
		if sp, ok := ext.(*SubprocessExtension); ok {
			s.mu.Lock()
			w.lastStderr = sp.RecentStderr(200)
			s.mu.Unlock()
		}
		_ = host.Close(context.Background())
		s.handleStartFailure(ctx, w, rec, digest, isUpgrade, oldHost != nil, err)
		return
	}
	startedNames, startFailed := host.StartSummary()
	if reason, bad := startFailed[rec.Name]; bad || !slices.Contains(startedNames, rec.Name) {
		if sp, ok := ext.(*SubprocessExtension); ok {
			s.mu.Lock()
			w.lastStderr = sp.RecentStderr(200)
			s.mu.Unlock()
		}
		_ = host.Close(context.Background())
		if reason == "" {
			reason = "extension failed initialize handshake"
		}
		s.handleStartFailure(ctx, w, rec, digest, isUpgrade, oldHost != nil, buserr.New("process_exited", reason))
		return
	}

	// Blue/green handoff succeeded! Gracefully drain and stop previous worker if upgrading.
	if oldStop != nil {
		close(oldStop)
	}
	if oldHost != nil {
		s.logf("supervisor blue/green swap %s -> v%s (draining previous instance)", rec.Name, rec.Version)
		drainCtx, drainCancel := context.WithTimeout(context.Background(), 5*time.Second)
		_ = oldHost.Close(drainCtx)
		drainCancel()
		_ = oldExt
	}

	watchStop := make(chan struct{})
	paused, _ := s.extStore.IsPaused(ctx, rec.Name)
	nextState := FSMReady
	if paused {
		nextState = FSMPaused
	}

	s.mu.Lock()
	w.record = rec
	w.configDigest = digest
	w.driverKind = drv.Kind()
	w.host = host
	w.ext = ext
	w.watchStop = watchStop
	w.fsmState = nextState
	w.startedAt = time.Now().UTC().Format(time.RFC3339Nano)
	w.consecutiveFailures = 0
	w.nextRetryAt = time.Time{}
	w.lastError = ""
	w.lastStderr = nil
	w.lastHealth = map[string]any{"ok": true}
	w.lastHealthAt = time.Now()
	s.mu.Unlock()

	s.logf("supervisor extension %s@%s is %s (driver=%s)", rec.Name, rec.Version, nextState, drv.Kind())
	s.publishWorkerState(ctx, w, true)

	// Watch subprocess unexpected exit reactively with zero polling delay!
	if sp, ok := ext.(*SubprocessExtension); ok {
		if exitCh := sp.ExitCh(); exitCh != nil {
			go s.watchWorkerExit(ctx, w, sp, exitCh, watchStop)
		}
	}
}

func (s *ExtensionSupervisor) watchWorkerExit(ctx context.Context, w *managedWorker, sp *SubprocessExtension, exitCh <-chan struct{}, stopCh <-chan struct{}) {
	select {
	case <-stopCh:
		return
	case <-ctx.Done():
		return
	case <-exitCh:
	}

	// Unexpected worker exit! Clean up host wrapper and advance FSM to backoff or quarantined.
	capturedStderr := sp.RecentStderr(200)
	s.mu.Lock()
	if w.ext != sp {
		s.mu.Unlock()
		return
	}
	oldHost := w.host
	w.host = nil
	w.ext = nil
	w.watchStop = nil
	if len(capturedStderr) > 0 {
		w.lastStderr = capturedStderr
	}
	rec := w.record
	s.mu.Unlock()

	if oldHost != nil {
		_ = oldHost.Close(context.Background())
	}

	detail := "extension process exited unexpectedly"
	if len(capturedStderr) > 0 {
		detail += ": " + capturedStderr[len(capturedStderr)-1]
	}
	s.recordCrashAndSchedule(ctx, w, rec, detail)
}

func (s *ExtensionSupervisor) handleStartFailure(ctx context.Context, w *managedWorker, rec *InstalledExtensionRecord, digest string, isUpgrade, hasHealthyOld bool, err error) {
	msg := secrets.ScrubText(err.Error())
	// Blue/green rollback: if an upgrade failed handshake while the previous version is still healthy,
	// keep the previous worker running and report the scrubbed upgrade error cleanly!
	if isUpgrade && hasHealthyOld {
		s.mu.Lock()
		w.fsmState = FSMDegraded
		w.lastError = "upgrade rollback (" + rec.Version + " failed): " + msg
		w.configDigest = digest // prevent tight-loop upgrade spam until record changes or restart RPC
		s.mu.Unlock()
		s.logf("WARNING: blue/green upgrade rollback for %s@%s (previous worker retained): %s", rec.Name, rec.Version, msg)
		s.publishWorkerState(ctx, w, true)
		return
	}
	s.mu.Lock()
	w.record = rec
	w.configDigest = digest
	s.mu.Unlock()
	s.recordCrashAndSchedule(ctx, w, rec, msg)
}

func (s *ExtensionSupervisor) recordCrashAndSchedule(ctx context.Context, w *managedWorker, rec *InstalledExtensionRecord, detail string) {
	sup := EffectiveSupervision(rec)
	now := time.Now()
	cutoff := now.Add(-1 * time.Minute)

	s.mu.Lock()
	w.restartsTotal++
	w.consecutiveFailures++
	w.lastError = secrets.ScrubText(detail)
	kept := make([]time.Time, 0, len(w.crashTimes)+1)
	for _, t := range w.crashTimes {
		if t.After(cutoff) {
			kept = append(kept, t)
		}
	}
	kept = append(kept, now)
	w.crashTimes = kept

	if sup.RestartPolicy == "never" {
		w.fsmState = FSMStopped
		w.nextRetryAt = time.Time{}
	} else if len(w.crashTimes) >= sup.MaxRestartsPerMinute {
		w.fsmState = FSMQuarantined
		w.nextRetryAt = time.Time{}
		s.logf("WARNING: extension %s QUARANTINED after %d crashes in 60s: %s", w.name, len(w.crashTimes), w.lastError)
	} else {
		delay := s.backoffBase
		for i := 1; i < w.consecutiveFailures && delay < s.backoffMax; i++ {
			delay *= 2
			if delay > s.backoffMax {
				delay = s.backoffMax
			}
		}
		w.fsmState = FSMBackoff
		w.nextRetryAt = now.Add(delay)
		s.logf("WARNING: extension %s crashed (%s); backing off %s (attempt=%d)", w.name, w.lastError, delay, w.consecutiveFailures)
		go func(wait time.Duration) {
			timer := time.NewTimer(wait)
			defer timer.Stop()
			select {
			case <-timer.C:
				s.triggerReconcile()
			case <-ctx.Done():
			}
		}(delay)
	}
	s.mu.Unlock()
	s.publishWorkerState(ctx, w, true)
}

func (s *ExtensionSupervisor) setWorkerTransition(ctx context.Context, w *managedWorker, rec *InstalledExtensionRecord, driverKind string, st FSMState, errMsg string) {
	s.mu.Lock()
	w.record = rec
	w.driverKind = driverKind
	w.fsmState = st
	if errMsg != "" {
		w.lastError = secrets.ScrubText(errMsg)
	}
	s.mu.Unlock()
	s.publishWorkerState(ctx, w, false)
}

func (s *ExtensionSupervisor) stopWorkerHost(ctx context.Context, w *managedWorker) {
	s.mu.Lock()
	host := w.host
	stopCh := w.watchStop
	w.host = nil
	w.ext = nil
	w.watchStop = nil
	if host != nil {
		w.fsmState = FSMDraining
	}
	s.mu.Unlock()

	if stopCh != nil {
		close(stopCh)
	}
	if host != nil {
		s.publishWorkerState(ctx, w, false)
		drainCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
		_ = host.Close(drainCtx)
		cancel()
	}
}

func (s *ExtensionSupervisor) stopAndReleaseWorker(ctx context.Context, name string, deleteState bool) {
	s.mu.Lock()
	w, ok := s.workers[name]
	if ok && deleteState {
		delete(s.workers, name)
	}
	s.mu.Unlock()
	if !ok {
		return
	}
	w.opMu.Lock()
	defer w.opMu.Unlock()
	s.stopWorkerHost(ctx, w)
	s.releaseLease(ctx, w)
	if deleteState {
		if kv, err := s.js.KV(s.buckets.State, false); err == nil {
			_ = kv.Purge(name)
		}
	} else {
		s.mu.Lock()
		w.fsmState = FSMStopped
		s.mu.Unlock()
		s.publishWorkerState(ctx, w, true)
	}
}

func (s *ExtensionSupervisor) isLeasedByOther(_ context.Context, name string) bool {
	kv, err := s.js.KVWithTTL(s.buckets.Leases, s.leaseTTL, false)
	if err != nil {
		return false
	}
	ent, err := kv.Get(name)
	if err != nil || ent == nil {
		return false
	}
	var l ExtensionLease
	if json.Unmarshal(ent.Value(), &l) == nil && l.SupervisorID != "" && l.SupervisorID != s.supervisorID {
		return true
	}
	return false
}

func (s *ExtensionSupervisor) ensureLease(_ context.Context, w *managedWorker) bool {
	kv, err := s.js.KVWithTTL(s.buckets.Leases, s.leaseTTL, true)
	if err != nil {
		return false
	}
	now := time.Now().UTC().Format(time.RFC3339Nano)
	s.mu.Lock()
	held := w.leaseHeld
	rev := w.leaseRev
	acq := w.leaseAcquiredAt
	s.mu.Unlock()

	if acq == "" {
		acq = now
	}
	raw, _ := json.Marshal(ExtensionLease{
		SupervisorID: s.supervisorID,
		Extension:    w.name,
		AcquiredAt:   acq,
		RenewedAt:    now,
	})
	if held && rev > 0 {
		newRev, uErr := kv.Update(w.name, raw, rev)
		if uErr == nil {
			s.mu.Lock()
			w.leaseRev = newRev
			w.leaseHeld = true
			s.mu.Unlock()
			return true
		}
	}
	newRev, cErr := kv.Create(w.name, raw)
	if cErr == nil {
		s.mu.Lock()
		w.leaseRev = newRev
		w.leaseHeld = true
		w.leaseAcquiredAt = now
		s.mu.Unlock()
		return true
	}
	// Check if we already own it (e.g. after reconnect).
	ent, gErr := kv.Get(w.name)
	if gErr == nil && ent != nil {
		var l ExtensionLease
		if json.Unmarshal(ent.Value(), &l) == nil && l.SupervisorID == s.supervisorID {
			if uRev, uErr := kv.Update(w.name, raw, ent.Revision()); uErr == nil {
				s.mu.Lock()
				w.leaseRev = uRev
				w.leaseHeld = true
				w.leaseAcquiredAt = l.AcquiredAt
				s.mu.Unlock()
				return true
			}
		}
	}
	s.mu.Lock()
	w.leaseHeld = false
	w.leaseRev = 0
	s.mu.Unlock()
	return false
}

func (s *ExtensionSupervisor) releaseLease(_ context.Context, w *managedWorker) {
	s.mu.Lock()
	held := w.leaseHeld
	w.leaseHeld = false
	w.leaseRev = 0
	s.mu.Unlock()
	if !held {
		return
	}
	if kv, err := s.js.KVWithTTL(s.buckets.Leases, s.leaseTTL, false); err == nil {
		if ent, gErr := kv.Get(w.name); gErr == nil && ent != nil {
			var l ExtensionLease
			if json.Unmarshal(ent.Value(), &l) == nil && l.SupervisorID == s.supervisorID {
				_ = kv.Delete(w.name)
			}
		}
	}
}

func (s *ExtensionSupervisor) renewLeases(ctx context.Context) {
	s.mu.Lock()
	var heldWorkers []*managedWorker
	for _, w := range s.workers {
		if w.leaseHeld {
			heldWorkers = append(heldWorkers, w)
		}
	}
	s.mu.Unlock()

	for _, w := range heldWorkers {
		if !s.ensureLease(ctx, w) {
			s.logf("WARNING: lost distributed lease for extension %s; stopping local worker", w.name)
			s.stopWorkerHost(ctx, w)
		}
	}
}

func (s *ExtensionSupervisor) probeHealth(ctx context.Context) {
	now := time.Now()
	s.mu.Lock()
	var toProbe []*managedWorker
	for _, w := range s.workers {
		if w.host != nil && w.ext != nil && (w.fsmState == FSMReady || w.fsmState == FSMDegraded) {
			interval := time.Duration(EffectiveSupervision(w.record).HealthIntervalSeconds) * time.Second
			if s.healthEvery > 0 && s.healthEvery < interval {
				interval = s.healthEvery
			}
			if now.Sub(w.lastHealthAt) >= interval {
				toProbe = append(toProbe, w)
			}
		}
	}
	s.mu.Unlock()

	for _, w := range toProbe {
		s.mu.Lock()
		ext := w.ext
		s.mu.Unlock()
		if ext == nil {
			continue
		}
		hCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
		rep, err := ext.Health(hCtx)
		cancel()

		s.mu.Lock()
		w.lastHealthAt = time.Now()
		if err != nil || (rep != nil && rep["ok"] == false) {
			if w.fsmState == FSMReady {
				w.fsmState = FSMDegraded
			}
			if err != nil {
				w.lastError = secrets.ScrubText(err.Error())
			} else if d, _ := rep["detail"].(string); d != "" {
				w.lastError = secrets.ScrubText(d)
			}
		} else {
			if w.fsmState == FSMDegraded {
				w.fsmState = FSMReady
				w.lastError = ""
			}
		}
		if rep != nil {
			w.lastHealth = rep
		}
		s.mu.Unlock()
		s.publishWorkerState(ctx, w, true)
	}
}

func (s *ExtensionSupervisor) buildWorkerState(ctx context.Context, w *managedWorker, includeStoreStats bool) SupervisedExtensionState {
	s.mu.Lock()
	rec := w.record
	st := SupervisedExtensionState{
		Name:                w.name,
		SupervisorID:        s.supervisorID,
		FSMState:            w.fsmState,
		Driver:              w.driverKind,
		StartedAt:           w.startedAt,
		UpdatedAt:           time.Now().UTC().Format(time.RFC3339Nano),
		RestartsTotal:       w.restartsTotal,
		ConsecutiveFailures: w.consecutiveFailures,
		LastError:           w.lastError,
		Health:              w.lastHealth,
	}
	if !w.nextRetryAt.IsZero() {
		st.NextRetryAt = w.nextRetryAt.UTC().Format(time.RFC3339Nano)
	}
	if rec != nil {
		st.Version = rec.Version
		st.Repository = rec.Repository
		st.ReleaseTag = rec.ReleaseTag
		st.Enabled = rec.Enabled
		st.Mode = rec.Mode
		if st.Mode == "" {
			st.Mode = rec.Manifest.DefaultMode
		}
		st.Runtime = rec.Manifest.Runtime.Command
		st.Rooms = slices.Clone(rec.Rooms)
		st.Markers = slices.Clone(rec.Markers)
		st.EnvVars = slices.Clone(rec.EnvVars)
		st.TarballSHA256 = rec.TarballSHA256
		st.EntrypointSHA256 = rec.EntrypointSHA256
	}
	if sp, ok := w.ext.(*SubprocessExtension); ok {
		st.PID = sp.PID()
		st.RecentStderr = sp.RecentStderr(50)
	} else if len(w.lastStderr) > 0 {
		start := 0
		if len(w.lastStderr) > 50 {
			start = len(w.lastStderr) - 50
		}
		st.RecentStderr = slices.Clone(w.lastStderr[start:])
	}
	s.mu.Unlock()

	if includeStoreStats {
		if cp, err := s.extStore.GetCheckpoint(ctx, w.name); err == nil {
			st.LastSeq = cp.Seq
		}
		if paused, err := s.extStore.IsPaused(ctx, w.name); err == nil {
			st.Paused = paused
		}
		if dlq, err := s.extStore.ListDeadLetters(ctx, w.name, 0); err == nil {
			st.DLQCount = len(dlq)
		}
	}
	return st
}

func (s *ExtensionSupervisor) publishWorkerState(ctx context.Context, w *managedWorker, includeStoreStats bool) {
	kv, err := s.js.KV(s.buckets.State, true)
	if err != nil {
		return
	}
	st := s.buildWorkerState(ctx, w, includeStoreStats)
	raw, err := json.Marshal(secrets.RedactDeep(st))
	if err != nil {
		return
	}
	_, _ = kv.Put(w.name, raw)
}

func (s *ExtensionSupervisor) publishNodeInfo(_ context.Context) {
	kv, err := s.js.KV(s.buckets.State, true)
	if err != nil {
		return
	}
	s.mu.Lock()
	var leases []string
	for name, w := range s.workers {
		if w.leaseHeld {
			leases = append(leases, name)
		}
	}
	s.mu.Unlock()
	sort.Strings(leases)
	if leases == nil {
		leases = []string{}
	}
	info := SupervisorNodeInfo{
		SupervisorID: s.supervisorID,
		Version:      version.Version,
		Namespace:    s.natsCfg.Namespace,
		Capabilities: s.capabilities,
		ActiveLeases: leases,
		UpdatedAt:    time.Now().UTC().Format(time.RFC3339Nano),
	}
	raw, err := json.Marshal(info)
	if err != nil {
		return
	}
	_, _ = kv.Put("_supervisor."+s.supervisorID, raw)
}

// handleControlMessage processes Control Bus Request-Reply RPCs on `<ns>.ext.ctrl.<name>.<op>`.
func (s *ExtensionSupervisor) handleControlMessage(msg *nats.Msg) {
	if msg == nil || msg.Reply == "" {
		return
	}
	parts := strings.Split(msg.Subject, ".")
	// <ns>.ext.ctrl.<name>.<op>
	if len(parts) < 5 {
		return
	}
	name := parts[len(parts)-2]
	op := parts[len(parts)-1]

	var params map[string]any
	if len(msg.Data) > 0 {
		_ = json.Unmarshal(msg.Data, &params)
	}
	if params == nil {
		params = map[string]any{}
	}

	s.mu.Lock()
	w, exists := s.workers[name]
	leaseHeld := exists && w.leaseHeld
	s.mu.Unlock()

	// Only respond if we hold the active lease OR no other node holds a lease on this extension.
	if !leaseHeld && s.isLeasedByOther(context.Background(), name) {
		return
	}
	if !exists && op != "dlq_purge" {
		return
	}

	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()

	var resp map[string]any
	switch op {
	case "restart":
		w.opMu.Lock()
		s.stopWorkerHost(ctx, w)
		s.mu.Lock()
		w.consecutiveFailures = 0
		w.crashTimes = nil
		w.nextRetryAt = time.Time{}
		w.lastError = ""
		w.configDigest = ""
		w.fsmState = FSMDiscovered
		s.mu.Unlock()
		w.opMu.Unlock()
		if latest, lErr := s.pkgStore.GetRecord(ctx, name); lErr == nil && latest != nil {
			s.reconcileOne(ctx, latest)
		} else if w.record != nil {
			s.reconcileOne(ctx, w.record)
		}
		resp = map[string]any{"ok": true, "action": "restart", "state": s.buildWorkerState(ctx, w, true)}

	case "unquarantine":
		w.opMu.Lock()
		s.mu.Lock()
		w.consecutiveFailures = 0
		w.crashTimes = nil
		w.nextRetryAt = time.Time{}
		w.lastError = ""
		w.configDigest = ""
		if w.fsmState == FSMQuarantined || w.fsmState == FSMBackoff {
			w.fsmState = FSMDiscovered
		}
		s.mu.Unlock()
		w.opMu.Unlock()
		if latest, lErr := s.pkgStore.GetRecord(ctx, name); lErr == nil && latest != nil {
			s.reconcileOne(ctx, latest)
		} else if w.record != nil {
			s.reconcileOne(ctx, w.record)
		}
		resp = map[string]any{"ok": true, "action": "unquarantine", "state": s.buildWorkerState(ctx, w, true)}

	case "logs":
		limit := 100
		if v, ok := params["lines"].(float64); ok && int(v) > 0 {
			limit = int(v)
		}
		var lines []string
		s.mu.Lock()
		if sp, ok := w.ext.(*SubprocessExtension); ok {
			lines = sp.RecentStderr(limit)
		} else if len(w.lastStderr) > 0 {
			start := 0
			if limit > 0 && len(w.lastStderr) > limit {
				start = len(w.lastStderr) - limit
			}
			lines = slices.Clone(w.lastStderr[start:])
		}
		fsm := w.fsmState
		s.mu.Unlock()
		if lines == nil {
			lines = []string{}
		}
		resp = map[string]any{
			"ok":            true,
			"name":          name,
			"supervisor_id": s.supervisorID,
			"fsm_state":     fsm,
			"lines":         lines,
		}

	case "health":
		s.mu.Lock()
		ext := w.ext
		s.mu.Unlock()
		if ext == nil {
			resp = map[string]any{"ok": false, "name": name, "fsm_state": w.fsmState, "detail": w.lastError}
		} else {
			h, err := ext.Health(ctx)
			if err != nil {
				resp = map[string]any{"ok": false, "name": name, "error": secrets.ScrubText(err.Error())}
			} else {
				s.mu.Lock()
				w.lastHealth = h
				w.lastHealthAt = time.Now()
				s.mu.Unlock()
				s.publishWorkerState(ctx, w, true)
				resp = map[string]any{"ok": h["ok"] != false, "name": name, "health": h, "state": s.buildWorkerState(ctx, w, true)}
			}
		}

	case "drain":
		w.opMu.Lock()
		s.stopWorkerHost(ctx, w)
		s.releaseLease(ctx, w)
		s.mu.Lock()
		w.fsmState = FSMStopped
		s.mu.Unlock()
		w.opMu.Unlock()
		s.publishWorkerState(ctx, w, true)
		resp = map[string]any{"ok": true, "action": "drain", "name": name, "fsm_state": FSMStopped}

	case "dlq_replay":
		s.mu.Lock()
		host := w.host
		s.mu.Unlock()
		if host == nil {
			resp = map[string]any{"ok": false, "error": "extension is not running"}
		} else {
			idFilter, _ := params["id"].(string)
			lim := 0
			if v, ok := params["limit"].(float64); ok && int(v) > 0 {
				lim = int(v)
			}
			r, err := host.ReplayDeadLetters(ctx, name, idFilter, lim)
			if err != nil {
				resp = map[string]any{"ok": false, "error": secrets.ScrubText(err.Error())}
			} else {
				s.publishWorkerState(ctx, w, true)
				resp = map[string]any{"ok": true, "action": "dlq_replay", "result": r}
			}
		}

	case "dlq_purge":
		n, err := s.extStore.ClearDeadLetters(ctx, name)
		if err != nil {
			resp = map[string]any{"ok": false, "error": secrets.ScrubText(err.Error())}
		} else {
			if exists {
				s.publishWorkerState(ctx, w, true)
			}
			resp = map[string]any{"ok": true, "action": "dlq_purge", "name": name, "purged": n}
		}

	default:
		resp = map[string]any{"ok": false, "error": "unknown control bus op " + op}
	}

	raw, _ := json.Marshal(secrets.RedactDeep(resp))
	_ = msg.Respond(raw)
}

// ControlExtension sends a Request-Reply RPC to the active ExtensionSupervisor over `<ns>.ext.ctrl.<name>.<op>`.
func ControlExtension(ctx context.Context, js *natsutil.JSClient, namespace, name, op string, params map[string]any) (map[string]any, error) {
	if js == nil || js.Conn == nil {
		return nil, buserr.New("unavailable", "NATS connection is required for extension control bus RPCs")
	}
	subj, err := natsutil.ExtensionControlSubject(namespace, name, op)
	if err != nil {
		return nil, err
	}
	var payload []byte
	if len(params) > 0 {
		payload, err = json.Marshal(params)
		if err != nil {
			return nil, err
		}
	}
	reqCtx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	reply, err := js.Conn.RequestWithContext(reqCtx, subj, payload)
	if err != nil {
		if stderrors.Is(err, nats.ErrNoResponders) {
			return nil, buserr.New("unavailable", fmt.Sprintf("no active ExtensionSupervisor responding for %s.%s (ensure agent-bus service or nats serve is running)", name, op))
		}
		return nil, buserr.Wrap("network", fmt.Sprintf("extension control RPC %s.%s failed", name, op), err)
	}
	var out map[string]any
	if err := json.Unmarshal(reply.Data, &out); err != nil {
		return nil, buserr.Wrap("bad_extension", "decode control RPC response", err)
	}
	return out, nil
}

// ListSupervisorSnapshots reads all live supervisor node heartbeats and supervised extension states from `ABEXT_STATE_<ns>`.
func ListSupervisorSnapshots(ctx context.Context, js *natsutil.JSClient, namespace string) (nodes []SupervisorNodeInfo, states map[string]SupervisedExtensionState, err error) {
	nodes = []SupervisorNodeInfo{}
	states = map[string]SupervisedExtensionState{}
	if js == nil {
		return nodes, states, nil
	}
	buckets, err := natsutil.ExtensionPackageBuckets(namespace)
	if err != nil {
		return nil, nil, err
	}
	kv, err := js.KV(buckets.State, false)
	if err != nil {
		if isNatsBucketNotFound(err) {
			return nodes, states, nil
		}
		return nil, nil, err
	}
	keys, err := js.ListKVKeys(ctx, buckets.State, "")
	if err != nil {
		if isNatsBucketNotFound(err) {
			return nodes, states, nil
		}
		return nil, nil, err
	}
	sort.Strings(keys)
	for _, k := range keys {
		ent, gErr := kv.Get(k)
		if gErr != nil || ent == nil {
			continue
		}
		if strings.HasPrefix(k, "_supervisor.") {
			var n SupervisorNodeInfo
			if json.Unmarshal(ent.Value(), &n) == nil && n.SupervisorID != "" {
				nodes = append(nodes, n)
			}
			continue
		}
		var st SupervisedExtensionState
		if json.Unmarshal(ent.Value(), &st) == nil && st.Name != "" {
			states[st.Name] = st
		}
	}
	return nodes, states, nil
}
