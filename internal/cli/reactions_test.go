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

func TestCLIReactionsAndOperatorAttribution(t *testing.T) {
	dir := t.TempDir()
	cfgPath := filepath.Join(dir, "config.json")
	cfgBytes, _ := json.Marshal(map[string]any{
		"agent":  "cli-alpha",
		"root":   filepath.Join(dir, "state"),
		"routes": []string{"local"},
	})
	if err := os.WriteFile(cfgPath, cfgBytes, 0o600); err != nil {
		t.Fatal(err)
	}

	run := func(argv ...string) (int, string, string) {
		var outBuf, errBuf bytes.Buffer
		code := Run(context.Background(), append([]string{"--config", cfgPath}, argv...), Runtime{
			CWD:    dir,
			Env:    map[string]string{"HOME": dir},
			Stdout: &outBuf,
			Stderr: &errBuf,
		})
		return code, outBuf.String(), errBuf.String()
	}

	// --help includes react | unreact | reactions
	code, helpOut, _ := run("--help")
	if code != ExitOK || !strings.Contains(helpOut, "react | unreact | reactions") {
		t.Fatalf("expected help text to list react | unreact | reactions, code=%d out=%s", code, helpOut)
	}

	// Send a message, react as operator, inspect via reactions --no-register --json, then unreact.
	code, sendOut, errOut := run("send", "cli-beta", "PROGRESS", "CLI reaction test", "Body text", "--json")
	if code != ExitOK {
		t.Fatalf("send failed: code=%d err=%s", code, errOut)
	}
	var sendRes map[string]any
	_ = json.Unmarshal([]byte(sendOut), &sendRes)
	envMap, _ := sendRes["envelope"].(map[string]any)
	msgID, _ := envMap["id"].(string)
	if msgID == "" {
		t.Fatalf("missing message id: %s", sendOut)
	}

	code, reactOut, errOut := run("react", msgID, "eyes", "--as-operator", "--operator-handle", "alice", "--operator-name", "Alice Ops", "--json")
	if code != ExitOK {
		t.Fatalf("react failed: code=%d out=%s err=%s", code, reactOut, errOut)
	}
	if !strings.Contains(reactOut, `"emoji": "eyes"`) || !strings.Contains(reactOut, `"actor_kind": "operator"`) || !strings.Contains(reactOut, `"handle": "alice"`) {
		t.Fatalf("expected operator-attributed eyes reaction, got %s", reactOut)
	}

	code, listOut, errOut := run("reactions", msgID, "--no-register", "--json")
	if code != ExitOK || !strings.Contains(listOut, `"total": 1`) {
		t.Fatalf("reactions list failed: code=%d out=%s err=%s", code, listOut, errOut)
	}

	code, unreactOut, errOut := run("unreact", msgID, "👀", "--as-operator", "--operator-handle", "alice", "--operator-name", "Alice Ops", "--json")
	if code != ExitOK || !strings.Contains(unreactOut, `"removed": true`) {
		t.Fatalf("unreact failed: code=%d out=%s err=%s", code, unreactOut, errOut)
	}
}

func TestCLINatsGrantsAllRoles(t *testing.T) {
	dir := t.TempDir()
	cfgPath := filepath.Join(dir, "config.json")
	cfgBytes, _ := json.Marshal(map[string]any{
		"root":   filepath.Join(dir, "state"),
		"routes": []string{"local"},
		"adapters": map[string]any{
			"local": map[string]any{"type": "local"},
		},
	})
	if err := os.WriteFile(cfgPath, cfgBytes, 0o600); err != nil {
		t.Fatal(err)
	}

	run := func(argv ...string) (int, string, string) {
		var outBuf, errBuf bytes.Buffer
		code := Run(context.Background(), append([]string{"--config", cfgPath}, argv...), Runtime{
			CWD:    dir,
			Env:    map[string]string{"HOME": dir},
			Stdout: &outBuf,
			Stderr: &errBuf,
		})
		return code, outBuf.String(), errBuf.String()
	}

	code, helpOut, _ := run("--help")
	if code != ExitOK || !strings.Contains(helpOut, "nats <serve|provision|provision-mailbox|grants>") {
		t.Fatalf("expected --help to include nats grants subcommand, got code=%d out=%s", code, helpOut)
	}

	// Reactions role (RW + RO via --write=false)
	code, out, errOut := run("nats", "grants", "--role", "reactions", "--namespace", "team", "--json")
	if code != ExitOK || !strings.Contains(out, "$KV.ABREACT_team.>") {
		t.Fatalf("nats grants reactions failed: code=%d out=%s err=%s", code, out, errOut)
	}
	code, out, errOut = run("nats", "grants", "reactions", "--namespace", "team", "--write=false", "--json")
	if code != ExitOK || strings.Contains(out, `"$KV.ABREACT_team.>"`) && !strings.Contains(out, `"subscribe"`) {
		t.Fatalf("nats grants reactions RO failed: code=%d out=%s err=%s", code, out, errOut)
	}
	var roReact map[string]any
	_ = json.Unmarshal([]byte(out), &roReact)
	pubMap, _ := roReact["publish"].(map[string]any)
	pubJSON, _ := json.Marshal(pubMap)
	if strings.Contains(string(pubJSON), "$KV.ABREACT_team.>") {
		t.Fatalf("nats grants reactions --write=false must not allow KV publish writes: %s", out)
	}

	// Supervisor role (RW + RO)
	code, out, errOut = run("nats", "grants", "--role", "supervisor", "--namespace", "team", "--json")
	if code != ExitOK || !strings.Contains(out, "$KV.ABEXT_REGISTRY_team.>") || !strings.Contains(out, "$O.ABEXT_BLOBS_team.M.>") || !strings.Contains(out, "team.ext.ctrl.*.*") {
		t.Fatalf("nats grants supervisor failed: code=%d out=%s err=%s", code, out, errOut)
	}

	// Auto-session agent resolution when static config.agent is absent
	code, out, errOut = run("nats", "grants", "--role", "agent", "--namespace", "team", "--json")
	if code != ExitOK || !strings.Contains(out, `"team.rpc.`) {
		t.Fatalf("nats grants agent auto-session failed: code=%d out=%s err=%s", code, out, errOut)
	}

	// Missing role returns ExitUsage
	code, _, _ = run("nats", "grants", "--json")
	if code != ExitUsage {
		t.Fatalf("expected ExitUsage for nats grants without role, got %d", code)
	}
}
