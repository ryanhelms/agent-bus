package extensions

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	natsserver "github.com/nats-io/nats-server/v2/server"

	buserr "github.com/ryanhelms/agent-bus/internal/errors"
	"github.com/ryanhelms/agent-bus/internal/natsutil"
)

func buildTestTarGz(t *testing.T, files map[string][]byte, symlinks map[string]string) []byte {
	t.Helper()
	var buf bytes.Buffer
	gz := gzip.NewWriter(&buf)
	tw := tar.NewWriter(gz)
	for name, body := range files {
		hdr := &tar.Header{
			Name: name,
			Mode: 0o644,
			Size: int64(len(body)),
		}
		if err := tw.WriteHeader(hdr); err != nil {
			t.Fatal(err)
		}
		if _, err := tw.Write(body); err != nil {
			t.Fatal(err)
		}
	}
	for link, target := range symlinks {
		hdr := &tar.Header{
			Name:     link,
			Typeflag: tar.TypeSymlink,
			Linkname: target,
			Mode:     0o777,
		}
		if err := tw.WriteHeader(hdr); err != nil {
			t.Fatal(err)
		}
	}
	if err := tw.Close(); err != nil {
		t.Fatal(err)
	}
	if err := gz.Close(); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

func shaHex(b []byte) string {
	s := sha256.Sum256(b)
	return hex.EncodeToString(s[:])
}

func startMockExtensionReleaseServer(t *testing.T, repo, tag, version, extName string, workerCode []byte, tamperChecksums bool) *httptest.Server {
	t.Helper()
	tarName := fmt.Sprintf("%s-v%s.tar.gz", extName, version)
	files := map[string][]byte{
		"scripts/worker.mjs": workerCode,
		"README.txt":         []byte("test extension " + version),
	}
	tarBytes := buildTestTarGz(t, files, nil)
	tarSum := shaHex(tarBytes)
	epSum := shaHex(workerCode)
	manifest := ExtensionManifest{
		SchemaVersion:   1,
		Name:            extName,
		Version:         version,
		ProtocolVersion: SubprocessProtocolVersion,
		Repository:      repo,
		ReleaseTag:      tag,
		Type:            "subprocess",
		DefaultMode:     ModeBridge,
		Runtime: ExtensionRuntimeSpec{
			Command:    "node",
			MinVersion: "18.0.0",
			Entrypoint: "scripts/worker.mjs",
			Args:       []string{"--spool", "${EXTENSION_DATA_DIR}/spool.json"},
		},
		Capabilities: Capabilities{Replicate: true, Ingest: true, Rooms: true, Tap: true},
		DefaultFilters: ExtensionFiltersSpec{
			Rooms:   []string{"roadmap-*"},
			Markers: []string{"PROGRESS", "DECISION"},
		},
		EnvVars: []string{"EXT_CUSTOM_FLAG"},
		Artifact: ExtensionArtifactSpec{
			Filename:         tarName,
			SHA256:           tarSum,
			EntrypointSHA256: epSum,
			FilesSHA256: map[string]string{
				"scripts/worker.mjs": epSum,
				"README.txt":         shaHex(files["README.txt"]),
			},
		},
	}
	manBytes, _ := json.MarshalIndent(manifest, "", "  ")
	manSum := shaHex(manBytes)
	csTarSum := tarSum
	if tamperChecksums {
		csTarSum = strings.Repeat("0", 64)
	}
	csText := fmt.Sprintf("%s  %s\n%s  extension.json\n", csTarSum, tarName, manSum)

	var srv *httptest.Server
	srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case fmt.Sprintf("/repos/%s/releases/tags/%s", repo, tag),
			fmt.Sprintf("/repos/%s/releases/latest", repo):
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"tag_name": tag,
				"assets": []map[string]any{
					{"name": "checksums.txt", "browser_download_url": srv.URL + "/assets/checksums.txt"},
					{"name": "extension.json", "browser_download_url": srv.URL + "/assets/extension.json"},
					{"name": tarName, "browser_download_url": srv.URL + "/assets/" + tarName},
				},
			})
		case "/assets/checksums.txt":
			_, _ = w.Write([]byte(csText))
		case "/assets/extension.json":
			_, _ = w.Write(manBytes)
		case "/assets/" + tarName:
			_, _ = w.Write(tarBytes)
		default:
			http.NotFound(w, r)
		}
	}))
	return srv
}

const testNodeWorkerScript = `
import readline from "node:readline";
import fs from "node:fs";
const spoolIdx = process.argv.indexOf("--spool");
const spoolPath = spoolIdx >= 0 ? process.argv[spoolIdx + 1] : "";
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const s = line.trim();
  if (!s) return;
  const req = JSON.parse(s);
  if (req.method === "initialize") {
    if (spoolPath) fs.writeFileSync(spoolPath, JSON.stringify({ initialized: true, cwd: process.cwd() }));
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: { protocol_version: 1, capabilities: { replicate: true, ingest: true, rooms: true, tap: true } } }) + "\n");
  } else if (req.method === "health") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: { ok: true, spool: spoolPath } }) + "\n");
  } else if (req.method === "shutdown") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: { ok: true } }) + "\n");
    process.exit(0);
  } else {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: { ok: true } }) + "\n");
  }
});
`

func TestPackageFetchVerifyStoreAndHydrateOverJetStream(t *testing.T) {
	if _, err := exec.LookPath("node"); err != nil {
		t.Skip("node not available")
	}
	ctx := context.Background()

	// Start in-process JetStream NATS server.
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
	defer nsrv.Shutdown()

	cc := natsutil.ClientConfig{Servers: []string{nsrv.ClientURL()}, Namespace: "pkgtest"}
	store, err := NewNatsPackageStore(ctx, cc, nil)
	if err != nil {
		t.Fatalf("NewNatsPackageStore: %v", err)
	}
	defer func() { _ = store.Close() }()

	stateDir := t.TempDir()
	pm := &PackageManager{Store: store, StateDir: stateDir}

	// 1. Tampered checksums.txt must fail closed with digest_mismatch!
	badSrv := startMockExtensionReleaseServer(t, "example/demo-ext", "v0.1.0", "0.1.0", "demo-bridge", []byte(testNodeWorkerScript), true)
	defer badSrv.Close()
	if _, err := pm.Install(ctx, InstallPackageOptions{
		Spec:       "example/demo-ext@v0.1.0",
		Enabled:    true,
		APIBaseURL: badSrv.URL,
		AllowHTTP:  true,
	}); !buserr.HasCode(err, "digest_mismatch") {
		t.Fatalf("expected digest_mismatch for tampered checksums.txt, got %v", err)
	}

	// 2. Valid release install stores record in ABEXT_REGISTRY_pkgtest and tarball in ABEXT_BLOBS_pkgtest.
	srvV1 := startMockExtensionReleaseServer(t, "example/demo-ext", "v0.1.0", "0.1.0", "demo-bridge", []byte(testNodeWorkerScript), false)
	res, err := pm.Install(ctx, InstallPackageOptions{
		Spec:       "example/demo-ext@v0.1.0",
		Enabled:    true,
		APIBaseURL: srvV1.URL,
		AllowHTTP:  true,
	})
	if err != nil {
		srvV1.Close()
		t.Fatalf("Install v0.1.0: %v", err)
	}
	srvV1.Close() // Completely shut down HTTP release server to prove offline JetStream hydration!

	if res.StorageBackend != "nats-jetstream" || res.RegistryBucket != "ABEXT_REGISTRY_pkgtest" || res.BlobsBucket != "ABEXT_BLOBS_pkgtest" {
		t.Fatalf("unexpected storage metadata: %+v", res)
	}

	// 3. Wipe unpacked local package directory and verify offline hydration from ABEXT_BLOBS_pkgtest!
	if err := os.RemoveAll(filepath.Join(stateDir, "extensions", "packages")); err != nil {
		t.Fatal(err)
	}
	recs, err := store.ListRecords(ctx)
	if err != nil || len(recs) != 1 || recs[0].Name != "demo-bridge" {
		t.Fatalf("ListRecords: recs=%+v err=%v", recs, err)
	}
	ext, err := pm.BuildExtension(ctx, recs[0], nil)
	if err != nil {
		t.Fatalf("BuildExtension offline from JetStream: %v", err)
	}
	if err := ext.Start(ctx, ExtensionContext{}); err != nil {
		t.Fatalf("ext.Start: %v", err)
	}
	h, err := ext.Health(ctx)
	if err != nil || h["ok"] != true {
		t.Fatalf("ext.Health: h=%+v err=%v", h, err)
	}
	spoolFile := filepath.Join(PackageDataDir(stateDir, "demo-bridge"), "spool.json")
	if _, err := os.Stat(spoolFile); err != nil {
		t.Fatalf("expected ${EXTENSION_DATA_DIR}/spool.json written by initialized extension: %v", err)
	}
	_ = ext.Stop(ctx)

	// 4. Tamper unpacked script on disk -> HydratePackage must detect mismatch and re-hydrate clean blob from JetStream!
	epPath := filepath.Join(res.InstallDir, "scripts", "worker.mjs")
	if err := os.WriteFile(epPath, []byte("// TAMPERED\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	_, hydrated, err := HydratePackage(ctx, store, recs[0], stateDir)
	if err != nil || !hydrated {
		t.Fatalf("expected tamper recovery via JetStream re-hydration, hydrated=%v err=%v", hydrated, err)
	}
	if err := VerifyUnpackedPackage(res.InstallDir, &recs[0].Manifest); err != nil {
		t.Fatalf("VerifyUnpackedPackage after recovery: %v", err)
	}

	// 5. Upgrade v0.1.0 -> v0.2.0, disable/enable, and uninstall cleanly.
	srvV2 := startMockExtensionReleaseServer(t, "example/demo-ext", "v0.2.0", "0.2.0", "demo-bridge", []byte(testNodeWorkerScript+"\n// v2\n"), false)
	defer srvV2.Close()
	upRes, err := pm.Upgrade(ctx, "demo-bridge@v0.2.0", InstallPackageOptions{APIBaseURL: srvV2.URL, AllowHTTP: true})
	if err != nil || !upRes.Upgraded || upRes.PreviousVer != "0.1.0" || upRes.Record.Version != "0.2.0" {
		t.Fatalf("Upgrade failed: res=%+v err=%v", upRes, err)
	}
	disRec, err := store.SetEnabled(ctx, "demo-bridge", false)
	if err != nil || disRec.Enabled {
		t.Fatalf("SetEnabled(false): rec=%+v err=%v", disRec, err)
	}
	if _, err := pm.Uninstall(ctx, "demo-bridge", true); err != nil {
		t.Fatalf("Uninstall: %v", err)
	}
	afterList, err := store.ListRecords(ctx)
	if err != nil || len(afterList) != 0 {
		t.Fatalf("expected 0 installed records after Uninstall, got %+v err=%v", afterList, err)
	}
	if _, err := os.Stat(spoolFile); !os.IsNotExist(err) {
		t.Fatalf("expected data dir purged on purgeData=true")
	}
}

func TestExtractAndVerifyPackageRejectsTraversalAndSymlinks(t *testing.T) {
	evilTar := buildTestTarGz(t, map[string][]byte{
		"../escape.txt":      []byte("nope"),
		"scripts/worker.mjs": []byte("console.log(1)"),
	}, nil)
	man := &ExtensionManifest{
		SchemaVersion:   1,
		Name:            "evil-ext",
		Version:         "0.1.0",
		ProtocolVersion: 1,
		Type:            "subprocess",
		DefaultMode:     ModeTap,
		Runtime:         ExtensionRuntimeSpec{Command: "node", Entrypoint: "scripts/worker.mjs"},
		Artifact: ExtensionArtifactSpec{
			Filename:         "evil-ext-v0.1.0.tar.gz",
			SHA256:           shaHex(evilTar),
			EntrypointSHA256: shaHex([]byte("console.log(1)")),
		},
	}
	if err := ExtractAndVerifyPackage(evilTar, man, filepath.Join(t.TempDir(), "dest")); !buserr.HasCode(err, "bad_package") {
		t.Fatalf("expected bad_package for ../ traversal, got %v", err)
	}

	symTar := buildTestTarGz(t, map[string][]byte{
		"scripts/worker.mjs": []byte("console.log(1)"),
	}, map[string]string{
		"link": "/etc/passwd",
	})
	man.Artifact.SHA256 = shaHex(symTar)
	if err := ExtractAndVerifyPackage(symTar, man, filepath.Join(t.TempDir(), "dest2")); !buserr.HasCode(err, "bad_package") {
		t.Fatalf("expected bad_package for symlink entry, got %v", err)
	}
}

func TestFilePackageStoreOfflineFallback(t *testing.T) {
	if _, err := exec.LookPath("node"); err != nil {
		t.Skip("node not available")
	}
	ctx := context.Background()
	stateDir := t.TempDir()
	pm := &PackageManager{Store: NewFilePackageStore(stateDir), StateDir: stateDir}

	srv := startMockExtensionReleaseServer(t, "example/local-ext", "v1.0.0", "1.0.0", "local-bridge", []byte(testNodeWorkerScript), false)
	defer srv.Close()
	res, err := pm.Install(ctx, InstallPackageOptions{
		Spec:       "example/local-ext@v1.0.0",
		Enabled:    true,
		APIBaseURL: srv.URL,
		AllowHTTP:  true,
	})
	if err != nil || res.StorageBackend != "filesystem" {
		t.Fatalf("FilePackageStore Install: res=%+v err=%v", res, err)
	}
	_ = os.RemoveAll(filepath.Join(stateDir, "extensions", "packages"))
	ext, err := pm.BuildExtension(ctx, res.Record, nil)
	if err != nil {
		t.Fatalf("FilePackageStore BuildExtension: %v", err)
	}
	if err := ext.Start(ctx, ExtensionContext{}); err != nil {
		t.Fatalf("ext.Start: %v", err)
	}
	_ = ext.Stop(ctx)
}

func TestUpgradeByRepoSpecPreservesEnabledOverridesAndCleansOldBlobAndDir(t *testing.T) {
	if _, err := exec.LookPath("node"); err != nil {
		t.Skip("node not available")
	}
	ctx := context.Background()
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
	defer nsrv.Shutdown()
	stateDir := t.TempDir()

	store, err := NewNatsPackageStore(ctx, natsutil.ClientConfig{
		Servers:   []string{nsrv.ClientURL()},
		Namespace: "upgkeep",
	}, nil)
	if err != nil {
		t.Fatalf("NewNatsPackageStore: %v", err)
	}
	defer func() { _ = store.Close() }()
	pm := &PackageManager{Store: store, StateDir: stateDir}

	srvV1 := startMockExtensionReleaseServer(t, "example/demo-ext", "v0.1.0", "0.1.0", "demo-bridge", []byte(testNodeWorkerScript), false)
	defer srvV1.Close()

	resV1, err := pm.Install(ctx, InstallPackageOptions{
		Spec:       "example/demo-ext@v0.1.0",
		Enabled:    true,
		Mode:       ModeTap,
		Rooms:      []string{"roadmap"},
		Markers:    []string{"HANDOFF"},
		EnvVars:    []string{"DEMO_TOKEN"},
		APIBaseURL: srvV1.URL,
		AllowHTTP:  true,
	})
	if err != nil {
		t.Fatalf("Install v1: %v", err)
	}
	oldBlobKey := resV1.Record.BlobKey
	oldDir := resV1.InstallDir

	srvV2 := startMockExtensionReleaseServer(t, "example/demo-ext", "v0.2.0", "0.2.0", "demo-bridge", []byte(testNodeWorkerScript+"\n// v2\n"), false)
	defer srvV2.Close()

	// Upgrade using <owner>/<repo>@v0.2.0 (matching CLI/MCP repo-spec upgrade).
	upRes, err := pm.Upgrade(ctx, "example/demo-ext@v0.2.0", InstallPackageOptions{
		APIBaseURL: srvV2.URL,
		AllowHTTP:  true,
	})
	if err != nil {
		t.Fatalf("Upgrade by repo spec failed: %v", err)
	}
	if !upRes.Upgraded || upRes.PreviousVer != "0.1.0" || upRes.Record.Version != "0.2.0" {
		t.Fatalf("unexpected upgrade metadata: %+v", upRes)
	}
	if !upRes.Record.Enabled {
		t.Fatalf("expected repo-spec upgrade to preserve Enabled=true, got false")
	}
	if upRes.Record.Mode != ModeTap {
		t.Fatalf("expected repo-spec upgrade to preserve Mode=%q, got %q", ModeTap, upRes.Record.Mode)
	}
	if len(upRes.Record.Rooms) != 1 || upRes.Record.Rooms[0] != "roadmap" {
		t.Fatalf("expected repo-spec upgrade to preserve Rooms=[roadmap], got %+v", upRes.Record.Rooms)
	}
	if len(upRes.Record.Markers) != 1 || upRes.Record.Markers[0] != "HANDOFF" {
		t.Fatalf("expected repo-spec upgrade to preserve Markers=[HANDOFF], got %+v", upRes.Record.Markers)
	}
	if len(upRes.Record.EnvVars) != 1 || upRes.Record.EnvVars[0] != "DEMO_TOKEN" {
		t.Fatalf("expected repo-spec upgrade to preserve EnvVars=[DEMO_TOKEN], got %+v", upRes.Record.EnvVars)
	}
	if _, err := store.GetBlob(ctx, oldBlobKey); err == nil || !buserr.HasCode(err, "not_found") {
		t.Fatalf("expected old blob %q garbage-collected from JetStream Object Store after upgrade, got err=%v", oldBlobKey, err)
	}
	if _, err := os.Stat(oldDir); !os.IsNotExist(err) {
		t.Fatalf("expected old unpacked cache dir %s removed after upgrade, stat err=%v", oldDir, err)
	}
}

func TestSubprocessFastExitReportsProcessExitedWithStderrNotFrameTooLarge(t *testing.T) {
	nodeBin, err := ResolveVerifiedRuntimeCommand(context.Background(), "node", "18.0.0", nil)
	if err != nil {
		t.Skip("node not available")
	}
	dir := t.TempDir()
	script := filepath.Join(dir, "crash.mjs")
	src := []byte("console.error('boom: intentional startup crash'); process.exit(2);\n")
	if err := os.WriteFile(script, src, 0o644); err != nil {
		t.Fatal(err)
	}
	ext, err := NewSubprocessExtension(SubprocessOptions{
		Name:       "crash-ext",
		Mode:       ModeTap,
		Command:    nodeBin,
		Args:       []string{script},
		Cwd:        dir,
		SHA256:     shaHex(src),
		SHA256File: script,
	})
	if err != nil {
		t.Fatalf("NewSubprocessExtension: %v", err)
	}
	startErr := ext.Start(context.Background(), ExtensionContext{Backbone: "nats"})
	if startErr == nil {
		_ = ext.Stop(context.Background())
		t.Fatal("expected Start to fail for crashing subprocess")
	}
	if !buserr.HasCode(startErr, "process_exited") {
		t.Fatalf("expected process_exited (NOT frame_too_large), got code=%s err=%v", buserr.Classify(startErr).Code, startErr)
	}
	if !strings.Contains(startErr.Error(), "boom: intentional startup crash") {
		t.Fatalf("expected stderr detail surfaced in error, got: %v", startErr)
	}
}

func TestResolveVerifiedRuntimeCommandSkipsBrokenShim(t *testing.T) {
	realNode, err := ResolveVerifiedRuntimeCommand(context.Background(), "node", "18.0.0", nil)
	if err != nil {
		t.Skip("node not available")
	}
	shimDir := t.TempDir()
	badShim := filepath.Join(shimDir, "node")
	if err := os.WriteFile(badShim, []byte("#!/bin/sh\necho 'shim failed' >&2\nexit 1\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	env := map[string]string{
		"HOME": t.TempDir(),
		"PATH": shimDir + string(os.PathListSeparator) + filepath.Dir(realNode),
	}
	got, err := ResolveVerifiedRuntimeCommand(context.Background(), "node", "18.0.0", env)
	if err != nil {
		t.Fatalf("ResolveVerifiedRuntimeCommand failed to fall back past broken shim: %v", err)
	}
	if filepath.Clean(got) == filepath.Clean(badShim) {
		t.Fatalf("expected broken shim %s to be skipped, got %s", badShim, got)
	}
}
