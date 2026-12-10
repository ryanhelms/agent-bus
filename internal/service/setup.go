package service

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	kservice "github.com/kardianos/service"

	"github.com/ryanhelms/agent-bus/internal/bus"
	"github.com/ryanhelms/agent-bus/internal/cli"
	"github.com/ryanhelms/agent-bus/internal/config"
	buserr "github.com/ryanhelms/agent-bus/internal/errors"
	"github.com/ryanhelms/agent-bus/internal/natsutil"
	"github.com/ryanhelms/agent-bus/internal/tlsutil"
	"github.com/ryanhelms/agent-bus/internal/version"
)

// OnboardingRecord persists the user's completed first-run setup mode under `<root>/onboarding.json`.
type OnboardingRecord struct {
	Version        string `json:"version"`
	WireVersion    string `json:"wire_version"`
	Mode           string `json:"mode"` // service | local | external
	Profile        string `json:"profile,omitempty"`
	ConfigPath     string `json:"config_path,omitempty"`
	NATSURL        string `json:"nats_url,omitempty"`
	FallbackReason string `json:"fallback_reason,omitempty"`
	CompletedAt    string `json:"completed_at"`
}

// SetupOptions configures the idempotent `agent-bus setup` workflow.
type SetupOptions struct {
	Service        Options
	Mode           string // auto | service | local | external
	NonInteractive bool
	HealthTimeout  time.Duration
	PollInterval   time.Duration

	// Injectable hooks for deterministic testing without mutating host launchd/systemd/SCM.
	ServiceStatusFn  func(opts Options) (string, error)
	ServiceControlFn func(opts Options, action string) error
	StartDetachedFn  func(opts Options) (int, error)
	StopDetachedFn   func(root string) error
	ReadDescriptorFn func(root string) map[string]any
	VerifyBusFn      func(ctx context.Context, opts Options, mode string) (identity string, routes []string, err error)
}

// SetupResult summarizes the outcome of `agent-bus setup`.
type SetupResult struct {
	OK             bool     `json:"ok"`
	Ready          bool     `json:"ready"`
	Connected      bool     `json:"connected"`
	Message        string   `json:"message"`
	Mode           string   `json:"mode"`
	FallbackReason string   `json:"fallback_reason,omitempty"`
	Version        string   `json:"version"`
	WireVersion    string   `json:"wire_version"`
	ConfigPath     string   `json:"config_path,omitempty"`
	OnboardingPath string   `json:"onboarding_path"`
	Root           string   `json:"root"`
	NATSURL        string   `json:"nats_url,omitempty"`
	Routes         []string `json:"routes"`
	Identity       string   `json:"identity,omitempty"`
	ServiceHealthy bool     `json:"service_healthy"`
	Steps          []string `json:"steps"`
}

// OnboardingPath returns the canonical onboarding marker path inside a bus state root.
func OnboardingPath(root string) string {
	return filepath.Join(root, "onboarding.json")
}

// ReadOnboarding loads `<root>/onboarding.json` if present and valid.
func ReadOnboarding(root string) *OnboardingRecord {
	if root == "" {
		return nil
	}
	raw, err := os.ReadFile(OnboardingPath(root))
	if err != nil {
		return nil
	}
	var rec OnboardingRecord
	if err := json.Unmarshal(raw, &rec); err != nil || rec.Mode == "" {
		return nil
	}
	return &rec
}

func targetUserConfigPath(opts Options) (string, error) {
	env := opts.Env
	if env == nil {
		env = map[string]string{}
	}
	userCfg := config.DefaultConfigPath(env, env["HOME"])
	if opts.Profile == "" {
		return userCfg, nil
	}
	if err := config.ValidateProfileName(opts.Profile); err != nil {
		return "", err
	}
	return filepath.Join(filepath.Dir(userCfg), "profiles", opts.Profile+".json"), nil
}

// WriteLocalProfile atomically writes a trusted user config configured for zero-daemon local mode.
func WriteLocalProfile(opts Options) (string, error) {
	wireCodec, err := normalizeWireCodecOption(opts.WireCodec)
	if err != nil {
		return "", err
	}
	target, err := targetUserConfigPath(opts)
	if err != nil {
		return "", err
	}
	doc := map[string]any{}
	if raw, err := os.ReadFile(target); err == nil {
		_ = json.Unmarshal(raw, &doc)
	}
	if _, ok := doc["agent"]; !ok && opts.Agent != "" {
		doc["agent"] = opts.Agent
	}
	doc["root"] = opts.Root
	doc["routes"] = []string{"local"}
	if wireCodec != "" {
		doc["wire_codec"] = wireCodec
	}
	ads, _ := doc["adapters"].(map[string]any)
	if ads == nil {
		ads = map[string]any{}
	}
	delete(ads, "nats")
	ads["local"] = map[string]any{"type": "local"}
	doc["adapters"] = ads
	delete(doc, "directory")
	doc["mailbox"] = map[string]any{"type": "filesystem"}
	if protoDoc, ok := doc["protocol"].(map[string]any); ok {
		for _, key := range []string{"store", "registry"} {
			if subDoc, ok := protoDoc[key].(map[string]any); ok {
				if tp, _ := subDoc["type"].(string); tp == "nats" {
					delete(protoDoc, key)
				}
			}
		}
		if len(protoDoc) == 0 {
			delete(doc, "protocol")
		} else {
			doc["protocol"] = protoDoc
		}
	}
	if err := writeJSONAtomic(target, doc, 0o600); err != nil {
		return "", err
	}
	return target, nil
}

func isLoopbackNATSURL(raw string) bool {
	u, err := url.Parse(strings.TrimSpace(raw))
	if err != nil || u.Host == "" {
		return true
	}
	h := strings.ToLower(u.Hostname())
	return h == "" || h == "127.0.0.1" || h == "localhost" || h == "::1"
}

func defaultServiceStatus(opts Options) (string, error) {
	svc, err := kservice.New(&serviceProgram{opts: opts}, serviceConfig(opts))
	if err != nil {
		return "unsupported", err
	}
	st, err := svc.Status()
	if err != nil {
		if strings.Contains(strings.ToLower(err.Error()), "not installed") {
			return "not_installed", nil
		}
		return "unsupported", err
	}
	return kserviceStatusString(st), nil
}

func defaultServiceControl(opts Options, action string) error {
	svc, err := kservice.New(&serviceProgram{opts: opts}, serviceConfig(opts))
	if err != nil {
		return err
	}
	return kservice.Control(svc, action)
}

func startDetachedDaemon(opts Options) (int, error) {
	exe, err := os.Executable()
	if err != nil {
		return 0, err
	}
	args := append([]string(nil), serviceConfig(opts).Arguments...)
	args = append(args, "--foreground")
	cmd := exec.Command(exe, args...)
	// service.Run writes directly to <root>/logs/service.log; leave stdio detached to avoid duplicate log lines.
	cmd.Stdout = nil
	cmd.Stderr = nil
	cmd.Stdin = nil
	if len(opts.Env) > 0 {
		envList := make([]string, 0, len(opts.Env))
		for k, v := range opts.Env {
			envList = append(envList, k+"="+v)
		}
		cmd.Env = envList
	}
	setDetachedSysProcAttr(cmd)
	if err := cmd.Start(); err != nil {
		return 0, err
	}
	pid := cmd.Process.Pid
	_ = cmd.Process.Release()
	return pid, nil
}

func stopDetachedService(root string) error {
	desc := bus.ReadServiceDescriptor(root)
	pid := descriptorPID(desc)
	if pid <= 0 || !isPIDAlive(pid) {
		return nil
	}
	if err := signalTerminatePID(pid); err != nil {
		return err
	}
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		if !isPIDAlive(pid) {
			return nil
		}
		time.Sleep(100 * time.Millisecond)
	}
	return nil
}

func descriptorPID(desc map[string]any) int {
	if desc == nil {
		return 0
	}
	switch v := desc["pid"].(type) {
	case int:
		return v
	case int64:
		return int(v)
	case float64:
		return int(v)
	case string:
		n, _ := strconv.Atoi(v)
		return n
	default:
		return 0
	}
}

func defaultVerifyBus(ctx context.Context, opts Options, mode string) (string, []string, error) {
	b, err := bus.Open(ctx, bus.OpenOptions{
		CWD:     opts.CWD,
		Env:     opts.Env,
		Profile: opts.Profile,
		Agent:   opts.Agent,
		Offline: mode == "local",
	})
	if err != nil {
		return "", nil, err
	}
	defer func() { _ = b.Close() }()

	id := ""
	if b.Identity != nil {
		id = b.Identity.Address
		if id == "" {
			id = b.Identity.Mailbox
		}
		if id == "" {
			id = b.Identity.Agent
		}
	}
	routes := b.Config.Routes()
	rep := bus.RunDoctor(ctx, bus.DoctorOptions{
		CWD:     opts.CWD,
		Env:     opts.Env,
		Profile: opts.Profile,
		Agent:   opts.Agent,
		Offline: mode == "local",
	})
	if rep != nil && rep.Fail > 0 {
		for _, c := range rep.Checks {
			if c.Level == "fail" {
				return id, routes, buserr.New("setup_doctor_failed", c.Text)
			}
		}
	}
	return id, routes, nil
}

func isDescriptorHealthy(desc map[string]any) bool {
	if desc == nil {
		return false
	}
	running, _ := desc["running"].(bool)
	healthy, _ := desc["healthy"].(bool)
	draining, _ := desc["draining"].(bool)
	return running && healthy && !draining
}

func waitForHealthyDescriptor(ctx context.Context, root string, timeout, interval time.Duration, readFn func(string) map[string]any) (map[string]any, bool) {
	deadline := time.Now().Add(timeout)
	for {
		desc := readFn(root)
		if isDescriptorHealthy(desc) {
			return desc, true
		}
		if time.Now().After(deadline) {
			return desc, false
		}
		select {
		case <-ctx.Done():
			return desc, false
		case <-time.After(interval):
		}
	}
}

// Setup runs the idempotent first-run / repair provisioning flow for Agent Bus.
// It logs human-readable progress lines to progressOut while building a structured SetupResult.
func Setup(ctx context.Context, opts SetupOptions, progressOut io.Writer) (*SetupResult, error) {
	if opts.Service.Env == nil {
		opts.Service.Env = map[string]string{}
	}
	if opts.HealthTimeout <= 0 {
		opts.HealthTimeout = 15 * time.Second
	}
	if opts.PollInterval <= 0 {
		opts.PollInterval = 150 * time.Millisecond
	}
	if opts.ServiceStatusFn == nil {
		opts.ServiceStatusFn = defaultServiceStatus
	}
	if opts.ServiceControlFn == nil {
		opts.ServiceControlFn = defaultServiceControl
	}
	if opts.StartDetachedFn == nil {
		opts.StartDetachedFn = startDetachedDaemon
	}
	if opts.StopDetachedFn == nil {
		opts.StopDetachedFn = stopDetachedService
	}
	if opts.ReadDescriptorFn == nil {
		opts.ReadDescriptorFn = bus.ReadServiceDescriptor
	}
	if opts.VerifyBusFn == nil {
		opts.VerifyBusFn = defaultVerifyBus
	}

	var steps []string
	logStep := func(msg string) {
		steps = append(steps, msg)
		if progressOut != nil {
			_, _ = fmt.Fprintf(progressOut, "[agent-bus] %s\n", msg)
		}
	}

	explicitAgent := strings.TrimSpace(opts.Service.Agent)
	wireCodec, err := normalizeWireCodecOption(opts.Service.WireCodec)
	if err != nil {
		return nil, err
	}
	opts.Service.WireCodec = wireCodec
	cfg, err := resolveServicePaths(&opts.Service)
	if err != nil {
		return nil, err
	}
	// Preserve empty Agent unless explicitly requested so multi-harness sessions resolve their own identities.
	opts.Service.Agent = explicitAgent
	targetCfgPath, err := targetUserConfigPath(opts.Service)
	if err != nil {
		return nil, err
	}
	existingOnboarding := ReadOnboarding(opts.Service.Root)

	mode := strings.ToLower(strings.TrimSpace(opts.Mode))
	if mode == "" {
		mode = "auto"
	}
	if opts.Service.ExternalNATS != "" && mode == "auto" {
		mode = "external"
	}
	switch mode {
	case "auto", "service", "local", "external":
	default:
		return nil, buserr.New("usage", "--mode must be one of auto, service, local, external")
	}

	effectiveMode := mode
	existingExternalURL := ""
	var existingNatsAd map[string]any
	if natsAd := natsAdapterMap(cfg); natsAd != nil {
		existingNatsAd = natsAd
		cc := configToFirstServer(natsAd)
		if cc != "" && !isLoopbackNATSURL(cc) {
			existingExternalURL = cc
		}
	}

	if mode == "auto" {
		if existingExternalURL != "" {
			effectiveMode = "external"
			opts.Service.ExternalNATS = existingExternalURL
			existingCC := natsutil.ClientConfigFromMap(existingNatsAd)
			if opts.Service.TokenEnv == "" && existingCC.TokenEnv != "" {
				opts.Service.TokenEnv = existingCC.TokenEnv
			}
			if opts.Service.UserEnv == "" && existingCC.UserEnv != "" {
				opts.Service.UserEnv = existingCC.UserEnv
			}
			if opts.Service.PasswordEnv == "" && existingCC.PasswordEnv != "" {
				opts.Service.PasswordEnv = existingCC.PasswordEnv
			}
			if opts.Service.CredsFile == "" && existingCC.CredsFile != "" {
				opts.Service.CredsFile = existingCC.CredsFile
			}
			if opts.Service.CAFile == "" && !opts.Service.NoTLS && existingCC.TLS != nil && existingCC.TLS.CAFile != "" {
				opts.Service.CAFile = existingCC.TLS.CAFile
			}
		} else if existingOnboarding != nil && existingOnboarding.Mode == "local" && len(cfg.Routes()) > 0 && cfg.Routes()[0] == "local" {
			effectiveMode = "local"
		} else {
			effectiveMode = "service"
		}
	}

	var (
		configPath     string
		natsURL        string
		fallbackReason string
		serviceHealthy bool
	)

	if effectiveMode == "service" {
		opts.Service.WriteProfile = true
		p := opts.Service.Port
		if p <= 0 {
			p = 4222
		}
		dh := dialableHost(opts.Service.Host)
		if strings.Contains(dh, ":") && !strings.HasPrefix(dh, "[") {
			dh = "[" + dh + "]"
		}
		scheme := "tls"
		caFile := ""
		if opts.Service.NoTLS {
			scheme = "nats"
		} else {
			logStep("Generating/verifying pure-Go TLS CA and server certificates...")
			bundle, certErr := tlsutil.EnsureCAAndServerCert(tlsutil.CertOptions{
				Dir:   opts.Service.TLSDir,
				Hosts: collectSANHosts(opts.Service),
			})
			if certErr != nil {
				if mode == "auto" {
					fallbackReason = fmt.Sprintf("TLS provisioning failed: %v", certErr)
					logStep(fmt.Sprintf("%s; falling back to zero-daemon local mode.", fallbackReason))
					effectiveMode = "local"
				} else {
					return nil, certErr
				}
			} else {
				caFile = bundle.CAFile
			}
		}

		if effectiveMode == "service" {
			natsURL = fmt.Sprintf("%s://%s:%d", scheme, dh, p)
			logStep(fmt.Sprintf("Writing trusted profile (%s -> %s)...", targetCfgPath, natsURL))
			writtenPath, wpErr := WriteTrustedProfile(opts.Service, natsURL, caFile)
			if wpErr != nil {
				return nil, wpErr
			}
			configPath = writtenPath

			desc := opts.ReadDescriptorFn(opts.Service.Root)
			if isDescriptorHealthy(desc) && (descriptorPID(desc) <= 0 || isPIDAlive(descriptorPID(desc))) {
				serviceHealthy = true
				if u, ok := desc["nats_url"].(string); ok && u != "" {
					natsURL = u
				}
				logStep(fmt.Sprintf("Local embedded NATS service is already running and healthy (%s).", natsURL))
			} else {
				osState, statusErr := opts.ServiceStatusFn(opts.Service)
				svcErr := statusErr
				if svcErr == nil {
					if osState == "not_installed" {
						logStep("Installing OS user service for embedded NATS JetStream + Authority...")
						svcErr = opts.ServiceControlFn(opts.Service, "install")
					}
					if svcErr == nil && osState != "running" {
						logStep("Starting Agent Bus background service...")
						svcErr = opts.ServiceControlFn(opts.Service, "start")
					} else if svcErr == nil && osState == "running" {
						logStep("Restarting unhealthy Agent Bus background service...")
						svcErr = opts.ServiceControlFn(opts.Service, "restart")
					}
				}
				startedVia := "os_service"
				if svcErr != nil {
					logStep(fmt.Sprintf("OS service manager unavailable (%v); starting detached local embedded NATS service...", svcErr))
					pid, detErr := opts.StartDetachedFn(opts.Service)
					if detErr != nil {
						if mode == "auto" {
							fallbackReason = fmt.Sprintf("embedded NATS daemon unavailable (%v)", detErr)
							logStep(fmt.Sprintf("%s; falling back to zero-daemon local mode.", fallbackReason))
							effectiveMode = "local"
						} else {
							return nil, buserr.Wrap("service_setup_failed", "failed to start Agent Bus local NATS service", detErr)
						}
					} else {
						startedVia = fmt.Sprintf("detached_pid_%d", pid)
						svcErr = nil
					}
				}
				if effectiveMode == "service" && svcErr == nil {
					logStep("Waiting for embedded NATS service health check...")
					readyDesc, ok := waitForHealthyDescriptor(ctx, opts.Service.Root, opts.HealthTimeout, opts.PollInterval, opts.ReadDescriptorFn)
					if ok {
						serviceHealthy = true
						if u, hasU := readyDesc["nats_url"].(string); hasU && u != "" {
							natsURL = u
						}
						logStep(fmt.Sprintf("Local embedded NATS service is healthy (%s, %s).", natsURL, startedVia))
					} else if mode == "auto" {
						fallbackReason = "embedded NATS service did not become healthy before timeout"
						logStep(fmt.Sprintf("%s; falling back to zero-daemon local mode.", fallbackReason))
						effectiveMode = "local"
					} else {
						return nil, buserr.New("service_unhealthy", "Agent Bus service did not report healthy before timeout")
					}
				}
			}
		}
	}

	if effectiveMode == "local" {
		stopLocalEmbeddedService(opts, logStep)
		if err := os.MkdirAll(opts.Service.Root, 0o700); err != nil {
			return nil, err
		}
		writtenPath, err := WriteLocalProfile(opts.Service)
		if err != nil {
			return nil, err
		}
		configPath = writtenPath
		natsURL = ""
		serviceHealthy = false
		logStep(fmt.Sprintf("Configured zero-daemon local filesystem mode (%s).", configPath))
	}

	if effectiveMode == "external" {
		ext := strings.TrimSpace(opts.Service.ExternalNATS)
		if ext == "" {
			ext = existingExternalURL
		}
		if ext == "" {
			return nil, buserr.New("usage", "--external-nats <url> is required when --mode external")
		}
		stopLocalEmbeddedService(opts, logStep)
		first := strings.TrimSpace(strings.Split(ext, ",")[0])
		natsURL = first
		caFile := strings.TrimSpace(opts.Service.CAFile)
		if caFile == "" {
			caFile = strings.TrimSpace(opts.Service.Env["AGENT_BUS_CA_FILE"])
		}
		writtenPath, err := WriteTrustedProfile(opts.Service, first, caFile)
		if err != nil {
			return nil, err
		}
		configPath = writtenPath
		logStep(fmt.Sprintf("Configured external NATS broker (%s -> %s).", configPath, first))
	}

	logStep("Verifying bus connectivity and agent identity...")
	ident, routes, verifyErr := opts.VerifyBusFn(ctx, opts.Service, effectiveMode)
	if verifyErr != nil {
		return nil, buserr.Wrap("setup_verify_failed", "bus connectivity verification failed: "+verifyErr.Error(), verifyErr)
	}

	rec := OnboardingRecord{
		Version:        version.Version,
		WireVersion:    version.WireVersion,
		Mode:           effectiveMode,
		Profile:        opts.Service.Profile,
		ConfigPath:     configPath,
		NATSURL:        natsURL,
		FallbackReason: fallbackReason,
		CompletedAt:    time.Now().UTC().Format(time.RFC3339),
	}
	onboardPath := OnboardingPath(opts.Service.Root)
	if err := writeJSONAtomic(onboardPath, rec, 0o600); err != nil {
		return nil, err
	}

	summary := fmt.Sprintf("agent-bus is ready and connected (v%s, mode=%s", version.Version, effectiveMode)
	if natsURL != "" {
		summary += fmt.Sprintf(", nats=%s", natsURL)
	} else if len(routes) > 0 {
		summary += fmt.Sprintf(", routes=%s", strings.Join(routes, ","))
	}
	if ident != "" {
		summary += fmt.Sprintf(", identity=%s", ident)
	}
	summary += ")"
	logStep(summary)

	return &SetupResult{
		OK:             true,
		Ready:          true,
		Connected:      true,
		Message:        "agent-bus is ready and connected",
		Mode:           effectiveMode,
		FallbackReason: fallbackReason,
		Version:        version.Version,
		WireVersion:    version.WireVersion,
		ConfigPath:     configPath,
		OnboardingPath: onboardPath,
		Root:           opts.Service.Root,
		NATSURL:        natsURL,
		Routes:         routes,
		Identity:       ident,
		ServiceHealthy: serviceHealthy,
		Steps:          steps,
	}, nil
}

func configToFirstServer(natsAd map[string]any) string {
	if s, ok := natsAd["server"].(string); ok && strings.TrimSpace(s) != "" {
		return strings.TrimSpace(s)
	}
	switch v := natsAd["servers"].(type) {
	case []string:
		if len(v) > 0 {
			return strings.TrimSpace(v[0])
		}
	case []any:
		for _, item := range v {
			if s, ok := item.(string); ok && strings.TrimSpace(s) != "" {
				return strings.TrimSpace(s)
			}
		}
	}
	return ""
}

func stopLocalEmbeddedService(opts SetupOptions, logStep func(string)) {
	desc := opts.ReadDescriptorFn(opts.Service.Root)
	if desc == nil {
		return
	}
	running, _ := desc["running"].(bool)
	descMode, _ := desc["mode"].(string)
	if !running || (descMode != "" && descMode != "embedded") {
		return
	}
	logStep("Stopping running local embedded NATS service...")
	osStopped := false
	if st, stErr := opts.ServiceStatusFn(opts.Service); stErr == nil && st == "running" {
		if err := opts.ServiceControlFn(opts.Service, "stop"); err == nil {
			osStopped = true
		}
	}
	still := opts.ReadDescriptorFn(opts.Service.Root)
	stillRunning, _ := still["running"].(bool)
	if !osStopped || stillRunning {
		_ = opts.StopDetachedFn(opts.Service.Root)
	}
}

var mcpSetupOptionsHook func(*SetupOptions)

// MCPSetup runs non-interactive idempotent Agent Bus provisioning for MCP tool handlers.
func MCPSetup(ctx context.Context, cwd string, env map[string]string, args map[string]any) (any, error) {
	mode, err := mcpArgString(args, "mode")
	if err != nil {
		return nil, err
	}
	extNATS, err := mcpArgString(args, "external_nats")
	if err != nil {
		return nil, err
	}
	caFile, err := mcpArgString(args, "ca_file")
	if err != nil {
		return nil, err
	}
	tokenEnv, err := mcpArgString(args, "token_env")
	if err != nil {
		return nil, err
	}
	userEnv, err := mcpArgString(args, "user_env")
	if err != nil {
		return nil, err
	}
	passwordEnv, err := mcpArgString(args, "password_env")
	if err != nil {
		return nil, err
	}
	credsFile, err := mcpArgString(args, "creds_file")
	if err != nil {
		return nil, err
	}
	profile, err := mcpArgString(args, "profile")
	if err != nil {
		return nil, err
	}
	root, err := mcpArgString(args, "root")
	if err != nil {
		return nil, err
	}
	host, err := mcpArgString(args, "host")
	if err != nil {
		return nil, err
	}
	port, hasPort, err := mcpArgInt(args, "port")
	if err != nil {
		return nil, err
	}
	if hasPort && (port < 0 || port > 65535) {
		return nil, buserr.New("usage", "port must be between 0 and 65535")
	}
	namespace, err := mcpArgString(args, "namespace")
	if err != nil {
		return nil, err
	}
	noTLS, err := mcpArgBool(args, "no_tls")
	if err != nil {
		return nil, err
	}
	agent, err := mcpArgString(args, "agent")
	if err != nil {
		return nil, err
	}
	wireCodec, err := mcpArgString(args, "wire_codec")
	if err != nil {
		return nil, err
	}

	setupOpts := SetupOptions{
		Service: Options{
			CWD:          cwd,
			Env:          copyEnv(env),
			Profile:      profile,
			Root:         root,
			ExternalNATS: extNATS,
			Host:         host,
			Port:         port,
			Namespace:    namespace,
			CAFile:       caFile,
			TokenEnv:     tokenEnv,
			UserEnv:      userEnv,
			PasswordEnv:  passwordEnv,
			CredsFile:    credsFile,
			NoTLS:        noTLS,
			Agent:        agent,
			WireCodec:    wireCodec,
		},
		Mode:           mode,
		NonInteractive: true,
	}
	if mcpSetupOptionsHook != nil {
		mcpSetupOptionsHook(&setupOpts)
	}
	return Setup(ctx, setupOpts, io.Discard)
}

// SetupCLIHandler handles `agent-bus setup [--mode auto|service|local|external] ...`.
func SetupCLIHandler(ctx context.Context, rt *cli.Runtime, args []string, flags cli.ParsedFlags) (int, error) {
	port := 0
	if flags.Has("port") {
		p, err := flags.PositiveInt("port")
		if err != nil {
			return cli.ExitUsage, err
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

	mode := flags.Str("mode")
	if mode == "" && len(args) > 0 {
		mode = args[0]
	}

	progressOut := rt.Stdout
	if flags.Bool("json") {
		progressOut = rt.Stderr
	}

	res, err := Setup(ctx, SetupOptions{
		Service: Options{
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
			TokenEnv:     flags.Str("token-env"),
			UserEnv:      flags.Str("user-env"),
			PasswordEnv:  flags.Str("password-env"),
			CredsFile:    flags.Str("creds-file"),
			NoTLS:        flags.Bool("no-tls"),
			Agent:        flags.Str("agent"),
			WireCodec:    flags.Str("wire-codec"),
		},
		Mode:           mode,
		NonInteractive: flags.Bool("non-interactive"),
	}, progressOut)
	if err != nil {
		return buserr.Classify(err).CLIExit, err
	}

	if flags.Bool("json") {
		raw, _ := json.MarshalIndent(res, "", "  ")
		_, _ = fmt.Fprintln(rt.Stdout, string(raw))
	}
	return cli.ExitOK, nil
}
