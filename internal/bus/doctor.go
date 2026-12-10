package bus

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"strings"

	"github.com/ryanhelms/agent-bus/internal/config"
	"github.com/ryanhelms/agent-bus/internal/errors"
	"github.com/ryanhelms/agent-bus/internal/router"
	"github.com/ryanhelms/agent-bus/internal/secrets"
	"github.com/ryanhelms/agent-bus/internal/version"
)

// DoctorOptions configures RunDoctor.
type DoctorOptions struct {
	CWD     string
	Env     map[string]string
	Profile string
	Scope   string
	Agent   string
	Offline bool
	Read    bool
}

// DoctorCheck represents a single diagnostic line in DoctorReport.
type DoctorCheck struct {
	Level string `json:"level"` // ok | warn | fail
	ID    string `json:"id"`
	Text  string `json:"text"`
	Fix   string `json:"fix,omitempty"`
}

// DoctorReport summarizes read-only health and configuration checks.
type DoctorReport struct {
	Exit         int           `json:"exit"`
	OK           int           `json:"ok"`
	Warn         int           `json:"warn"`
	Fail         int           `json:"fail"`
	Version      string        `json:"version"`
	WireVersion  string        `json:"wire_version"`
	Checks       []DoctorCheck `json:"checks"`
}

// RunDoctor executes read-only configuration, filesystem, adapter, and protocol checks.
func RunDoctor(ctx context.Context, opts DoctorOptions) *DoctorReport {
	rep := &DoctorReport{
		Version:     version.Version,
		WireVersion: version.WireVersion,
	}
	add := func(level, id, text, fix string) {
		c := DoctorCheck{
			Level: level,
			ID:    id,
			Text:  secrets.ScrubText(text),
			Fix:   secrets.ScrubText(fix),
		}
		rep.Checks = append(rep.Checks, c)
		switch level {
		case "ok":
			rep.OK++
		case "warn":
			rep.Warn++
		case "fail":
			rep.Fail++
		}
	}

	env := opts.Env
	if env == nil {
		env = envFromOS()
	}
	cfg, err := config.LoadConfig(config.LoadOptions{
		CWD:     opts.CWD,
		Env:     env,
		Profile: opts.Profile,
		Scope:   opts.Scope,
	})
	if err != nil {
		add("fail", "config.load", err.Error(), "fix the configuration JSON or set AGENT_BUS_CONFIG")
		rep.Exit = errors.CLIExitError
		return rep
	}
	add("ok", "config.load", fmt.Sprintf("loaded config (%d sources), root=%s", len(cfg.Sources), cfg.Root()), "")

	if len(cfg.ProjectIgnored) > 0 {
		add("warn", "config.project_ignored", fmt.Sprintf("%d untrusted key group(s) ignored from project file", len(cfg.ProjectIgnored)), "")
	}

	agent := opts.Agent
	if agent == "" {
		agent = cfg.Agent()
	}
	if agent == "" {
		add("warn", "identity.agent", "no default agent id configured", "run `agent-bus init` or set AGENT_BUS_AGENT")
	} else {
		add("ok", "identity.agent", "agent="+agent, "")
	}

	// Verify state directory existence/permissions
	stateDir := filepath.Join(cfg.Root(), "state")
	if st, err := os.Stat(stateDir); err == nil {
		if !st.IsDir() {
			add("fail", "state.dir", stateDir+" is not a directory", "remove or rename "+stateDir)
		} else if (st.Mode().Perm() & 0o077) != 0 {
			add("warn", "state.perms", fmt.Sprintf("%s permissions %o allow group/world access", stateDir, st.Mode().Perm()), "chmod 700 "+stateDir)
		} else {
			add("ok", "state.dir", stateDir+" mode 0700", "")
		}
	} else {
		add("ok", "state.dir", stateDir+" (will be created on first use)", "")
	}

	// Open context cleanly in read-only mode
	probeAgent := agent
	if probeAgent == "" {
		probeAgent = "doctor-probe"
	}
	bc, oErr := Open(ctx, OpenOptions{
		CWD:          opts.CWD,
		Env:          env,
		Profile:      opts.Profile,
		Scope:        opts.Scope,
		Agent:        probeAgent,
		Config:       cfg,
		SkipIdentity: agent == "" || opts.Offline,
		ReadOnly:     true,
		NeedProtocol: true,
	})
	if oErr != nil {
		add("fail", "bus.open", oErr.Error(), "check adapter/directory configuration")
		rep.Exit = errors.CLIExitError
		return rep
	}
	defer func() { _ = bc.Close() }()

	if !opts.Offline {
		for name, ad := range bc.Adapters {
			h, hErr := ad.Health(ctx)
			if hErr != nil || h["ok"] == false {
				msg := "health check failed"
				if hErr != nil {
					msg = hErr.Error()
				} else if d, ok := h["detail"].(string); ok && d != "" {
					msg = d
				}
				add("fail", "adapter."+name, fmt.Sprintf("%s unhealthy: %s", name, msg), "check adapter connectivity/credentials")
			} else {
				add("ok", "adapter."+name, fmt.Sprintf("%s healthy (%s)", name, ad.Type()), "")
			}
		}
	} else {
		add("ok", "adapters.offline", fmt.Sprintf("%d adapter(s) configured (offline mode)", len(bc.Adapters)), "")
	}

	if bc.Protocol != nil {
		if _, pErr := bc.Protocol.Registry().Current(ctx); pErr != nil {
			add("fail", "protocol.current", pErr.Error(), "verify protocol keys and registry storage")
		} else {
			add("ok", "protocol.current", "active signed protocol verified", "")
		}
	}

	if opts.Read && bc.Router.Self != "" {
		rcv, rErr := bc.Router.Receive(ctx, router.ReceiveFilter{DryRun: true})
		if rErr != nil {
			add("fail", "inbox.read", rErr.Error(), "check inbox connectivity")
		} else {
			add("ok", "inbox.read", fmt.Sprintf("read-only inbox check succeeded (%d message(s))", len(rcv.Messages)), "")
		}
	}

	if rep.Fail > 0 {
		rep.Exit = errors.CLIExitError
	} else if rep.Warn > 0 {
		rep.Exit = errors.CLIExitPartial
	} else {
		rep.Exit = errors.CLIExitOK
	}
	return rep
}

// FormatReport renders human-readable `doctor` diagnostic output.
func FormatReport(r *DoctorReport) string {
	var lines []string
	for _, c := range r.Checks {
		line := fmt.Sprintf("[%s] %s: %s", strings.ToUpper(c.Level), c.ID, c.Text)
		if c.Fix != "" {
			line += " -> " + c.Fix
		}
		lines = append(lines, line)
	}
	lines = append(lines, fmt.Sprintf("summary: %d ok, %d warn, %d fail (exit %d)", r.OK, r.Warn, r.Fail, r.Exit))
	return strings.Join(lines, "\n")
}
