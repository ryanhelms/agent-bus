package cli

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestCLISendMachineLineValidationAndRecordsNextIssue(t *testing.T) {
	tmp := t.TempDir()
	root := filepath.Join(tmp, "state")
	repo := filepath.Join(tmp, "repo")
	home := filepath.Join(tmp, "home")
	_ = os.MkdirAll(repo, 0o755)
	_ = os.MkdirAll(home, 0o755)

	userCfg := filepath.Join(home, ".config", "agent-bus", "config.json")
	_ = os.MkdirAll(filepath.Dir(userCfg), 0o700)
	_ = os.WriteFile(userCfg, []byte(fmt.Sprintf(`{"root":%q,"routes":["local"],"adapters":{"local":{"dir":%q}}}`, root, filepath.Join(root, "local"))), 0o600)

	env := map[string]string{
		"HOME":            home,
		"XDG_CONFIG_HOME": filepath.Join(home, ".config"),
		"AGENT_BUS_AGENT": "agent-alpha",
	}

	// 1. Invalid --state must be rejected with ExitUsage and invalid_machine_line.
	code, _, errOut := runCLITest(t, repo, env, "", "send", "--to", "agent-beta", "--marker", "PROGRESS",
		"--key", "PROJ-30", "--state", "review", "--subject", "Bad state", "--body", "Testing bad state.", "--json")
	if code != ExitUsage || !strings.Contains(errOut, "invalid_machine_line") {
		t.Fatalf("expected ExitUsage + invalid_machine_line for --state review, got code=%d err=%s", code, errOut)
	}

	// 2. --key without --state must fail.
	code, _, errOut = runCLITest(t, repo, env, "", "send", "--to", "agent-beta", "--marker", "PROGRESS",
		"--key", "PROJ-30", "--subject", "Missing state", "--body", "Missing state value.", "--json")
	if code != ExitUsage || !strings.Contains(errOut, "invalid_machine_line") {
		t.Fatalf("expected ExitUsage + invalid_machine_line for missing --state, got code=%d err=%s", code, errOut)
	}

	// 3. Invalid --head (non-hex) must fail.
	code, _, errOut = runCLITest(t, repo, env, "", "send", "--to", "agent-beta", "--marker", "PROGRESS",
		"--key", "PROJ-30", "--state", "ready", "--head", "not-a-sha", "--subject", "Bad head", "--body", "Bad commit SHA.", "--json")
	if code != ExitUsage || !strings.Contains(errOut, "invalid_machine_line") {
		t.Fatalf("expected ExitUsage + invalid_machine_line for bad --head, got code=%d err=%s", code, errOut)
	}

	// 4. UUID in --jira must fail (must be numeric Jira comment ID).
	code, _, errOut = runCLITest(t, repo, env, "", "send", "--to", "agent-beta", "--marker", "PROGRESS",
		"--key", "PROJ-30", "--state", "ready", "--jira", "11111111-2222-4333-8444-555555555555",
		"--subject", "Bad jira", "--body", "UUID is not a comment ID.", "--json")
	if code != ExitUsage || !strings.Contains(errOut, "invalid_machine_line") {
		t.Fatalf("expected ExitUsage + invalid_machine_line for UUID in --jira, got code=%d err=%s", code, errOut)
	}

	// 5. Valid --key, --state, --jira, --record emits canonical `jira=98765` (never `ref_id=`)
	//    and `records next --json` extracts `"issue": "PROJ-30"`.
	code, out, errOut := runCLITest(t, repo, env, "", "send", "--to", "agent-beta", "--marker", "HANDOFF",
		"--record", "--key", "PROJ-30", "--state", "ready", "--jira", "98765", "--head", "abcdef1234567890",
		"--subject", "PROJ-30 ready", "--body", "Tests passed. Ready for review.", "--json")
	if code != ExitOK {
		t.Fatalf("expected valid machine-line send to succeed, code=%d out=%s err=%s", code, out, errOut)
	}
	var sendRes map[string]any
	if err := json.Unmarshal([]byte(out), &sendRes); err != nil {
		t.Fatalf("parse send JSON: %v (%s)", err, out)
	}
	envMap, _ := sendRes["envelope"].(map[string]any)
	body, _ := envMap["body"].(string)
	if !strings.Contains(body, "key=PROJ-30") || !strings.Contains(body, "head=abcdef123456") || !strings.Contains(body, "state=ready") || !strings.Contains(body, "jira=98765") {
		t.Fatalf("expected canonical machine line with jira=98765, got body=%q", body)
	}
	if strings.Contains(body, "ref_id=") {
		t.Fatalf("machine line must not emit ref_id= for --jira, got body=%q", body)
	}

	code, out, errOut = runCLITest(t, repo, env, "", "records", "next", "--json")
	if code != ExitOK {
		t.Fatalf("records next failed: code=%d out=%s err=%s", code, out, errOut)
	}
	var rec map[string]any
	if err := json.Unmarshal([]byte(out), &rec); err != nil {
		t.Fatalf("parse records next JSON: %v (%s)", err, out)
	}
	if rec["issue"] != "PROJ-30" {
		t.Fatalf("expected records next issue=PROJ-30, got %+v", rec)
	}
}
