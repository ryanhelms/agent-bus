package extensions

import (
	"context"
	"encoding/json"
	stderrors "errors"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"sort"
	"strings"
	"time"

	"github.com/nats-io/nats.go"

	buserr "github.com/ryanhelms/agent-bus/internal/errors"
	"github.com/ryanhelms/agent-bus/internal/natsutil"
)

// PackageStore persists installed extension records and verified release tarballs.
// Strategy implementations back onto NATS JetStream KV + Object Store (`NatsPackageStore`)
// or zero-daemon local filesystem storage (`FilePackageStore`).
type PackageStore interface {
	Backend() string
	Buckets() (registry, blobs string)
	PutPackage(ctx context.Context, rec *InstalledExtensionRecord, tarGz []byte) error
	GetRecord(ctx context.Context, name string) (*InstalledExtensionRecord, error)
	ListRecords(ctx context.Context) ([]*InstalledExtensionRecord, error)
	GetBlob(ctx context.Context, blobKey string) ([]byte, error)
	DeleteBlob(ctx context.Context, blobKey string) error
	DeletePackage(ctx context.Context, name string) error
	SetEnabled(ctx context.Context, name string, enabled bool) (*InstalledExtensionRecord, error)
	UpdateRecord(ctx context.Context, rec *InstalledExtensionRecord) (*InstalledExtensionRecord, error)
	Close() error
}

// NatsPackageStore stores installed extension manifests in JetStream KV (`ABEXT_REGISTRY_<ns>`)
// and verified release tarballs in JetStream Object Store (`ABEXT_BLOBS_<ns>`).
type NatsPackageStore struct {
	js             *natsutil.JSClient
	ownsClient     bool
	registryBucket string
	blobsBucket    string
}

// NewNatsPackageStore connects to NATS JetStream and configures the extension package buckets.
func NewNatsPackageStore(ctx context.Context, cfg natsutil.ClientConfig, env map[string]string) (*NatsPackageStore, error) {
	buckets, err := natsutil.ExtensionPackageBuckets(cfg.Namespace)
	if err != nil {
		return nil, err
	}
	js, err := natsutil.OpenJetStream(ctx, cfg, env)
	if err != nil {
		return nil, err
	}
	return &NatsPackageStore{
		js:             js,
		ownsClient:     true,
		registryBucket: buckets.Registry,
		blobsBucket:    buckets.Blobs,
	}, nil
}

// NewNatsPackageStoreWithClient wraps an existing pooled JSClient without taking ownership.
func NewNatsPackageStoreWithClient(js *natsutil.JSClient, namespace string) (*NatsPackageStore, error) {
	buckets, err := natsutil.ExtensionPackageBuckets(namespace)
	if err != nil {
		return nil, err
	}
	return &NatsPackageStore{
		js:             js,
		ownsClient:     false,
		registryBucket: buckets.Registry,
		blobsBucket:    buckets.Blobs,
	}, nil
}

func (s *NatsPackageStore) Backend() string                  { return "nats-jetstream" }
func (s *NatsPackageStore) Buckets() (string, string)        { return s.registryBucket, s.blobsBucket }
func (s *NatsPackageStore) Close() error {
	if s.ownsClient && s.js != nil {
		s.js.Close()
		s.js = nil
	}
	return nil
}

func isNatsBucketNotFound(err error) bool {
	if err == nil {
		return false
	}
	return stderrors.Is(err, nats.ErrBucketNotFound) ||
		stderrors.Is(err, nats.ErrStreamNotFound) ||
		strings.Contains(strings.ToLower(err.Error()), "bucket not found") ||
		strings.Contains(strings.ToLower(err.Error()), "stream not found")
}

func (s *NatsPackageStore) PutPackage(_ context.Context, rec *InstalledExtensionRecord, tarGz []byte) error {
	if rec == nil {
		return buserr.New("bad_package", "record is nil")
	}
	if err := ValidateExtensionManifest(&rec.Manifest); err != nil {
		return err
	}
	if err := verifyBytesSHA256(tarGz, rec.TarballSHA256, rec.BlobKey); err != nil {
		return err
	}
	// Write blob FIRST so JetStream KV never exposes a dangling record without its archive.
	obj, err := s.js.ObjectStore(s.blobsBucket, true)
	if err != nil {
		return err
	}
	if _, err := obj.PutBytes(rec.BlobKey, tarGz); err != nil {
		return buserr.Wrap("network", "store extension tarball in JetStream Object Store", err)
	}
	kv, err := s.js.KV(s.registryBucket, true)
	if err != nil {
		return err
	}
	raw, err := json.Marshal(rec)
	if err != nil {
		return err
	}
	if _, err := kv.Put(rec.Name, raw); err != nil {
		return buserr.Wrap("network", "store extension manifest in JetStream KV", err)
	}
	return nil
}

func (s *NatsPackageStore) GetRecord(_ context.Context, name string) (*InstalledExtensionRecord, error) {
	if !extPackageNameRe.MatchString(name) {
		return nil, buserr.New("not_found", "unknown installed extension "+name)
	}
	kv, err := s.js.KV(s.registryBucket, false)
	if err != nil {
		if isNatsBucketNotFound(err) {
			return nil, nil
		}
		return nil, err
	}
	ent, err := kv.Get(name)
	if err != nil {
		if stderrors.Is(err, nats.ErrKeyNotFound) {
			return nil, nil
		}
		return nil, buserr.Wrap("network", "read extension record", err)
	}
	var rec InstalledExtensionRecord
	if err := json.Unmarshal(ent.Value(), &rec); err != nil {
		return nil, buserr.Wrap("bad_package", "decode extension record", err)
	}
	return &rec, nil
}

func (s *NatsPackageStore) ListRecords(ctx context.Context) ([]*InstalledExtensionRecord, error) {
	kv, err := s.js.KV(s.registryBucket, false)
	if err != nil {
		if isNatsBucketNotFound(err) {
			return []*InstalledExtensionRecord{}, nil
		}
		return nil, err
	}
	keys, err := s.js.ListKVKeys(ctx, s.registryBucket, "")
	if err != nil {
		if isNatsBucketNotFound(err) {
			return []*InstalledExtensionRecord{}, nil
		}
		return nil, err
	}
	sort.Strings(keys)
	out := make([]*InstalledExtensionRecord, 0, len(keys))
	for _, k := range keys {
		ent, gErr := kv.Get(k)
		if gErr != nil {
			if stderrors.Is(gErr, nats.ErrKeyNotFound) {
				continue
			}
			return nil, buserr.Wrap("network", "read extension record "+k, gErr)
		}
		var rec InstalledExtensionRecord
		if uErr := json.Unmarshal(ent.Value(), &rec); uErr == nil && rec.Name != "" {
			out = append(out, &rec)
		}
	}
	return out, nil
}

func (s *NatsPackageStore) GetBlob(_ context.Context, blobKey string) ([]byte, error) {
	obj, err := s.js.ObjectStore(s.blobsBucket, false)
	if err != nil {
		return nil, err
	}
	data, err := obj.GetBytes(blobKey)
	if err != nil {
		if stderrors.Is(err, nats.ErrObjectNotFound) {
			return nil, buserr.New("not_found", fmt.Sprintf("extension archive blob %q not found in JetStream Object Store", blobKey))
		}
		return nil, buserr.Wrap("network", "fetch extension archive blob from JetStream Object Store", err)
	}
	return data, nil
}

func (s *NatsPackageStore) DeleteBlob(_ context.Context, blobKey string) error {
	if strings.TrimSpace(blobKey) == "" {
		return nil
	}
	obj, err := s.js.ObjectStore(s.blobsBucket, false)
	if err != nil {
		if isNatsBucketNotFound(err) {
			return nil
		}
		return err
	}
	if err := obj.Delete(blobKey); err != nil && !stderrors.Is(err, nats.ErrObjectNotFound) {
		return buserr.Wrap("network", "delete extension archive blob from JetStream Object Store", err)
	}
	return nil
}

func (s *NatsPackageStore) DeletePackage(ctx context.Context, name string) error {
	rec, err := s.GetRecord(ctx, name)
	if err != nil {
		return err
	}
	if rec == nil {
		return buserr.New("not_found", "extension "+name+" is not installed")
	}
	kv, err := s.js.KV(s.registryBucket, false)
	if err != nil {
		return err
	}
	if err := kv.Purge(name); err != nil && !stderrors.Is(err, nats.ErrKeyNotFound) {
		return buserr.Wrap("network", "delete extension record", err)
	}
	if rec.BlobKey != "" {
		if obj, oErr := s.js.ObjectStore(s.blobsBucket, false); oErr == nil {
			_ = obj.Delete(rec.BlobKey)
		}
	}
	return nil
}

func (s *NatsPackageStore) SetEnabled(ctx context.Context, name string, enabled bool) (*InstalledExtensionRecord, error) {
	rec, err := s.GetRecord(ctx, name)
	if err != nil {
		return nil, err
	}
	if rec == nil {
		return nil, buserr.New("not_found", "extension "+name+" is not installed")
	}
	rec.Enabled = enabled
	return s.UpdateRecord(ctx, rec)
}

func (s *NatsPackageStore) UpdateRecord(_ context.Context, rec *InstalledExtensionRecord) (*InstalledExtensionRecord, error) {
	if rec == nil {
		return nil, buserr.New("bad_package", "extension record is nil")
	}
	if err := ValidateExtensionManifest(&rec.Manifest); err != nil {
		return nil, err
	}
	rec.UpdatedAt = time.Now().UTC().Format("2006-01-02T15:04:05.000Z")
	kv, err := s.js.KV(s.registryBucket, true)
	if err != nil {
		return nil, err
	}
	raw, err := json.Marshal(rec)
	if err != nil {
		return nil, err
	}
	if _, err := kv.Put(rec.Name, raw); err != nil {
		return nil, buserr.Wrap("network", "update extension record", err)
	}
	return rec, nil
}

// FilePackageStore provides a zero-daemon local filesystem PackageStore for `routes: ["local"]`.
type FilePackageStore struct {
	stateDir string
}

// NewFilePackageStore constructs a filesystem-backed PackageStore under `<stateDir>/extensions/`.
func NewFilePackageStore(stateDir string) *FilePackageStore {
	return &FilePackageStore{stateDir: stateDir}
}

func (f *FilePackageStore) Backend() string { return "filesystem" }
func (f *FilePackageStore) Buckets() (string, string) {
	return filepath.Join(f.stateDir, "extensions", "registry"), filepath.Join(f.stateDir, "extensions", "blobs")
}
func (f *FilePackageStore) Close() error { return nil }

func (f *FilePackageStore) regPath(name string) string {
	return filepath.Join(f.stateDir, "extensions", "registry", name+".json")
}
func (f *FilePackageStore) blobPath(blobKey string) string {
	return filepath.Join(f.stateDir, "extensions", "blobs", filepath.Base(blobKey))
}

func (f *FilePackageStore) PutPackage(_ context.Context, rec *InstalledExtensionRecord, tarGz []byte) error {
	if rec == nil {
		return buserr.New("bad_package", "record is nil")
	}
	if err := ValidateExtensionManifest(&rec.Manifest); err != nil {
		return err
	}
	if err := verifyBytesSHA256(tarGz, rec.TarballSHA256, rec.BlobKey); err != nil {
		return err
	}
	bp := f.blobPath(rec.BlobKey)
	if err := os.MkdirAll(filepath.Dir(bp), 0o700); err != nil {
		return buserr.Wrap("io", "create extension blob dir", err)
	}
	if err := writeFileAtomicPrivate(bp, tarGz); err != nil {
		return buserr.Wrap("io", "write extension blob", err)
	}
	rp := f.regPath(rec.Name)
	if err := os.MkdirAll(filepath.Dir(rp), 0o700); err != nil {
		return buserr.Wrap("io", "create extension registry dir", err)
	}
	raw, err := json.MarshalIndent(rec, "", "  ")
	if err != nil {
		return err
	}
	if err := writeFileAtomicPrivate(rp, append(raw, '\n')); err != nil {
		return buserr.Wrap("io", "write extension record", err)
	}
	return nil
}

func (f *FilePackageStore) GetRecord(_ context.Context, name string) (*InstalledExtensionRecord, error) {
	if !extPackageNameRe.MatchString(name) {
		return nil, nil
	}
	raw, err := os.ReadFile(f.regPath(name))
	if err != nil {
		if os.IsNotExist(err) {
			return nil, nil
		}
		return nil, buserr.Wrap("io", "read extension record", err)
	}
	var rec InstalledExtensionRecord
	if err := json.Unmarshal(raw, &rec); err != nil {
		return nil, buserr.Wrap("bad_package", "decode extension record", err)
	}
	return &rec, nil
}

func (f *FilePackageStore) ListRecords(_ context.Context) ([]*InstalledExtensionRecord, error) {
	dir := filepath.Join(f.stateDir, "extensions", "registry")
	ents, err := os.ReadDir(dir)
	if err != nil {
		if os.IsNotExist(err) {
			return []*InstalledExtensionRecord{}, nil
		}
		return nil, buserr.Wrap("io", "list extension registry", err)
	}
	var out []*InstalledExtensionRecord
	for _, e := range ents {
		if e.IsDir() || !strings.HasSuffix(e.Name(), ".json") {
			continue
		}
		raw, rErr := os.ReadFile(filepath.Join(dir, e.Name()))
		if rErr != nil {
			continue
		}
		var rec InstalledExtensionRecord
		if json.Unmarshal(raw, &rec) == nil && rec.Name != "" {
			out = append(out, &rec)
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Name < out[j].Name })
	return out, nil
}

func (f *FilePackageStore) GetBlob(_ context.Context, blobKey string) ([]byte, error) {
	data, err := os.ReadFile(f.blobPath(blobKey))
	if err != nil {
		if os.IsNotExist(err) {
			return nil, buserr.New("not_found", fmt.Sprintf("extension archive blob %q not found", blobKey))
		}
		return nil, buserr.Wrap("io", "read extension blob", err)
	}
	return data, nil
}

func (f *FilePackageStore) DeleteBlob(_ context.Context, blobKey string) error {
	if strings.TrimSpace(blobKey) == "" {
		return nil
	}
	if err := os.Remove(f.blobPath(blobKey)); err != nil && !os.IsNotExist(err) {
		return buserr.Wrap("io", "delete extension blob", err)
	}
	return nil
}

func (f *FilePackageStore) DeletePackage(ctx context.Context, name string) error {
	rec, err := f.GetRecord(ctx, name)
	if err != nil {
		return err
	}
	if rec == nil {
		return buserr.New("not_found", "extension "+name+" is not installed")
	}
	_ = os.Remove(f.regPath(name))
	if rec.BlobKey != "" {
		_ = os.Remove(f.blobPath(rec.BlobKey))
	}
	return nil
}

func (f *FilePackageStore) SetEnabled(ctx context.Context, name string, enabled bool) (*InstalledExtensionRecord, error) {
	rec, err := f.GetRecord(ctx, name)
	if err != nil {
		return nil, err
	}
	if rec == nil {
		return nil, buserr.New("not_found", "extension "+name+" is not installed")
	}
	rec.Enabled = enabled
	return f.UpdateRecord(ctx, rec)
}

func (f *FilePackageStore) UpdateRecord(_ context.Context, rec *InstalledExtensionRecord) (*InstalledExtensionRecord, error) {
	if rec == nil {
		return nil, buserr.New("bad_package", "extension record is nil")
	}
	if err := ValidateExtensionManifest(&rec.Manifest); err != nil {
		return nil, err
	}
	rec.UpdatedAt = time.Now().UTC().Format("2006-01-02T15:04:05.000Z")
	raw, err := json.MarshalIndent(rec, "", "  ")
	if err != nil {
		return nil, err
	}
	if err := writeFileAtomicPrivate(f.regPath(rec.Name), append(raw, '\n')); err != nil {
		return nil, buserr.Wrap("io", "update extension record", err)
	}
	return rec, nil
}

func writeFileAtomicPrivate(path string, data []byte) error {
	tmp := fmt.Sprintf("%s.tmp.%d", path, time.Now().UnixNano())
	if err := os.WriteFile(tmp, data, 0o600); err != nil {
		return err
	}
	if err := os.Rename(tmp, path); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	return nil
}

// HydratePackage ensures an installed extension record is unpacked and cryptographically verified
// under `<stateDir>/extensions/packages/<name>/<version>-<sha256[:12]>`, pulling exclusively from
// the configured PackageStore (JetStream Object Store or local blob store) with zero GitHub network calls.
func HydratePackage(ctx context.Context, store PackageStore, rec *InstalledExtensionRecord, stateDir string) (extDir string, hydratedNow bool, err error) {
	if rec == nil {
		return "", false, buserr.New("bad_package", "extension record is nil")
	}
	if err := ValidateExtensionManifest(&rec.Manifest); err != nil {
		return "", false, err
	}
	extDir = PackageInstallDir(stateDir, rec.Name, rec.Version, rec.TarballSHA256)
	if VerifyUnpackedPackage(extDir, &rec.Manifest) == nil {
		return extDir, false, nil
	}
	// Cache missing or tampered — remove stale dir and hydrate cleanly from JetStream / blob store!
	_ = os.RemoveAll(extDir)
	tarGz, err := store.GetBlob(ctx, rec.BlobKey)
	if err != nil {
		return "", false, err
	}
	if err := verifyBytesSHA256(tarGz, rec.TarballSHA256, rec.BlobKey); err != nil {
		return "", false, err
	}
	if err := ExtractAndVerifyPackage(tarGz, &rec.Manifest, extDir); err != nil {
		return "", false, err
	}
	return extDir, true, nil
}

// InstallPackageOptions parameterizes PackageManager.Install / Upgrade.
type InstallPackageOptions struct {
	Spec             string
	Enabled          bool
	EnabledSet       bool
	PreserveExisting bool
	Mode             string
	Rooms            []string
	Markers          []string
	EnvVars          []string
	APIBaseURL       string
	Env              map[string]string
	HTTPClient       *http.Client
	AllowHTTP        bool
}

// InstallPackageResult summarizes a completed install or upgrade.
type InstallPackageResult struct {
	Installed      bool                      `json:"installed"`
	Upgraded       bool                      `json:"upgraded,omitempty"`
	PreviousVer    string                    `json:"previous_version,omitempty"`
	StorageBackend string                    `json:"storage_backend"`
	RegistryBucket string                    `json:"registry_bucket"`
	BlobsBucket    string                    `json:"blobs_bucket"`
	InstallDir     string                    `json:"install_dir"`
	DataDir        string                    `json:"data_dir"`
	Record         *InstalledExtensionRecord `json:"record"`
}

// PackageManager is the GoF Facade orchestrating GitHub Release fetch, fail-closed verification,
// JetStream KV + Object Store persistence, and offline local hydration.
type PackageManager struct {
	Store    PackageStore
	StateDir string
}

// Install downloads, verifies, persists to JetStream/filesystem PackageStore, and hydrates an extension package.
func (pm *PackageManager) Install(ctx context.Context, opts InstallPackageOptions) (*InstallPackageResult, error) {
	repo, tag, err := ParsePackageSpec(opts.Spec)
	if err != nil {
		return nil, err
	}
	fetched, err := FetchGitHubReleasePackage(ctx, FetchPackageOptions{
		Repository: repo,
		Tag:        tag,
		APIBaseURL: opts.APIBaseURL,
		Env:        opts.Env,
		HTTPClient: opts.HTTPClient,
		AllowHTTP:  opts.AllowHTTP,
	})
	if err != nil {
		return nil, err
	}
	if err := VerifyRuntimeMinVersion(ctx, fetched.Manifest.Runtime.Command, fetched.Manifest.Runtime.MinVersion, opts.Env); err != nil {
		return nil, err
	}

	prev, _ := pm.Store.GetRecord(ctx, fetched.Manifest.Name)
	nowStr := time.Now().UTC().Format("2006-01-02T15:04:05.000Z")
	installedAt := nowStr
	prevVer := ""
	if prev != nil {
		if prev.InstalledAt != "" {
			installedAt = prev.InstalledAt
		}
		prevVer = prev.Version
	}

	enabled := opts.Enabled
	mode := opts.Mode
	rooms := opts.Rooms
	markersList := opts.Markers
	envVars := opts.EnvVars
	if opts.PreserveExisting {
		if prev != nil {
			if !opts.EnabledSet {
				enabled = prev.Enabled
			}
			if mode == "" {
				mode = prev.Mode
			}
			if rooms == nil {
				rooms = slices.Clone(prev.Rooms)
			}
			if markersList == nil {
				markersList = slices.Clone(prev.Markers)
			}
			if envVars == nil {
				envVars = slices.Clone(prev.EnvVars)
			}
		} else if !opts.EnabledSet {
			enabled = true
		}
	}
	if mode == "" {
		mode = fetched.Manifest.DefaultMode
	}
	if !slices.Contains(ValidModes, mode) {
		return nil, buserr.New("bad_config", fmt.Sprintf("invalid extension mode %q", mode))
	}
	if rooms == nil {
		rooms = slices.Clone(fetched.Manifest.DefaultFilters.Rooms)
	}
	if markersList == nil {
		markersList = slices.Clone(fetched.Manifest.DefaultFilters.Markers)
	}
	for i, m := range markersList {
		markersList[i] = strings.ToUpper(strings.TrimSpace(m))
	}
	if envVars == nil {
		envVars = slices.Clone(fetched.Manifest.EnvVars)
	}

	blobKey := PackageBlobKey(fetched.Manifest.Name, fetched.Manifest.Version, fetched.Manifest.Artifact.SHA256)
	rec := &InstalledExtensionRecord{
		SchemaVersion:    ExtensionManifestSchemaVersion,
		Name:             fetched.Manifest.Name,
		Version:          fetched.Manifest.Version,
		Repository:       fetched.Manifest.Repository,
		ReleaseTag:       fetched.ReleaseTag,
		BlobKey:          blobKey,
		TarballSHA256:    fetched.Manifest.Artifact.SHA256,
		EntrypointSHA256: fetched.Manifest.Artifact.EntrypointSHA256,
		Enabled:          enabled,
		Mode:             mode,
		Rooms:            rooms,
		Markers:          markersList,
		EnvVars:          envVars,
		InstalledAt:      installedAt,
		UpdatedAt:        nowStr,
		Manifest:         fetched.Manifest,
	}

	// Extract & verify tarball BEFORE committing to JetStream so a malformed archive is never persisted!
	extDir := PackageInstallDir(pm.StateDir, rec.Name, rec.Version, rec.TarballSHA256)
	if err := ExtractAndVerifyPackage(fetched.Tarball, &rec.Manifest, extDir); err != nil {
		return nil, err
	}
	if err := pm.Store.PutPackage(ctx, rec, fetched.Tarball); err != nil {
		return nil, err
	}
	// Clean up superseded blob & unpacked version directory after the new KV pointer commits.
	if prev != nil {
		if prev.BlobKey != "" && prev.BlobKey != rec.BlobKey {
			_ = pm.Store.DeleteBlob(ctx, prev.BlobKey)
		}
		if prev.Version != "" && prev.TarballSHA256 != "" {
			oldDir := PackageInstallDir(pm.StateDir, prev.Name, prev.Version, prev.TarballSHA256)
			if oldDir != extDir {
				_ = os.RemoveAll(oldDir)
			}
		}
	}
	dataDir := PackageDataDir(pm.StateDir, rec.Name)
	_ = os.MkdirAll(dataDir, 0o700)

	regB, blobB := pm.Store.Buckets()
	return &InstallPackageResult{
		Installed:      true,
		Upgraded:       prev != nil,
		PreviousVer:    prevVer,
		StorageBackend: pm.Store.Backend(),
		RegistryBucket: regB,
		BlobsBucket:    blobB,
		InstallDir:     extDir,
		DataDir:        dataDir,
		Record:         rec,
	}, nil
}

// Upgrade resolves either an installed extension name (reusing its repository + overrides)
// or a `<owner>/<repo>[@tag]` spec and installs the target release cleanly.
func (pm *PackageManager) Upgrade(ctx context.Context, nameOrSpec string, opts InstallPackageOptions) (*InstallPackageResult, error) {
	s := strings.TrimSpace(nameOrSpec)
	if s == "" {
		return nil, buserr.New("usage", "upgrade requires an installed extension name or <owner>/<repo>[@<tag>]")
	}
	var prev *InstalledExtensionRecord
	spec := s
	if !strings.Contains(s, "/") {
		// `<name>` or `<name>@<tag>`
		namePart := s
		tagPart := ""
		if idx := strings.IndexByte(s, '@'); idx >= 0 {
			namePart = s[:idx]
			tagPart = s[idx+1:]
		}
		var err error
		prev, err = pm.Store.GetRecord(ctx, namePart)
		if err != nil {
			return nil, err
		}
		if prev == nil {
			return nil, buserr.New("not_found", "extension "+namePart+" is not installed")
		}
		spec = prev.Repository
		if tagPart != "" {
			spec += "@" + tagPart
		}
	}
	opts.Spec = spec
	opts.PreserveExisting = true
	if prev != nil {
		if opts.Mode == "" {
			opts.Mode = prev.Mode
		}
		if opts.Rooms == nil {
			opts.Rooms = slices.Clone(prev.Rooms)
		}
		if opts.Markers == nil {
			opts.Markers = slices.Clone(prev.Markers)
		}
		if opts.EnvVars == nil {
			opts.EnvVars = slices.Clone(prev.EnvVars)
		}
		if !opts.EnabledSet {
			opts.Enabled = prev.Enabled
			opts.EnabledSet = true
		}
	}
	res, err := pm.Install(ctx, opts)
	if err != nil {
		return nil, err
	}
	res.Upgraded = true
	return res, nil
}

// UpdateConfigOptions parameterizes live config edits for an installed extension package.
type UpdateConfigOptions struct {
	Mode       string
	Rooms      []string
	SetRooms   bool
	Markers    []string
	SetMarkers bool
	EnvVars    []string
	SetEnvVars bool
}

// UpdateConfig mutates an installed extension's mode/rooms/markers/env_vars in PackageStore
// without reinstalling, triggering zero-restart hot reconciliation in ExtensionSupervisor.
func (pm *PackageManager) UpdateConfig(ctx context.Context, name string, opts UpdateConfigOptions) (*InstalledExtensionRecord, error) {
	if !extPackageNameRe.MatchString(name) {
		return nil, buserr.New("usage", fmt.Sprintf("invalid extension name %q", name))
	}
	rec, err := pm.Store.GetRecord(ctx, name)
	if err != nil {
		return nil, err
	}
	if rec == nil {
		return nil, buserr.New("not_found", "extension "+name+" is not installed")
	}
	if opts.Mode != "" {
		if !slices.Contains(ValidModes, opts.Mode) {
			return nil, buserr.New("bad_config", fmt.Sprintf("invalid extension mode %q", opts.Mode))
		}
		rec.Mode = opts.Mode
	}
	if opts.SetRooms {
		rec.Rooms = slices.Clone(opts.Rooms)
	}
	if opts.SetMarkers {
		upper := make([]string, 0, len(opts.Markers))
		for _, m := range opts.Markers {
			if s := strings.ToUpper(strings.TrimSpace(m)); s != "" {
				upper = append(upper, s)
			}
		}
		rec.Markers = upper
	}
	if opts.SetEnvVars {
		for _, k := range opts.EnvVars {
			if !envVarNameRe.MatchString(k) {
				return nil, buserr.New("bad_config", fmt.Sprintf("invalid env_vars entry %q", k))
			}
		}
		rec.EnvVars = slices.Clone(opts.EnvVars)
	}
	return pm.Store.UpdateRecord(ctx, rec)
}

// Uninstall removes an extension from PackageStore and removes its local unpacked package cache
// (preserving `${EXTENSION_DATA_DIR}` unless purgeData is true).
func (pm *PackageManager) Uninstall(ctx context.Context, name string, purgeData bool) (map[string]any, error) {
	if !extPackageNameRe.MatchString(name) {
		return nil, buserr.New("usage", fmt.Sprintf("invalid extension name %q", name))
	}
	rec, err := pm.Store.GetRecord(ctx, name)
	if err != nil {
		return nil, err
	}
	if rec == nil {
		return nil, buserr.New("not_found", "extension "+name+" is not installed")
	}
	if err := pm.Store.DeletePackage(ctx, name); err != nil {
		return nil, err
	}
	_ = os.RemoveAll(filepath.Join(pm.StateDir, "extensions", "packages", name))
	if purgeData {
		_ = os.RemoveAll(PackageDataDir(pm.StateDir, name))
	}
	return map[string]any{
		"uninstalled":  true,
		"name":         name,
		"version":      rec.Version,
		"purged_data":  purgeData,
		"storage":      pm.Store.Backend(),
	}, nil
}

// BuildExtension hydrates an installed record offline from PackageStore, checks runtime.min_version,
// and instantiates a verified SubprocessExtension ready to register in ExtensionHost.
func (pm *PackageManager) BuildExtension(ctx context.Context, rec *InstalledExtensionRecord, env map[string]string) (*SubprocessExtension, error) {
	if _, _, err := HydratePackage(ctx, pm.Store, rec, pm.StateDir); err != nil {
		return nil, err
	}
	if err := VerifyRuntimeMinVersion(ctx, rec.Manifest.Runtime.Command, rec.Manifest.Runtime.MinVersion, env); err != nil {
		return nil, err
	}
	spOpts, err := BuildSubprocessOptionsFromRecord(rec, pm.StateDir, env)
	if err != nil {
		return nil, err
	}
	return NewSubprocessExtension(spOpts)
}
