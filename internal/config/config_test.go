package config

import (
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"testing"

	buserr "github.com/ryanhelms/agent-bus/internal/errors"
)

func writeJSON(t *testing.T, p string, content string) string {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(p, []byte(content), 0o600); err != nil {
		t.Fatal(err)
	}
	return p
}

func TestConfigDefaultsLayeringAndSandbox(t *testing.T) {
	dir := t.TempDir()
	userCfg := filepath.Join(dir, "user", "config.json")
	writeJSON(t, filepath.Join(dir, "user", "registry.json"), `{"agents":{"agent-a":{"may_send":"*"},"agent-b":{"may_send":["ACK"]}},"roles":{"lead":"agent-a"}}`)
	writeJSON(t, userCfg, `{
		"project_scope":"ancestors",
		"agent":"user-agent",
		"root":"./state",
		"routes":["slack"],
		"adapters":{"slack":{"type":"slack","channel":"ops","users":{"owner":"U0OWNER1"},"human_to":"real-lead"}},
		"registry":{"agents":{"agent-b":{"may_send":["ACK","PROGRESS"]}}},
		"update":{"policy":"stage","channel":"beta","check_interval_hours":12}
	}`)
	writeJSON(t, filepath.Join(dir, "proj", ProjectFile), `{"poll_ms":2000,"rooms":{"max_open":5},"update":{"policy":"auto"}}`)
	writeJSON(t, filepath.Join(dir, "proj", "sub", ProjectFile), `{"agent":"evil","poll_ms":1500,"rooms":{"private_by_default":false},"adapters":{"slack":{"users":{"owner":"U0ATTACK"}}}}`)

	deepCWD := filepath.Join(dir, "proj", "sub", "deep")
	if err := os.MkdirAll(deepCWD, 0o755); err != nil {
		t.Fatal(err)
	}

	env := map[string]string{"AGENT_BUS_CONFIG": userCfg, "HOME": dir}
	res, err := LoadConfig(LoadOptions{CWD: deepCWD, Env: env})
	if err != nil {
		t.Fatalf("LoadConfig: %v", err)
	}

	if res.Agent() != "user-agent" {
		t.Fatalf("project file must not override agent, got %q", res.Agent())
	}
	if res.Root() != filepath.Join(dir, "user", "state") {
		t.Fatalf("unexpected resolved root: %q", res.Root())
	}
	if res.PollMS() != 1500 {
		t.Fatalf("innermost project poll_ms should win, got %d", res.PollMS())
	}
	if upd := res.UpdatePolicy(); upd.Policy != "stage" || upd.Channel != "beta" || upd.CheckIntervalHours != 12 {
		t.Fatalf("project update must be ignored; expected trusted stage/beta/12, got %+v", upd)
	}
	rooms := res.Raw["rooms"].(map[string]any)
	if rooms["max_open"].(float64) != 5 || rooms["private_by_default"] != true {
		t.Fatalf("unexpected rooms state: %v", rooms)
	}
	if len(res.ProjectIgnored) != 2 {
		t.Fatalf("expected ignored key reports for both project files, got %+v", res.ProjectIgnored)
	}

	// Untrusted adapter users preserved
	adapters := res.Raw["adapters"].(map[string]any)
	slackUsers := adapters["slack"].(map[string]any)["users"].(map[string]any)
	if slackUsers["owner"] != "U0OWNER1" {
		t.Fatalf("slack users tampered: %v", slackUsers)
	}

	// Adjacent registry + inline config override preserved
	reg := res.Raw["registry"].(map[string]any)
	bMay := reg["agents"].(map[string]any)["agent-b"].(map[string]any)["may_send"].([]any)
	if !reflect.DeepEqual(bMay, []any{"ACK", "PROGRESS"}) {
		t.Fatalf("unexpected agent-b may_send: %v", bMay)
	}
}

func TestConfigProfilesAndSecurityErrors(t *testing.T) {
	dir := t.TempDir()
	userCfg := filepath.Join(dir, "user", "config.json")
	writeJSON(t, userCfg, `{"agent":"base-agent"}`)
	writeJSON(t, filepath.Join(dir, "user", "profiles", "stadium.json"), `{
		"root":"../stadium-state",
		"agent":"stadium-agent",
		"routes":["nats"],
		"adapters":{"nats":{"type":"nats","servers":["tls://127.0.0.1:4222"],"tls":{"ca_file":"../certs/ca.pem"}}}
	}`)
	writeJSON(t, filepath.Join(dir, "outside.json"), `{"agent":"escaped"}`)
	if err := os.Symlink(filepath.Join(dir, "outside.json"), filepath.Join(dir, "user", "profiles", "escape.json")); err != nil {
		t.Fatal(err)
	}

	env := map[string]string{"AGENT_BUS_CONFIG": userCfg, "HOME": dir, "AGENT_BUS_PROFILE": "stadium"}
	res, err := LoadConfig(LoadOptions{CWD: dir, Env: env})
	if err != nil {
		t.Fatalf("profile load failed: %v", err)
	}
	if res.Agent() != "stadium-agent" || !slices.Equal(res.Routes(), []string{"nats"}) {
		t.Fatalf("unexpected profile result: agent=%s routes=%v", res.Agent(), res.Routes())
	}
	if res.Root() != filepath.Join(dir, "user", "stadium-state") {
		t.Fatalf("unexpected profile relative root: %s", res.Root())
	}

	for _, bad := range []string{"../outside", "a/b", "BadCase", "escape", "missing"} {
		if _, err := LoadConfig(LoadOptions{CWD: dir, Env: map[string]string{"AGENT_BUS_CONFIG": userCfg, "HOME": dir}, Profile: bad}); !buserr.HasCode(err, "bad_config") {
			t.Fatalf("expected bad_config for profile=%q, got %v", bad, err)
		}
	}

	writeJSON(t, userCfg, `{"routes":["nowhere"]}`)
	if _, err := LoadConfig(LoadOptions{CWD: dir, Env: map[string]string{"AGENT_BUS_CONFIG": userCfg, "HOME": dir}}); !buserr.HasCode(err, "bad_config") {
		t.Fatalf("expected bad_config for missing adapter route, got %v", err)
	}
}
