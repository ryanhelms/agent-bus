package cli

import (
	"bytes"
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func runCLITest(t *testing.T, cwd string, env map[string]string, stdinText string, args ...string) (int, string, string) {
	t.Helper()
	var outBuf, errBuf bytes.Buffer
	code := Run(context.Background(), args, Runtime{
		CWD:    cwd,
		Env:    env,
		Stdout: &outBuf,
		Stderr: &errBuf,
		Stdin:  strings.NewReader(stdinText),
	})
	return code, outBuf.String(), errBuf.String()
}

func TestCLIEndToEndCommandsAndExitCodes(t *testing.T) {
	tmp := t.TempDir()
	home := filepath.Join(tmp, "home")
	repo := filepath.Join(tmp, "repo")
	root := filepath.Join(home, ".local", "state", "agent-bus")
	cfgDir := filepath.Join(home, ".config", "agent-bus")
	_ = os.MkdirAll(repo, 0o755)
	_ = os.MkdirAll(cfgDir, 0o700)

	envAlpha := map[string]string{
		"HOME":                  home,
		"XDG_CONFIG_HOME":       filepath.Join(home, ".config"),
		"XDG_STATE_HOME":        filepath.Join(home, ".local", "state"),
		"AGENT_BUS_CONFIG":      filepath.Join(cfgDir, "config.json"),
		"AGENT_BUS_ROOT":        root,
		"AGENT_BUS_AGENT":       "agent-alpha",
		"AGENT_BUS_HOST":        "claude",
		"AGENT_BUS_SESSION_ID":  "cli-alpha",
		"AGENT_BUS_VERSION":     "0123456789ab",
	}
	envBeta := map[string]string{
		"HOME":                  home,
		"XDG_CONFIG_HOME":       filepath.Join(home, ".config"),
		"XDG_STATE_HOME":        filepath.Join(home, ".local", "state"),
		"AGENT_BUS_CONFIG":      filepath.Join(cfgDir, "config.json"),
		"AGENT_BUS_ROOT":        root,
		"AGENT_BUS_AGENT":       "agent-beta",
		"AGENT_BUS_HOST":        "codex",
		"AGENT_BUS_SESSION_ID":  "cli-beta",
		"AGENT_BUS_VERSION":     "0123456789ab",
	}

	// 1. --version --json
	code, out, errOut := runCLITest(t, repo, envAlpha, "", "--version", "--json")
	if code != ExitOK {
		t.Fatalf("--version exit %d: %s", code, errOut)
	}
	var ver map[string]any
	if err := json.Unmarshal([]byte(out), &ver); err != nil {
		t.Fatalf("version json: %v (%s)", err, out)
	}
	if ver["version"] == "" || ver["wire_version"] == "" {
		t.Fatalf("missing version/wire_version: %+v", ver)
	}

	// 2. Unknown command -> ExitUsage (2)
	code, _, _ = runCLITest(t, repo, envAlpha, "", "not-a-command")
	if code != ExitUsage {
		t.Fatalf("expected ExitUsage (2), got %d", code)
	}

	// 3. init -> doctor -> config explain -> status
	code, _, errOut = runCLITest(t, repo, envAlpha, "", "init", "--agent", "agent-alpha", "--root", root, "--json")
	if code != ExitOK {
		t.Fatalf("init exit %d: %s", code, errOut)
	}
	code, out, errOut = runCLITest(t, repo, envAlpha, "", "doctor", "--offline", "--json")
	if code != ExitOK {
		t.Fatalf("doctor exit %d: %s %s", code, out, errOut)
	}
	code, out, errOut = runCLITest(t, repo, envAlpha, "", "config", "explain", "--json")
	if code != ExitOK || !strings.Contains(out, root) {
		t.Fatalf("config explain exit=%d out=%s err=%s", code, out, errOut)
	}

	// 4. identity show --meta role=architect -> identity list --meta role=architect
	code, out, errOut = runCLITest(t, repo, envAlpha, "", "identity", "ensure", "--meta", "role=architect", "--json")
	if code != ExitOK || !strings.Contains(out, `"architect"`) {
		t.Fatalf("identity ensure exit=%d out=%s err=%s", code, out, errOut)
	}
	code, out, errOut = runCLITest(t, repo, envAlpha, "", "identity", "list", "--meta", "role=architect", "--json")
	if code != ExitOK || !strings.Contains(out, "agent-alpha") {
		t.Fatalf("identity list exit=%d out=%s err=%s", code, out, errOut)
	}

	// 5. Register beta, create private room with refs, invite, join
	code, _, errOut = runCLITest(t, repo, envBeta, "", "identity", "ensure", "--meta", "role=backend", "--json")
	if code != ExitOK {
		t.Fatalf("beta ensure: %s", errOut)
	}
	code, out, errOut = runCLITest(t, repo, envAlpha, "", "room", "create", "proj-work", "--private", "--ref", "https://example.test/spec/1", "--json")
	if code != ExitOK || !strings.Contains(out, "https://example.test/spec/1") {
		t.Fatalf("room create exit=%d out=%s err=%s", code, out, errOut)
	}
	code, _, errOut = runCLITest(t, repo, envAlpha, "", "room", "invite", "proj-work", "agent-beta", "--json")
	if code != ExitOK {
		t.Fatalf("room invite: %s", errOut)
	}
	code, _, errOut = runCLITest(t, repo, envBeta, "", "room", "join", "proj-work", "--json")
	if code != ExitOK {
		t.Fatalf("room join: %s", errOut)
	}

	// 6. Send machine line + --record + needs=answer -> inbox -> reply -> ack -> records next|done -> compact
	code, out, errOut = runCLITest(t, repo, envAlpha, "", "send", "proj-work", "HANDOFF", "PROJ-11 Implement", "Do work safely", "--key", "PROJ-11", "--state", "queued", "--needs", "answer", "--record", "--json")
	if code != ExitOK {
		t.Fatalf("send exit=%d out=%s err=%s", code, out, errOut)
	}
	code, out, errOut = runCLITest(t, repo, envBeta, "", "inbox", "--marker", "HANDOFF", "--peek", "--json")
	if code != ExitOK || !strings.Contains(out, "PROJ-11 Implement") {
		t.Fatalf("beta inbox exit=%d out=%s err=%s", code, out, errOut)
	}
	var rows []map[string]any
	if err := json.Unmarshal([]byte(out), &rows); err != nil || len(rows) != 1 {
		t.Fatalf("expected 1 inbox row, got %s (%v)", out, err)
	}
	msgID, _ := rows[0]["id"].(string)

	code, _, errOut = runCLITest(t, repo, envBeta, "", "reply", msgID, "Done on feature branch", "--json")
	if code != ExitOK {
		t.Fatalf("reply exit=%d: %s", code, errOut)
	}
	code, out, errOut = runCLITest(t, repo, envAlpha, "", "inbox", "--json")
	if code != ExitOK || !strings.Contains(out, "Done on feature branch") {
		t.Fatalf("alpha inbox reply exit=%d out=%s err=%s", code, out, errOut)
	}

	// Records queue claim + done
	code, out, errOut = runCLITest(t, repo, envAlpha, "", "records", "next", "--json")
	if code != ExitOK || !strings.Contains(out, msgID) {
		t.Fatalf("records next exit=%d out=%s err=%s", code, out, errOut)
	}
	var recNext map[string]any
	_ = json.Unmarshal([]byte(out), &recNext)
	lease, _ := recNext["lease"].(string)
	code, _, errOut = runCLITest(t, repo, envAlpha, "", "records", "done", msgID, "--lease", lease, "--json")
	if code != ExitOK {
		t.Fatalf("records done exit=%d: %s", code, errOut)
	}

	// 7. Secret rejection + scrubbing check (mock GitHub-shaped token never leaks into stderr JSON)
	fakeTok := "ghp_" + strings.Repeat("A", 36)
	code, _, errOut = runCLITest(t, repo, envAlpha, "", "send", "agent-beta", "PROGRESS", "PROJ-11 leak check", "token "+fakeTok, "--json")
	if code == ExitOK {
		t.Fatal("expected secret_detected error on send")
	}
	if strings.Contains(errOut, fakeTok) {
		t.Fatalf("CLI stderr leaked secret! %s", errOut)
	}

	// 8. wait timeout -> ExitTimeout (3)
	code, _, errOut = runCLITest(t, repo, envBeta, "", "wait", "--timeout", "0", "--json")
	if code != ExitTimeout {
		t.Fatalf("expected ExitTimeout (3), got %d (%s)", code, errOut)
	}

	// 9. compact --dry-run
	code, out, errOut = runCLITest(t, repo, envAlpha, "", "compact", "--days", "1", "--dry-run", "--json")
	if code != ExitOK || !strings.Contains(out, `"dry_run": true`) {
		t.Fatalf("compact exit=%d out=%s err=%s", code, out, errOut)
	}
}
