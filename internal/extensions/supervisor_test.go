package extensions

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	natsserver "github.com/nats-io/nats-server/v2/server"

	"github.com/ryanhelms/agent-bus/internal/natsutil"
)

func waitUntil(t *testing.T, timeout time.Duration, cond func() bool, desc string) {
	t.Helper()
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		if cond() {
			return
		}
		time.Sleep(40 * time.Millisecond)
	}
	t.Fatalf("timed out after %s waiting for: %s", timeout, desc)
}

func startSupervisorTestNats(t *testing.T) (*natsserver.Server, *natsutil.JSClient) {
	t.Helper()
	nsrv, err := natsserver.NewServer(&natsserver.Options{
		Host:      "127.0.0.1",
		Port:      -1,
		JetStream: true,
		StoreDir:  t.TempDir(),
	})
	if err != nil {
		t.Fatal(err)
	}
	go nsrv.Start()
	if !nsrv.ReadyForConnections(10 * time.Second) {
		t.Fatal("test nats not ready")
	}
	t.Cleanup(func() { nsrv.Shutdown() })

	js, err := natsutil.OpenJetStream(context.Background(), natsutil.ClientConfig{
		Servers:   []string{nsrv.ClientURL()},
		Namespace: "suptest",
		Provision: true,
	}, nil)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { js.Close() })
	return nsrv, js
}

const supervisorHealthyWorker = `
import readline from "node:readline";
console.error("worker boot ok; leak_check=" + "ghp" + "_" + "1234567890abcdefghijklmnopqrstuvwxyz1234");
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const s = line.trim();
  if (!s) return;
  const req = JSON.parse(s);
  if (req.method === "initialize") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: { protocol_version: 1, capabilities: { replicate: true, ingest: true, rooms: true, tap: true } } }) + "\n");
  } else if (req.method === "health") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: { ok: true, worker: "sup-v1" } }) + "\n");
  } else if (req.method === "shutdown") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: { ok: true } }) + "\n");
    process.exit(0);
  } else {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: { ok: true } }) + "\n");
  }
});
`

const supervisorCrashingWorker = `
console.error("fatal crash trigger");
process.exit(2);
`

func TestExtensionSupervisorHotInstallUpgradeRollbackLogsAndControlBus(t *testing.T) {
	if _, err := ResolveVerifiedRuntimeCommand(context.Background(), "node", "18.0.0", nil); err != nil {
		t.Skip("node not available")
	}
	ctx := context.Background()
	nsrv, js := startSupervisorTestNats(t)
	stateDir := t.TempDir()

	sup, err := NewExtensionSupervisor(ctx, SupervisorOptions{
		SupervisorID:       "sup-alpha",
		JS:                 js,
		NatsConfig:         natsutil.ClientConfig{Servers: []string{nsrv.ClientURL()}, Namespace: "suptest", Provision: true},
		StateDir:           stateDir,
		Logf:               t.Logf,
		LeaseTTL:           4 * time.Second,
		LeaseRenewInterval: 1 * time.Second,
		ReconcileInterval: 500 * time.Millisecond,
		BackoffBase:       100 * time.Millisecond,
		BackoffMax:        300 * time.Millisecond,
	})
	if err != nil {
		t.Fatalf("NewExtensionSupervisor: %v", err)
	}
	if err := sup.Start(ctx); err != nil {
		t.Fatalf("sup.Start: %v", err)
	}
	defer func() { _ = sup.Close(context.Background()) }()

	// 1. Hot-install v0.1.0 while supervisor is already running (zero server restart!).
	store, err := NewNatsPackageStoreWithClient(js, "suptest")
	if err != nil {
		t.Fatal(err)
	}
	pm := &PackageManager{Store: store, StateDir: t.TempDir()}

	srvV1 := startMockExtensionReleaseServer(t, "example/sup-ext", "v0.1.0", "0.1.0", "sup-bridge", []byte(supervisorHealthyWorker), false)
	defer srvV1.Close()
	if _, err := pm.Install(ctx, InstallPackageOptions{
		Spec:       "example/sup-ext@v0.1.0",
		Enabled:    true,
		APIBaseURL: srvV1.URL,
		AllowHTTP:  true,
	}); err != nil {
		t.Fatalf("Install v0.1.0: %v", err)
	}

	waitUntil(t, 4*time.Second, func() bool {
		nodes, states, err := ListSupervisorSnapshots(ctx, js, "suptest")
		if err != nil || len(nodes) == 0 {
			return false
		}
		st, ok := states["sup-bridge"]
		return ok && st.FSMState == FSMReady && st.Version == "0.1.0" && st.PID > 0
	}, "hot-installed sup-bridge reaching FSMReady")

	// 2. Control Bus RPC: logs must return scrubbed stderr (zero raw GitHub token leak!).
	logsRes, err := ControlExtension(ctx, js, "suptest", "sup-bridge", "logs", map[string]any{"lines": 20})
	if err != nil || logsRes["ok"] != true {
		t.Fatalf("ControlExtension logs failed: res=%+v err=%v", logsRes, err)
	}
	rawLines, _ := logsRes["lines"].([]any)
	joined := ""
	for _, l := range rawLines {
		joined += l.(string) + "\n"
	}
	if !strings.Contains(joined, "worker boot ok") {
		t.Fatalf("expected stderr line captured in logs RPC, got %q", joined)
	}
	if strings.Contains(joined, "ghp"+"_1234567890") {
		t.Fatalf("expected secret token scrubbed in stderr ring buffer, got %q", joined)
	}

	// 3. Hot config update (UpdateConfig) + Blue/Green Upgrade v0.1.0 -> v0.2.0!
	if _, err := pm.UpdateConfig(ctx, "sup-bridge", UpdateConfigOptions{
		Mode:       ModeTap,
		Rooms:      []string{"ops-*"},
		SetRooms:   true,
		Markers:    []string{"DECISION"},
		SetMarkers: true,
	}); err != nil {
		t.Fatalf("UpdateConfig: %v", err)
	}
	waitUntil(t, 10*time.Second, func() bool {
		_, states, _ := ListSupervisorSnapshots(ctx, js, "suptest")
		st := states["sup-bridge"]
		return st.FSMState == FSMReady && st.Mode == ModeTap && len(st.Rooms) == 1 && st.Rooms[0] == "ops-*"
	}, "hot config update reflected in ABEXT_STATE")

	// 4. Blue/Green upgrade to broken v0.2.0 must rollback and retain running worker in FSMDegraded!
	srvBad := startMockExtensionReleaseServer(t, "example/sup-ext", "v0.2.0", "0.2.0", "sup-bridge", []byte(supervisorCrashingWorker), false)
	defer srvBad.Close()
	if _, err := pm.Upgrade(ctx, "sup-bridge@v0.2.0", InstallPackageOptions{
		APIBaseURL: srvBad.URL,
		AllowHTTP:  true,
	}); err != nil {
		t.Fatalf("Upgrade to crashing v0.2.0: %v", err)
	}
	waitUntil(t, 10*time.Second, func() bool {
		_, states, _ := ListSupervisorSnapshots(ctx, js, "suptest")
		st := states["sup-bridge"]
		return st.FSMState == FSMDegraded && strings.Contains(st.LastError, "upgrade rollback") && st.PID > 0
	}, "blue/green rollback keeping healthy worker alive on broken upgrade")

	// 5. Hot uninstall stops worker and removes state cleanly.
	if _, err := pm.Uninstall(ctx, "sup-bridge", true); err != nil {
		t.Fatalf("Uninstall: %v", err)
	}
	waitUntil(t, 10*time.Second, func() bool {
		_, states, _ := ListSupervisorSnapshots(ctx, js, "suptest")
		_, exists := states["sup-bridge"]
		return !exists
	}, "hot uninstall removing worker state")
}

func TestExtensionSupervisorQuarantineAndDistributedLeaseFailover(t *testing.T) {
	if _, err := ResolveVerifiedRuntimeCommand(context.Background(), "node", "18.0.0", nil); err != nil {
		t.Skip("node not available")
	}
	ctx := context.Background()
	nsrv, js := startSupervisorTestNats(t)
	store, err := NewNatsPackageStoreWithClient(js, "suptest")
	if err != nil {
		t.Fatal(err)
	}
	pm := &PackageManager{Store: store, StateDir: t.TempDir()}

	// 1. Seed a crashing extension with max_restarts_per_minute=2 so it quarantines quickly!
	srvCrash := startMockExtensionReleaseServer(t, "example/crash-ext", "v0.1.0", "0.1.0", "crash-bridge", []byte(supervisorCrashingWorker), false)
	defer srvCrash.Close()
	resCrash, err := pm.Install(ctx, InstallPackageOptions{
		Spec:       "example/crash-ext@v0.1.0",
		Enabled:    true,
		APIBaseURL: srvCrash.URL,
		AllowHTTP:  true,
	})
	if err != nil {
		t.Fatal(err)
	}
	resCrash.Record.Manifest.Supervision = &ExtensionSupervisionSpec{
		RestartPolicy:        "permanent",
		MaxRestartsPerMinute: 2,
	}
	if _, err := store.UpdateRecord(ctx, resCrash.Record); err != nil {
		t.Fatal(err)
	}

	// Also install a healthy extension to verify competing-supervisor lease exclusion + failover!
	srvGood := startMockExtensionReleaseServer(t, "example/ha-ext", "v0.1.0", "0.1.0", "ha-bridge", []byte(supervisorHealthyWorker), false)
	defer srvGood.Close()
	if _, err := pm.Install(ctx, InstallPackageOptions{
		Spec:       "example/ha-ext@v0.1.0",
		Enabled:    true,
		APIBaseURL: srvGood.URL,
		AllowHTTP:  true,
	}); err != nil {
		t.Fatal(err)
	}

	jsA, err := natsutil.OpenJetStream(ctx, natsutil.ClientConfig{Servers: []string{nsrv.ClientURL()}, Namespace: "suptest", Provision: true}, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer jsA.Close()
	jsB, err := natsutil.OpenJetStream(ctx, natsutil.ClientConfig{Servers: []string{nsrv.ClientURL()}, Namespace: "suptest", Provision: true}, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer jsB.Close()

	supA, err := NewExtensionSupervisor(ctx, SupervisorOptions{
		SupervisorID:       "sup-node-a",
		JS:                 jsA,
		NatsConfig:         natsutil.ClientConfig{Servers: []string{nsrv.ClientURL()}, Namespace: "suptest", Provision: true},
		StateDir:           filepath.Join(t.TempDir(), "a"),
		LeaseTTL:           2 * time.Second,
		LeaseRenewInterval: 500 * time.Millisecond,
		ReconcileInterval:  300 * time.Millisecond,
		BackoffBase:        80 * time.Millisecond,
		BackoffMax:         150 * time.Millisecond,
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := supA.Start(ctx); err != nil {
		t.Fatal(err)
	}

	// Wait for crash-bridge to hit QUARANTINED and ha-bridge to be READY on sup-node-a!
	waitUntil(t, 10*time.Second, func() bool {
		_, states, _ := ListSupervisorSnapshots(ctx, js, "suptest")
		c := states["crash-bridge"]
		h := states["ha-bridge"]
		return c.FSMState == FSMQuarantined && h.FSMState == FSMReady && h.SupervisorID == "sup-node-a"
	}, "crash-bridge quarantined & ha-bridge owned by sup-node-a")

	// Start competing Supervisor B -> must NOT steal ha-bridge while Supervisor A is alive!
	supB, err := NewExtensionSupervisor(ctx, SupervisorOptions{
		SupervisorID:       "sup-node-b",
		JS:                 jsB,
		NatsConfig:         natsutil.ClientConfig{Servers: []string{nsrv.ClientURL()}, Namespace: "suptest", Provision: true},
		StateDir:           filepath.Join(t.TempDir(), "b"),
		LeaseTTL:           2 * time.Second,
		LeaseRenewInterval: 500 * time.Millisecond,
		ReconcileInterval:  300 * time.Millisecond,
		BackoffBase:        80 * time.Millisecond,
		BackoffMax:         150 * time.Millisecond,
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := supB.Start(ctx); err != nil {
		t.Fatal(err)
	}
	defer func() { _ = supB.Close(context.Background()) }()

	time.Sleep(600 * time.Millisecond)
	_, statesBefore, _ := ListSupervisorSnapshots(ctx, js, "suptest")
	if statesBefore["ha-bridge"].SupervisorID != "sup-node-a" {
		t.Fatalf("expected sup-node-a to keep lease while alive, got %+v", statesBefore["ha-bridge"])
	}

	// Shut down Supervisor A cleanly -> Supervisor B must acquire the lease and bring ha-bridge READY!
	_ = supA.Close(context.Background())
	waitUntil(t, 10*time.Second, func() bool {
		_, states, _ := ListSupervisorSnapshots(ctx, js, "suptest")
		h := states["ha-bridge"]
		return h.FSMState == FSMReady && h.SupervisorID == "sup-node-b" && h.PID > 0
	}, "sup-node-b taking over ha-bridge lease after sup-node-a exit")

	// Verify Control Bus unquarantine RPC clears quarantine cleanly after fixing crash-bridge!
	srvFixed := startMockExtensionReleaseServer(t, "example/crash-ext", "v0.2.0", "0.2.0", "crash-bridge", []byte(supervisorHealthyWorker), false)
	defer srvFixed.Close()
	if _, err := pm.Upgrade(ctx, "crash-bridge@v0.2.0", InstallPackageOptions{
		APIBaseURL: srvFixed.URL,
		AllowHTTP:  true,
	}); err != nil {
		t.Fatal(err)
	}
	unqRes, err := ControlExtension(ctx, js, "suptest", "crash-bridge", "unquarantine", nil)
	if err != nil || unqRes["ok"] != true {
		t.Fatalf("unquarantine RPC failed: res=%+v err=%v", unqRes, err)
	}
	waitUntil(t, 10*time.Second, func() bool {
		_, states, _ := ListSupervisorSnapshots(ctx, js, "suptest")
		return states["crash-bridge"].FSMState == FSMReady
	}, "crash-bridge recovering to FSMReady after unquarantine")

	_ = os.DevNull
}

func TestValidateExtensionManifestSupervisionPolicyNormalizationAndErrors(t *testing.T) {
	base := func(rp, netMode string) ExtensionManifest {
		return ExtensionManifest{
			SchemaVersion:   2,
			Name:            "norm-ext",
			Version:         "0.1.0",
			ProtocolVersion: SubprocessProtocolVersion,
			Repository:      "example/norm-ext",
			ReleaseTag:      "v0.1.0",
			Type:            "subprocess",
			DefaultMode:     ModeTap,
			Runtime: ExtensionRuntimeSpec{
				Kind:       "subprocess",
				Command:    "node",
				Entrypoint: "scripts/worker.mjs",
			},
			Supervision: &ExtensionSupervisionSpec{
				RestartPolicy: rp,
				Network:       netMode,
			},
			Artifact: ExtensionArtifactSpec{
				Filename:         "norm-ext-v0.1.0.tar.gz",
				SHA256:           strings.Repeat("a", 64),
				EntrypointSHA256: strings.Repeat("b", 64),
			},
		}
	}

	// "on-failure" normalizes cleanly to "transient".
	m := base("on-failure", "default")
	if err := ValidateExtensionManifest(&m); err != nil {
		t.Fatalf("expected restart_policy=on-failure to normalize cleanly, got %v", err)
	}
	if m.Supervision.RestartPolicy != "transient" {
		t.Fatalf("expected normalized restart_policy=transient, got %q", m.Supervision.RestartPolicy)
	}

	// Invalid restart_policy error must clearly list expected values.
	badRP := base("bogus", "default")
	err := ValidateExtensionManifest(&badRP)
	if err == nil || !strings.Contains(err.Error(), "permanent") || !strings.Contains(err.Error(), "transient") || !strings.Contains(err.Error(), "never") {
		t.Fatalf("expected invalid restart_policy error to list valid options, got %v", err)
	}

	// Invalid network error must clearly list expected values.
	badNet := base("permanent", "bridge-all")
	err = ValidateExtensionManifest(&badNet)
	if err == nil || !strings.Contains(err.Error(), "default") || !strings.Contains(err.Error(), "none") {
		t.Fatalf("expected invalid supervision.network error to list valid options, got %v", err)
	}
}
