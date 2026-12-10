// Package service manages the OS-agnostic Agent Bus daemon lifecycle
// (macOS launchd, Linux systemd --user, Windows SCM, and container foreground PID 1),
// embedding NATS JetStream with pure-Go TLS, auto-provisioning streams/buckets,
// running the Messaging Authority + ExtensionHost, and performing graceful barrier drains.
package service

import (
	"bufio"
	"context"
	"crypto/tls"
	"encoding/json"
	"fmt"
	"io"
	"net/url"
	"os"
	"os/signal"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	kservice "github.com/kardianos/service"
	natsserver "github.com/nats-io/nats-server/v2/server"

	"github.com/ryanhelms/agent-bus/internal/authority"
	"github.com/ryanhelms/agent-bus/internal/bus"
	"github.com/ryanhelms/agent-bus/internal/cli"
	"github.com/ryanhelms/agent-bus/internal/config"
	buserr "github.com/ryanhelms/agent-bus/internal/errors"
	"github.com/ryanhelms/agent-bus/internal/events"
	"github.com/ryanhelms/agent-bus/internal/identity"
	"github.com/ryanhelms/agent-bus/internal/natsutil"
	"github.com/ryanhelms/agent-bus/internal/protocol"
	"github.com/ryanhelms/agent-bus/internal/tlsutil"
	"github.com/ryanhelms/agent-bus/internal/version"
)

// Options configures the Agent Bus background service runner and lifecycle commands.
type Options struct {
	CWD          string
	Env          map[string]string
	Profile      string
	Root         string
	ExternalNATS string
	Host         string
	Port         int // 0 => default 4222, <0 => ephemeral free port
	Namespace    string
	TLSDir       string
	CAFile       string
	NoTLS        bool
	Agent        string
	WriteProfile bool
	Foreground   bool
	DrainTimeout time.Duration
	OnReady      func(desc map[string]any)
}

// Descriptor describes live service health persisted atomically at `<root>/service.json`.
type Descriptor struct {
	Installed     bool     `json:"installed"`
	Running       bool     `json:"running"`
	Healthy       bool     `json:"healthy"`
	Draining      bool     `json:"draining"`
	Mode          string   `json:"mode"` // embedded | external
	PID           int      `json:"pid"`
	Version       string   `json:"version"`
	WireVersion   string   `json:"wire_version"`
	Namespace     string   `json:"namespace"`
	NATSURL       string   `json:"nats_url"`
	ExternalNATS  string   `json:"external_nats,omitempty"`
	TLS           bool     `json:"tls"`
	TLSCAFile     string   `json:"tls_ca_file,omitempty"`
	CAFingerprint string   `json:"ca_fingerprint,omitempty"`
	Profile       string   `json:"profile,omitempty"`
	ProfilePath   string   `json:"profile_path,omitempty"`
	LogFile       string   `json:"log_file"`
	EventStream   string   `json:"event_stream,omitempty"`
	NonceStream   string   `json:"nonce_stream,omitempty"`
	StartedAt     string   `json:"started_at"`
	UpdatedAt     string   `json:"updated_at"`
	StoppedAt     string   `json:"stopped_at,omitempty"`
	Hosts         []string `json:"hosts,omitempty"`
}

func writeJSONAtomic(path string, v any, mode os.FileMode) error {
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return err
	}
	raw, err := json.MarshalIndent(v, "", "  ")
	if err != nil {
		return err
	}
	raw = append(raw, '\n')
	tmp := fmt.Sprintf("%s.tmp.%d", path, os.Getpid())
	if err := os.WriteFile(tmp, raw, mode); err != nil {
		return err
	}
	if err := os.Rename(tmp, path); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	return os.Chmod(path, mode)
}

func resolveServicePaths(opts *Options) (*config.Config, error) {
	env := opts.Env
	if env == nil {
		env = map[string]string{}
	}
	cfg, err := config.LoadConfig(config.LoadOptions{
		CWD:     opts.CWD,
		Env:     env,
		Profile: opts.Profile,
	})
	if err != nil && opts.Profile != "" && (buserr.HasCode(err, "not_found") || strings.Contains(err.Error(), "not found")) {
		cfg, err = config.LoadConfig(config.LoadOptions{
			CWD: opts.CWD,
			Env: env,
		})
	}
	if err != nil {
		return nil, err
	}
	if opts.Root == "" {
		opts.Root = cfg.Root()
	}
	if opts.Namespace == "" {
		if ns := natsutil.ClientConfigFromMap(natsAdapterMap(cfg)).Namespace; ns != "" {
			opts.Namespace = ns
		} else {
			opts.Namespace = natsutil.DefaultNamespace
		}
	}
	if opts.Agent == "" {
		opts.Agent = cfg.Agent()
	}
	if opts.Agent == "" {
		opts.Agent = "agent-bus-authority"
	}
	if opts.Host == "" {
		opts.Host = "127.0.0.1"
	}
	if opts.TLSDir == "" {
		opts.TLSDir = filepath.Join(opts.Root, "tls")
	}
	if opts.DrainTimeout <= 0 {
		opts.DrainTimeout = 10 * time.Second
	}
	return cfg, nil
}

func natsAdapterMap(cfg *config.Config) map[string]any {
	if cfg == nil {
		return nil
	}
	adMap, _ := cfg.Raw["adapters"].(map[string]any)
	for name, raw := range adMap {
		m, _ := raw.(map[string]any)
		if m == nil {
			continue
		}
		tp, _ := m["type"].(string)
		if tp == "" {
			tp = name
		}
		if tp == "nats" {
			return m
		}
	}
	return nil
}

func dialableHost(host string) string {
	switch strings.TrimSpace(host) {
	case "", "0.0.0.0":
		return "127.0.0.1"
	case "::", "[::]":
		return "::1"
	default:
		return host
	}
}

func collectSANHosts(opts Options) []string {
	var hosts []string
	seen := map[string]bool{}
	add := func(h string) {
		h = strings.TrimSpace(h)
		if h != "" && h != "0.0.0.0" && h != "::" && !seen[h] {
			seen[h] = true
			hosts = append(hosts, h)
		}
	}
	add(opts.Host)
	if opts.Host == "0.0.0.0" || opts.Host == "::" {
		if hn, err := os.Hostname(); err == nil {
			add(hn)
		}
	}
	if raw := opts.Env["AGENT_BUS_TLS_HOSTS"]; raw != "" {
		for _, part := range strings.Split(raw, ",") {
			add(part)
		}
	}
	return hosts
}

// WriteTrustedProfile atomically writes a trusted user config/profile pointing at the local service.
// It never writes inside project directories.
func WriteTrustedProfile(opts Options, natsURL, caFile string) (string, error) {
	env := opts.Env
	userCfg := config.DefaultConfigPath(env, env["HOME"])
	target := userCfg
	if opts.Profile != "" {
		if err := config.ValidateProfileName(opts.Profile); err != nil {
			return "", err
		}
		target = filepath.Join(filepath.Dir(userCfg), "profiles", opts.Profile+".json")
	}
	natsCfg := map[string]any{
		"type":      "nats",
		"servers":   []string{natsURL},
		"namespace": opts.Namespace,
		"provision": false,
	}
	if caFile != "" {
		natsCfg["tls"] = map[string]any{"ca_file": caFile}
	}
	doc := map[string]any{}
	if raw, err := os.ReadFile(target); err == nil {
		_ = json.Unmarshal(raw, &doc)
	}
	if _, ok := doc["agent"]; !ok && opts.Agent != "" && opts.Agent != "agent-bus-authority" {
		doc["agent"] = opts.Agent
	}
	doc["root"] = opts.Root
	doc["routes"] = []string{"nats"}
	ads, _ := doc["adapters"].(map[string]any)
	if ads == nil {
		ads = map[string]any{}
	}
	ads["nats"] = natsCfg
	doc["adapters"] = ads

	storeRef := map[string]any{
		"type":      "nats",
		"servers":   []string{natsURL},
		"namespace": opts.Namespace,
		"provision": false,
	}
	mailboxRef := map[string]any{
		"type":      "nats",
		"servers":   []string{natsURL},
		"namespace": opts.Namespace,
		"provision": true,
	}
	if caFile != "" {
		storeRef["tls"] = map[string]any{"ca_file": caFile}
		mailboxRef["tls"] = map[string]any{"ca_file": caFile}
	}
	doc["directory"] = storeRef
	doc["mailbox"] = mailboxRef
	protoDoc, _ := doc["protocol"].(map[string]any)
	if protoDoc == nil {
		protoDoc = map[string]any{}
	}
	protoDoc["store"] = storeRef
	doc["protocol"] = protoDoc

	if err := writeJSONAtomic(target, doc, 0o600); err != nil {
		return "", err
	}
	return target, nil
}

// Run starts the Agent Bus runtime service (embedded JetStream or external NATS,
// pure-Go TLS PKI, auto-provisioning, Messaging Authority, and ExtensionHost),
// writes `<root>/service.json`, and gracefully drains active RPCs on ctx cancellation.
func Run(ctx context.Context, opts Options, logOut io.Writer) error {
	cfg, err := resolveServicePaths(&opts)
	if err != nil {
		return err
	}
	if _, err := natsutil.ValidateNamespace(opts.Namespace); err != nil {
		return err
	}
	if err := os.MkdirAll(opts.Root, 0o700); err != nil {
		return err
	}
	logPath := filepath.Join(opts.Root, "logs", "service.log")
	_ = os.MkdirAll(filepath.Dir(logPath), 0o700)
	logFile, err := os.OpenFile(logPath, os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o600)
	if err == nil {
		defer func() { _ = logFile.Close() }()
		if logOut != nil {
			logOut = io.MultiWriter(logOut, logFile)
		} else {
			logOut = logFile
		}
	} else if logOut == nil {
		logOut = io.Discard
	}
	logLine := func(format string, a ...any) {
		_, _ = fmt.Fprintf(logOut, "%s [service] %s\n", time.Now().UTC().Format(time.RFC3339Nano), fmt.Sprintf(format, a...))
	}

	var tlsBundle *tlsutil.CertBundle
	var embeddedSrv *natsserver.Server
	mode := "embedded"
	var clientURLs []string
	var caFile string
	var caFP string
	tlsEnabled := false

	if opts.ExternalNATS != "" {
		mode = "external"
		for _, part := range strings.Split(opts.ExternalNATS, ",") {
			if u := strings.TrimSpace(part); u != "" {
				clientURLs = append(clientURLs, u)
			}
		}
		if len(clientURLs) == 0 {
			return buserr.New("usage", "--external-nats requires a non-empty URL")
		}
		if nm := natsAdapterMap(cfg); nm != nil {
			ccExisting := natsutil.ClientConfigFromMap(nm)
			if ccExisting.TLS != nil && ccExisting.TLS.CAFile != "" {
				caFile = ccExisting.TLS.CAFile
				tlsEnabled = true
			}
		}
		for _, u := range clientURLs {
			if strings.HasPrefix(strings.ToLower(u), "tls://") {
				tlsEnabled = true
			}
		}
	} else {
		sanHosts := collectSANHosts(opts)
		var natsTLS *tls.Config
		if !opts.NoTLS {
			tlsBundle, err = tlsutil.EnsureCAAndServerCert(tlsutil.CertOptions{
				Dir:   opts.TLSDir,
				Hosts: sanHosts,
			})
			if err != nil {
				return err
			}
			natsTLS, err = tlsutil.ServerTLSConfig(tlsBundle)
			if err != nil {
				return err
			}
			caFile = tlsBundle.CAFile
			caFP = tlsBundle.CAFingerprint
			tlsEnabled = true
			logLine("TLS PKI ready (ca_fingerprint=%s)", caFP)
		}

		port := opts.Port
		if port == 0 {
			port = 4222
		}
		storeDir := filepath.Join(opts.Root, "nats-store")
		_ = os.MkdirAll(storeDir, 0o700)
		srvOpts := &natsserver.Options{
			ServerName: "agent-bus-" + opts.Namespace,
			Host:       opts.Host,
			Port:       port,
			JetStream:  true,
			StoreDir:   storeDir,
			NoSigs:     true,
			NoLog:      true,
		}
		if natsTLS != nil {
			srvOpts.TLS = true
			srvOpts.TLSConfig = natsTLS
			srvOpts.TLSTimeout = 5
		}
		embeddedSrv, err = natsserver.NewServer(srvOpts)
		if err != nil {
			return err
		}
		go embeddedSrv.Start()
		if !embeddedSrv.ReadyForConnections(10 * time.Second) {
			embeddedSrv.Shutdown()
			return buserr.New("nats_unavailable", "embedded NATS JetStream did not become ready within 10s")
		}
		clientURL := embeddedSrv.ClientURL()
		if parsed, pErr := url.Parse(clientURL); pErr == nil {
			if natsTLS != nil {
				parsed.Scheme = "tls"
			}
			hostPort := parsed.Port()
			dh := dialableHost(parsed.Hostname())
			if hostPort != "" {
				if strings.Contains(dh, ":") && !strings.HasPrefix(dh, "[") {
					parsed.Host = fmt.Sprintf("[%s]:%s", dh, hostPort)
				} else {
					parsed.Host = fmt.Sprintf("%s:%s", dh, hostPort)
				}
			} else {
				parsed.Host = dh
			}
			clientURL = parsed.String()
		}
		clientURLs = []string{clientURL}
		logLine("embedded JetStream listening at %s (namespace=%s)", clientURL, opts.Namespace)
	}

	var cc natsutil.ClientConfig
	nm := natsAdapterMap(cfg)
	if nm != nil {
		cc = natsutil.ClientConfigFromMap(nm)
	}
	cc.Name = "agent-bus-service"
	cc.Servers = clientURLs
	cc.Namespace = opts.Namespace
	// Embedded NATS or unconfigured external NATS provisions idempotently;
	// explicit `provision: false` on external NATS lets least-privilege authority creds connect safely.
	shouldProvision := opts.ExternalNATS == "" || nm == nil || cc.Provision
	if shouldProvision {
		cc.Provision = true
	}
	if caFile != "" {
		cc.TLS = &natsutil.TLSClientConfig{CAFile: caFile}
	}

	js, err := natsutil.OpenJetStream(ctx, cc, opts.Env)
	if err != nil {
		if embeddedSrv != nil {
			embeddedSrv.Shutdown()
		}
		return err
	}
	defer js.Close()

	evSpec, _ := natsutil.EventStreamConfig(opts.Namespace)
	nonSpec, _ := natsutil.NonceStreamConfig(opts.Namespace)
	evStream, _ := evSpec["name"].(string)
	nonceStream, _ := nonSpec["name"].(string)
	if shouldProvision {
		var pErr error
		evStream, nonceStream, pErr = js.ProvisionNamespaceStreams(ctx, opts.Namespace)
		if pErr != nil {
			if embeddedSrv != nil {
				embeddedSrv.Shutdown()
			}
			return pErr
		}
		idBucket := natsutil.DefaultIdentityBucket
		if dirCfg, _ := cfg.Raw["directory"].(map[string]any); dirCfg != nil {
			if b, ok := dirCfg["bucket"].(string); ok && b != "" {
				idBucket = b
			}
		} else if idCfg, _ := cfg.Raw["identity"].(map[string]any); idCfg != nil {
			if dirCfg, _ := idCfg["directory"].(map[string]any); dirCfg != nil {
				if b, ok := dirCfg["bucket"].(string); ok && b != "" {
					idBucket = b
				}
			}
		}
		protoBucket := natsutil.DefaultProtocolBucket
		if pCfg, _ := cfg.Raw["protocol"].(map[string]any); pCfg != nil {
			if rCfg, _ := pCfg["registry"].(map[string]any); rCfg != nil {
				if b, ok := rCfg["bucket"].(string); ok && b != "" {
					protoBucket = b
				}
			}
		}
		if _, kErr := js.KV(idBucket, true); kErr != nil {
			if embeddedSrv != nil {
				embeddedSrv.Shutdown()
			}
			return kErr
		}
		if _, kErr := js.KV(protoBucket, true); kErr != nil {
			if embeddedSrv != nil {
				embeddedSrv.Shutdown()
			}
			return kErr
		}
		logLine("provisioned streams (%s, %s) and KV buckets", evStream, nonceStream)
	} else {
		logLine("external NATS pre-provisioned (streams %s, %s)", evStream, nonceStream)
	}

	profilePath := ""
	if opts.WriteProfile || opts.Profile != "" {
		profilePath, err = WriteTrustedProfile(opts, clientURLs[0], caFile)
		if err != nil {
			if embeddedSrv != nil {
				embeddedSrv.Shutdown()
			}
			return err
		}
		logLine("wrote trusted profile config at %s", profilePath)
		cfg, err = config.LoadConfig(config.LoadOptions{
			CWD:     opts.CWD,
			Env:     opts.Env,
			Profile: opts.Profile,
		})
		if err != nil {
			if embeddedSrv != nil {
				embeddedSrv.Shutdown()
			}
			return err
		}
	}

	// Wire live config backed by the service NATS URL so Directory, Protocol, Authority & Extensions share the backbone.
	natsMap := map[string]any{
		"type":      "nats",
		"servers":   clientURLs,
		"namespace": opts.Namespace,
		"provision": shouldProvision,
	}
	if caFile != "" {
		natsMap["tls"] = map[string]any{"ca_file": caFile}
	}
	cfgCopy := map[string]any{}
	if b, mErr := json.Marshal(cfg.Raw); mErr == nil {
		_ = json.Unmarshal(b, &cfgCopy)
	}
	adsMap, _ := cfgCopy["adapters"].(map[string]any)
	if adsMap == nil {
		adsMap = map[string]any{}
	}
	if existingNats, ok := adsMap["nats"].(map[string]any); ok && existingNats != nil {
		merged := map[string]any{}
		for k, v := range existingNats {
			merged[k] = v
		}
		for k, v := range natsMap {
			merged[k] = v
		}
		adsMap["nats"] = merged
	} else {
		adsMap["nats"] = natsMap
	}
	cfgCopy["adapters"] = adsMap
	svcCfg := &config.Config{
		Raw:        cfgCopy,
		Provenance: cfg.Provenance,
		Sources:    cfg.Sources,
		Profile:    cfg.Profile,
	}

	dirCC := cc
	if idCfg, _ := svcCfg.Raw["identity"].(map[string]any); idCfg != nil {
		if idDirMap, _ := idCfg["directory"].(map[string]any); idDirMap != nil {
			dirCC = natsutil.ClientConfigFromMap(idDirMap)
			if len(dirCC.Servers) == 0 {
				dirCC.Servers = clientURLs
			}
			if dirCC.Namespace == "" {
				dirCC.Namespace = opts.Namespace
			}
			if !shouldProvision {
				dirCC.Provision = false
			}
		}
	}
	dirRows, err := identity.OpenNatsDirectory(ctx, dirCC, opts.Env)
	if err != nil {
		if embeddedSrv != nil {
			embeddedSrv.Shutdown()
		}
		return err
	}
	defer func() { _ = dirRows.Close() }()

	protoCfg, _ := svcCfg.Raw["protocol"].(map[string]any)
	protoReg, err := protocol.OpenRegistry(protocol.RegistryOptions{
		Root:        opts.Root,
		ProtoConfig: protoCfg,
		Env:         opts.Env,
	})
	if err != nil {
		if embeddedSrv != nil {
			embeddedSrv.Shutdown()
		}
		return err
	}
	defer func() { _ = protoReg.Close() }()
	protoRT := protocol.OpenRuntime(protoReg, "service-authority")

	evBus := events.NewBus()
	extHost, err := bus.CreateExtensionHost(ctx, svcCfg, opts.Env, nil, protoRT, evBus, "")
	if err != nil {
		if embeddedSrv != nil {
			embeddedSrv.Shutdown()
		}
		return err
	}
	if err := extHost.Start(ctx); err != nil {
		_ = extHost.Close(context.Background())
		if embeddedSrv != nil {
			embeddedSrv.Shutdown()
		}
		return err
	}
	logLine("extension host started")

	descPath := filepath.Join(opts.Root, "service.json")
	startedAt := time.Now().UTC().Format(time.RFC3339Nano)
	desc := Descriptor{
		Installed:     isServiceInstalled(opts.Profile),
		Running:       true,
		Healthy:       true,
		Draining:      false,
		Mode:          mode,
		PID:           os.Getpid(),
		Version:       version.Version,
		WireVersion:   version.WireVersion,
		Namespace:     opts.Namespace,
		NATSURL:       clientURLs[0],
		ExternalNATS:  opts.ExternalNATS,
		TLS:           tlsEnabled,
		TLSCAFile:     caFile,
		CAFingerprint: caFP,
		Profile:       opts.Profile,
		ProfilePath:   profilePath,
		LogFile:       logPath,
		EventStream:   evStream,
		NonceStream:   nonceStream,
		StartedAt:     startedAt,
		UpdatedAt:     startedAt,
	}
	if tlsBundle != nil {
		desc.Hosts = tlsBundle.SANs
	}

	readyOnce := sync.Once{}
	regMap, _ := svcCfg.Raw["registry"].(map[string]any)
	var admins []string
	if roomsCfg, _ := svcCfg.Raw["rooms"].(map[string]any); roomsCfg != nil {
		if rawAdmins, ok := roomsCfg["admins"].([]any); ok {
			for _, a := range rawAdmins {
				if s, ok := a.(string); ok && s != "" {
					admins = append(admins, s)
				}
			}
		}
	}
	auth, err := authority.New(js, authority.Options{
		Client:          cc,
		Env:             opts.Env,
		Provision:       shouldProvision,
		Admins:          admins,
		Directory:       dirRows,
		Registry:        regMap,
		ProtocolRuntime: protoRT,
		OnReady: func() {
			readyOnce.Do(func() {
				desc.UpdatedAt = time.Now().UTC().Format(time.RFC3339Nano)
				_ = writeJSONAtomic(descPath, desc, 0o600)
				logLine("messaging authority ready at %s", clientURLs[0])
				if opts.OnReady != nil {
					b, _ := json.Marshal(desc)
					var m map[string]any
					_ = json.Unmarshal(b, &m)
					m["path"] = descPath
					opts.OnReady(m)
				}
			})
		},
	})
	if err != nil {
		_ = extHost.Close(context.Background())
		if embeddedSrv != nil {
			embeddedSrv.Shutdown()
		}
		return err
	}

	serveErr := make(chan error, 1)
	go func() {
		serveErr <- auth.Serve(ctx)
	}()

	var retErr error
	select {
	case err := <-serveErr:
		if err != nil && ctx.Err() == nil {
			retErr = err
		}
	case <-ctx.Done():
		logLine("shutdown signal received; starting graceful barrier drain")
		desc.Draining = true
		desc.UpdatedAt = time.Now().UTC().Format(time.RFC3339Nano)
		_ = writeJSONAtomic(descPath, desc, 0o600)

		drainErr := auth.Drain(opts.DrainTimeout)
		if drainErr != nil {
			logLine("authority drain warning: %v", drainErr)
		}
		if sErr := <-serveErr; sErr != nil && !strings.Contains(sErr.Error(), "context canceled") {
			logLine("authority stopped: %v", sErr)
		}
	}

	_ = extHost.Close(context.Background())
	if embeddedSrv != nil {
		embeddedSrv.Shutdown()
		embeddedSrv.WaitForShutdown()
		logLine("embedded NATS server stopped")
	}

	desc.Running = false
	desc.Draining = false
	desc.Healthy = false
	nowStr := time.Now().UTC().Format(time.RFC3339Nano)
	desc.UpdatedAt = nowStr
	desc.StoppedAt = nowStr
	_ = writeJSONAtomic(descPath, desc, 0o600)
	return retErr
}

type serviceProgram struct {
	opts   Options
	cancel context.CancelFunc
	done   chan error
}

func (p *serviceProgram) Start(_ kservice.Service) error {
	ctx, cancel := context.WithCancel(context.Background())
	p.cancel = cancel
	p.done = make(chan error, 1)
	go func() {
		p.done <- Run(ctx, p.opts, nil)
	}()
	return nil
}

func (p *serviceProgram) Stop(_ kservice.Service) error {
	if p.cancel != nil {
		p.cancel()
	}
	if p.done != nil {
		select {
		case err := <-p.done:
			return err
		case <-time.After(15 * time.Second):
			return buserr.New("timeout", "service stop timed out waiting for graceful drain")
		}
	}
	return nil
}

func serviceConfig(opts Options) *kservice.Config {
	name := "com.agentbus.runtime"
	disp := "Agent Bus Runtime"
	if opts.Profile != "" {
		name += "." + opts.Profile
		disp += " (" + opts.Profile + ")"
	}
	var args []string
	args = append(args, "service", "run")
	if opts.Profile != "" {
		args = append(args, "--profile", opts.Profile)
	}
	if opts.Root != "" {
		args = append(args, "--root", opts.Root)
	}
	if opts.Namespace != "" {
		args = append(args, "--namespace", opts.Namespace)
	}
	if opts.ExternalNATS != "" {
		args = append(args, "--external-nats", opts.ExternalNATS)
	}
	if opts.Host != "" {
		args = append(args, "--host", opts.Host)
	}
	if opts.Port != 0 {
		args = append(args, "--port", strconv.Itoa(opts.Port))
	}
	if opts.NoTLS {
		args = append(args, "--no-tls")
	}
	if opts.WriteProfile {
		args = append(args, "--write-profile")
	}
	return &kservice.Config{
		Name:        name,
		DisplayName: disp,
		Description: "Agent Bus NATS JetStream runtime, messaging authority, and extension host",
		Arguments:   args,
		Option: kservice.KeyValue{
			"UserService": true,
		},
	}
}

func isServiceInstalled(profile string) bool {
	s, err := kservice.New(&serviceProgram{}, serviceConfig(Options{Profile: profile}))
	if err != nil {
		return false
	}
	st, err := s.Status()
	return err == nil && st != kservice.StatusUnknown
}

func kserviceStatusString(st kservice.Status) string {
	switch st {
	case kservice.StatusRunning:
		return "running"
	case kservice.StatusStopped:
		return "stopped"
	default:
		return "not_installed"
	}
}

// CLIHandler handles `agent-bus service <install|start|stop|restart|status|logs|uninstall|run>`.
func CLIHandler(ctx context.Context, rt *cli.Runtime, args []string, flags cli.ParsedFlags) (int, error) {
	if len(args) == 0 {
		return cli.ExitUsage, buserr.New("usage", "usage: agent-bus service <install|start|stop|restart|status|logs|uninstall|run>")
	}
	sub := args[0]

	port := 0
	if flags.Has("port") {
		p, pErr := strconv.Atoi(flags.Str("port"))
		if pErr != nil {
			return cli.ExitUsage, buserr.New("usage", "--port must be an integer")
		}
		port = p
	}
	runEnv := map[string]string{}
	for k, v := range rt.Env {
		runEnv[k] = v
	}
	if cfg := flags.Str("config"); cfg != "" {
		runEnv["AGENT_BUS_CONFIG"] = cfg
	}

	opts := Options{
		CWD:          rt.CWD,
		Env:          runEnv,
		Profile:      flags.Str("profile"),
		Root:         flags.Str("root"),
		ExternalNATS: flags.Str("external-nats"),
		Host:         flags.Str("host"),
		Port:         port,
		Namespace:    flags.Str("namespace"),
		TLSDir:       flags.Str("tls-dir"),
		CAFile:       flags.Str("ca-file"),
		NoTLS:        flags.Bool("no-tls"),
		Agent:        flags.Str("agent"),
		WriteProfile: flags.Bool("write-profile"),
		Foreground:   flags.Bool("foreground"),
	}
	cfg, err := resolveServicePaths(&opts)
	if err != nil {
		return cli.ExitError, err
	}
	_ = cfg

	switch sub {
	case "run":
		if opts.Foreground || kservice.Interactive() {
			runCtx, cancel := context.WithCancel(ctx)
			defer cancel()
			sigCh := make(chan os.Signal, 2)
			signal.Notify(sigCh, syscall.SIGINT, syscall.SIGTERM)
			defer signal.Stop(sigCh)
			go func() {
				select {
				case <-sigCh:
					cancel()
				case <-runCtx.Done():
				}
			}()
			if err := Run(runCtx, opts, rt.Stderr); err != nil {
				return buserr.Classify(err).CLIExit, err
			}
			return cli.ExitOK, nil
		}
		prg := &serviceProgram{opts: opts}
		svc, err := kservice.New(prg, serviceConfig(opts))
		if err != nil {
			return cli.ExitError, err
		}
		if err := svc.Run(); err != nil {
			return cli.ExitError, err
		}
		return cli.ExitOK, nil

	case "status":
		desc := bus.ReadServiceDescriptor(opts.Root)
		if pid := descriptorPID(desc); pid > 0 && !isPIDAlive(pid) {
			desc["running"] = false
			desc["healthy"] = false
			desc["stale_pid"] = pid
		}
		svc, err := kservice.New(&serviceProgram{opts: opts}, serviceConfig(opts))
		osStatus := "unsupported"
		if err == nil {
			if st, sErr := svc.Status(); sErr == nil {
				osStatus = kserviceStatusString(st)
			} else if strings.Contains(sErr.Error(), "not installed") {
				osStatus = "not_installed"
			}
		}
		desc["os_service"] = osStatus
		out, _ := json.MarshalIndent(desc, "", "  ")
		if flags.Bool("json") {
			_, _ = fmt.Fprintln(rt.Stdout, string(out))
		} else {
			_, _ = fmt.Fprintf(rt.Stdout, "service status=%s running=%v mode=%v nats=%v\n", osStatus, desc["running"], desc["mode"], desc["nats_url"])
		}
		if flags.Bool("healthy") {
			running, _ := desc["running"].(bool)
			healthy, _ := desc["healthy"].(bool)
			draining, _ := desc["draining"].(bool)
			if !running || !healthy || draining {
				return cli.ExitError, buserr.New("service_unhealthy", fmt.Sprintf("service not healthy (running=%v healthy=%v draining=%v)", running, healthy, draining))
			}
		}
		return cli.ExitOK, nil

	case "logs":
		logPath := filepath.Join(opts.Root, "logs", "service.log")
		nLines := 50
		if flags.Has("lines") {
			n, lErr := flags.PositiveInt("lines")
			if lErr != nil {
				return cli.ExitUsage, lErr
			}
			nLines = n
		}
		raw, err := os.ReadFile(logPath)
		if err != nil {
			if os.IsNotExist(err) {
				if flags.Bool("json") {
					_, _ = fmt.Fprintln(rt.Stdout, `{"lines":[],"log_file":"`+logPath+`"}`)
				} else {
					_, _ = fmt.Fprintln(rt.Stdout, "no service logs yet")
				}
				return cli.ExitOK, nil
			}
			return cli.ExitError, err
		}
		var all []string
		sc := bufio.NewScanner(strings.NewReader(string(raw)))
		for sc.Scan() {
			all = append(all, sc.Text())
		}
		if len(all) > nLines {
			all = all[len(all)-nLines:]
		}
		if flags.Bool("json") {
			b, _ := json.MarshalIndent(map[string]any{"log_file": logPath, "lines": all}, "", "  ")
			_, _ = fmt.Fprintln(rt.Stdout, string(b))
		} else {
			_, _ = fmt.Fprintln(rt.Stdout, strings.Join(all, "\n"))
		}
		return cli.ExitOK, nil

	case "install", "uninstall", "start", "stop", "restart":
		prg := &serviceProgram{opts: opts}
		svc, err := kservice.New(prg, serviceConfig(opts))
		if err != nil {
			return cli.ExitError, err
		}
		if sub == "install" && (opts.WriteProfile || opts.Profile != "") {
			// Ensure TLS PKI exists prior to install if embedded mode.
			if !opts.NoTLS && opts.ExternalNATS == "" {
				b, certErr := tlsutil.EnsureCAAndServerCert(tlsutil.CertOptions{Dir: opts.TLSDir, Hosts: collectSANHosts(opts)})
				if certErr != nil {
					return cli.ExitError, certErr
				}
				p := opts.Port
				if p <= 0 {
					p = 4222
				}
				dh := dialableHost(opts.Host)
				if strings.Contains(dh, ":") && !strings.HasPrefix(dh, "[") {
					dh = "[" + dh + "]"
				}
				_, _ = WriteTrustedProfile(opts, fmt.Sprintf("tls://%s:%d", dh, p), b.CAFile)
			} else if opts.ExternalNATS != "" {
				first := strings.TrimSpace(strings.Split(opts.ExternalNATS, ",")[0])
				_, _ = WriteTrustedProfile(opts, first, opts.CAFile)
			}
		}
		if err := kservice.Control(svc, sub); err != nil {
			switch sub {
			case "start":
				pid, dErr := startDetachedDaemon(opts)
				if dErr != nil {
					return cli.ExitError, err
				}
				out := map[string]any{"ok": true, "action": sub, "service": svc.String(), "mode": "detached", "pid": pid}
				if flags.Bool("json") {
					b, _ := json.MarshalIndent(out, "", "  ")
					_, _ = fmt.Fprintln(rt.Stdout, string(b))
				} else {
					_, _ = fmt.Fprintf(rt.Stdout, "service %s: ok (detached pid=%d)\n", sub, pid)
				}
				return cli.ExitOK, nil
			case "stop":
				if sErr := stopDetachedService(opts.Root); sErr != nil {
					return cli.ExitError, sErr
				}
				out := map[string]any{"ok": true, "action": sub, "service": svc.String(), "mode": "detached"}
				if flags.Bool("json") {
					b, _ := json.MarshalIndent(out, "", "  ")
					_, _ = fmt.Fprintln(rt.Stdout, string(b))
				} else {
					_, _ = fmt.Fprintf(rt.Stdout, "service %s: ok (detached)\n", sub)
				}
				return cli.ExitOK, nil
			case "restart":
				_ = stopDetachedService(opts.Root)
				pid, dErr := startDetachedDaemon(opts)
				if dErr != nil {
					return cli.ExitError, err
				}
				out := map[string]any{"ok": true, "action": sub, "service": svc.String(), "mode": "detached", "pid": pid}
				if flags.Bool("json") {
					b, _ := json.MarshalIndent(out, "", "  ")
					_, _ = fmt.Fprintln(rt.Stdout, string(b))
				} else {
					_, _ = fmt.Fprintf(rt.Stdout, "service %s: ok (detached pid=%d)\n", sub, pid)
				}
				return cli.ExitOK, nil
			default:
				return cli.ExitError, err
			}
		}
		out := map[string]any{"ok": true, "action": sub, "service": svc.String()}
		if flags.Bool("json") {
			b, _ := json.MarshalIndent(out, "", "  ")
			_, _ = fmt.Fprintln(rt.Stdout, string(b))
		} else {
			_, _ = fmt.Fprintf(rt.Stdout, "service %s: ok (%s)\n", sub, svc.String())
		}
		return cli.ExitOK, nil

	default:
		return cli.ExitUsage, buserr.New("usage", "unknown service subcommand: "+slices.Clone(args)[0])
	}
}
