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
