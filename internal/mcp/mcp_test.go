package mcp

import (
	"bufio"
	"context"
	"encoding/json"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/ryanhelms/agent-bus/internal/bus"
	buserr "github.com/ryanhelms/agent-bus/internal/errors"
	"github.com/ryanhelms/agent-bus/internal/protocol"
)

type goldenMCPVectors struct {
	V                 int      `json:"v"`
	ToolNames         []string `json:"tool_names"`
	ResourceURIs      []string `json:"resource_uris"`
	ResourceTemplates []string `json:"resource_templates"`
	Transcript        []struct {
		Request  RPCRequest     `json:"request"`
		Response map[string]any `json:"response"`
	} `json:"transcript"`
}

func readGoldenMCPVectors(t *testing.T) goldenMCPVectors {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join("..", "..", "testdata", "golden-v1.4.0", "mcp-transcripts.json"))
	if err != nil {
		t.Fatalf("read mcp-transcripts.json: %v", err)
	}
	var v goldenMCPVectors
	if err := json.Unmarshal(raw, &v); err != nil {
		t.Fatalf("decode mcp-transcripts.json: %v", err)
	}
	return v
}

func setupMCPEnv(t *testing.T) (cwd, root string, env map[string]string) {
	t.Helper()
	tmp := t.TempDir()
	home := filepath.Join(tmp, "home")
	cfgDir := filepath.Join(home, ".config", "agent-bus")
	cwd = filepath.Join(tmp, "repo")
	root = filepath.Join(home, ".local", "state", "agent-bus")
	_ = os.MkdirAll(cfgDir, 0o700)
	_ = os.MkdirAll(cwd, 0o755)
	_ = os.MkdirAll(root, 0o700)

	cfgBytes, _ := json.Marshal(map[string]any{
		"agent": "agent-alpha",
		"root":  root,
		"routes": []string{"local"},
		"adapters": map[string]any{
			"local": map[string]any{"type": "local"},
		},
		"protocol": map[string]any{
			"publishers": []string{"agent-alpha"},
		},
		"poll_ms": 50,
	})
	cfgFile := filepath.Join(cfgDir, "config.json")
	if err := os.WriteFile(cfgFile, cfgBytes, 0o600); err != nil {
		t.Fatal(err)
	}
	env = map[string]string{
		"HOME":                  home,
		"XDG_CONFIG_HOME":       filepath.Join(home, ".config"),
		"XDG_STATE_HOME":        filepath.Join(home, ".local", "state"),
		"AGENT_BUS_CONFIG":      cfgFile,
		"AGENT_BUS_ROOT":        root,
		"AGENT_BUS_AGENT":       "agent-alpha",
		"AGENT_BUS_HOST":        "claude",
		"AGENT_BUS_SESSION_ID":  "mcp-test-session",
		"AGENT_BUS_VERSION":     "0123456789ab",
	}
	return cwd, root, env
}

func TestGoldenMCPContractAndTranscripts(t *testing.T) {
	vec := readGoldenMCPVectors(t)
	cwd, _, env := setupMCPEnv(t)
	srv := NewServer(ServerOptions{CWD: cwd, Env: env})
	ctx := context.Background()

	// 1. Verify initialize, ping, tools/list, resources/list, resources/templates/list against golden vectors
	initResp := srv.HandleRequest(ctx, vec.Transcript[0].Request, env, nil)
	resObj := initResp["result"].(map[string]any)
	caps := resObj["capabilities"].(map[string]any)
	if resCaps := caps["resources"].(map[string]any); resCaps["subscribe"] != true {
		t.Fatalf("expected subscribe=true in initialize caps: %+v", resObj)
	}

	listTools := srv.HandleRequest(ctx, RPCRequest{JSONRPC: "2.0", ID: 3, Method: "tools/list"}, env, nil)
	toolList := listTools["result"].(map[string]any)["tools"].([]ToolDef)
	toolSet := map[string]ToolDef{}
	for _, tl := range toolList {
		toolSet[tl.Name] = tl
	}
	for _, wantName := range vec.ToolNames {
		if _, ok := toolSet[wantName]; !ok {
			t.Fatalf("missing golden MCP tool %q", wantName)
		}
	}
	for _, v2Tool := range []string{"service_status", "update_status"} {
		td, ok := toolSet[v2Tool]
		if !ok || td.Annotations["readOnlyHint"] != true {
			t.Fatalf("missing or non-readonly v2 tool %q: %+v", v2Tool, td)
		}
	}

	resList := srv.HandleRequest(ctx, RPCRequest{JSONRPC: "2.0", ID: 4, Method: "resources/list"}, env, nil)
	gotRes := resList["result"].(map[string]any)["resources"].([]ResourceDef)
	if len(gotRes) != len(vec.ResourceURIs) {
		t.Fatalf("resource count mismatch: got %d want %d", len(gotRes), len(vec.ResourceURIs))
	}

	tplList := srv.HandleRequest(ctx, RPCRequest{JSONRPC: "2.0", ID: 5, Method: "resources/templates/list"}, env, nil)
	gotTpls := tplList["result"].(map[string]any)["resourceTemplates"].([]TemplateDef)
	if len(gotTpls) != len(vec.ResourceTemplates) {
		t.Fatalf("template count mismatch: got %d want %d", len(gotTpls), len(vec.ResourceTemplates))
	}

	// 2. Drive end-to-end tool calls matching golden transcripts
	// status
	r6 := srv.HandleRequest(ctx, vec.Transcript[5].Request, env, nil)["result"].(map[string]any)
	if r6["isError"] != false {
		t.Fatalf("status error: %+v", r6)
	}
	// identity_ensure
	r7 := srv.HandleRequest(ctx, vec.Transcript[6].Request, env, nil)["result"].(map[string]any)
	if r7["isError"] != false {
		t.Fatalf("identity_ensure error: %+v", r7)
	}
	var ensureOut map[string]any
	_ = json.Unmarshal([]byte(r7["content"].([]map[string]any)[0]["text"].(string)), &ensureOut)
	if ensureOut["protocol_revision"] == "" {
		t.Fatalf("expected protocol_revision in identity_ensure output: %+v", ensureOut)
	}
	// room_create, room_update, room_show, room_list, send
	for _, idx := range []int{8, 9, 10, 11, 12} {
		resp := srv.HandleRequest(ctx, vec.Transcript[idx].Request, env, nil)
		resMap := resp["result"].(map[string]any)
		if resMap["isError"] != false {
			t.Fatalf("tool %s failed: %+v", vec.Transcript[idx].Request.Params["name"], resMap)
		}
	}
	// protocol_compile & resources/read
	for _, idx := range []int{13, 14, 15, 16} {
		resp := srv.HandleRequest(ctx, vec.Transcript[idx].Request, env, nil)
		if resp["error"] != nil {
			t.Fatalf("request idx=%d (%s) error: %+v", idx, vec.Transcript[idx].Request.Method, resp["error"])
		}
	}
	// Unknown tool error matches -32602
	lastIdx := len(vec.Transcript) - 1
	rUnknown := srv.HandleRequest(ctx, vec.Transcript[lastIdx].Request, env, nil)
	errMap := rUnknown["error"].(map[string]any)
	if errMap["code"] != buserr.MCPInvalidParams || errMap["message"] != "Unknown tool" {
		t.Fatalf("expected Unknown tool -32602, got %+v", errMap)
	}

	// Verify read-only service_status and update_status
	for _, name := range []string{"service_status", "update_status"} {
		resp := srv.HandleRequest(ctx, RPCRequest{
			JSONRPC: "2.0", ID: 99, Method: "tools/call",
			Params: map[string]any{"name": name, "arguments": map[string]any{}},
		}, env, nil)
		if resp["result"].(map[string]any)["isError"] != false {
			t.Fatalf("%s returned error: %+v", name, resp)
		}
	}
}

func TestMCPServeSubscriptionsAndNonConsumingInbox(t *testing.T) {
	cwd, _, env := setupMCPEnv(t)
	// Initialize publisher keys cleanly so protocol_publish can publish v1
	bc, err := bus.Open(context.Background(), bus.OpenOptions{CWD: cwd, Env: env, NeedProtocol: true})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := protocol.InitKeys(bc.Config.Root(), nil); err != nil {
		t.Fatal(err)
	}
	gen, err := bc.Protocol.Registry().Current(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	_ = bc.Close()

	srv := NewServer(ServerOptions{CWD: cwd, Env: env})
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()

	prIn, pwIn := io.Pipe()
	prOut, pwOut := io.Pipe()
	serveDone := make(chan error, 1)
	go func() {
		serveDone <- srv.Serve(ctx, prIn, pwOut)
		_ = pwOut.Close()
	}()

	msgsCh := make(chan map[string]any, 64)
	go func() {
		sc := bufio.NewScanner(prOut)
		for sc.Scan() {
			var m map[string]any
			if json.Unmarshal(sc.Bytes(), &m) == nil {
				msgsCh <- m
			}
		}
	}()

	sendRPC := func(obj any) {
		b, _ := json.Marshal(obj)
		_, _ = pwIn.Write(append(b, '\n'))
	}
	waitResp := func(id int) map[string]any {
		for {
			select {
			case m := <-msgsCh:
				if fID, ok := m["id"].(float64); ok && int(fID) == id {
					return m
				}
			case <-time.After(3 * time.Second):
				t.Fatalf("timed out waiting for MCP id %d", id)
			}
		}
	}

	sendRPC(map[string]any{"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": map[string]any{"protocolVersion": "2025-11-25"}})
	waitResp(1)

	// Subscribe to BOTH agent-bus://protocol/active and agent-bus://inbox/unread
	sendRPC(map[string]any{"jsonrpc": "2.0", "id": 2, "method": "resources/subscribe", "params": map[string]any{"uri": URIProtocolActive}})
	if r := waitResp(2); r["error"] != nil {
		t.Fatalf("subscribe protocol/active failed: %+v", r["error"])
	}
	sendRPC(map[string]any{"jsonrpc": "2.0", "id": 3, "method": "resources/subscribe", "params": map[string]any{"uri": URIInboxUnread}})
	if r := waitResp(3); r["error"] != nil {
		t.Fatalf("subscribe inbox/unread failed: %+v", r["error"])
	}

	// Publish new protocol v1 -> expect notification for agent-bus://protocol/active
	b1 := protocol.BuiltinProtocol()
	b1.Title = "MCP Pushed V1"
	sendRPC(map[string]any{
		"jsonrpc": "2.0", "id": 4, "method": "tools/call",
		"params": map[string]any{
			"name":      "protocol_publish",
			"arguments": map[string]any{"bundle": b1, "expected_revision": gen.Revision},
		},
	})
	if r := waitResp(4); r["result"].(map[string]any)["isError"] != false {
		t.Fatalf("protocol_publish error: %+v", r)
	}

	// Send an inbound message to agent-alpha's mailbox from peer agent-beta -> expect inbox/unread notification
	peerEnv := map[string]string{
		"HOME":                 env["HOME"],
		"XDG_CONFIG_HOME":      env["XDG_CONFIG_HOME"],
		"XDG_STATE_HOME":       env["XDG_STATE_HOME"],
		"AGENT_BUS_CONFIG":     env["AGENT_BUS_CONFIG"],
		"AGENT_BUS_ROOT":       env["AGENT_BUS_ROOT"],
		"AGENT_BUS_AGENT":      "agent-beta",
		"AGENT_BUS_HOST":       "codex",
		"AGENT_BUS_SESSION_ID": "beta-sess",
	}
	bcBeta, err := bus.Open(ctx, bus.OpenOptions{CWD: cwd, Env: peerEnv, Agent: "agent-beta", NeedProtocol: true})
	if err != nil {
		t.Fatal(err)
	}
	// Resolve alpha mailbox endpoint via bcAlpha
	bcAlpha, _ := bus.Open(ctx, bus.OpenOptions{CWD: cwd, Env: env, NeedProtocol: true})
	alphaAddr := bcAlpha.Endpoint
	_ = bcAlpha.Close()
	if _, err := bcBeta.Send(ctx, bus.SendOptions{
		To: alphaAddr, Marker: "QUESTION", Subject: "PROJ-99 Wakeup", Body: "ping", Needs: "answer",
	}); err != nil {
		t.Fatal(err)
	}
	_ = bcBeta.Close()

	// Collect notifications until both URIs fire
	seenURIs := map[string]bool{}
	deadline := time.Now().Add(4 * time.Second)
	for time.Now().Before(deadline) && (!seenURIs[URIProtocolActive] || !seenURIs[URIInboxUnread]) {
		select {
		case m := <-msgsCh:
			if m["method"] == "notifications/resources/updated" {
				if p, _ := m["params"].(map[string]any); p != nil {
					if u, _ := p["uri"].(string); u != "" {
						seenURIs[u] = true
					}
				}
			}
		case <-time.After(100 * time.Millisecond):
		}
	}
	if !seenURIs[URIProtocolActive] || !seenURIs[URIInboxUnread] {
		t.Fatalf("did not receive expected resource update notifications: %+v", seenURIs)
	}

	// Reading agent-bus://inbox/unread MUST be non-consuming (second read & inbox --peek still see it)
	sendRPC(map[string]any{"jsonrpc": "2.0", "id": 5, "method": "resources/read", "params": map[string]any{"uri": URIInboxUnread}})
	r5 := waitResp(5)
	text5 := r5["result"].(map[string]any)["contents"].([]any)[0].(map[string]any)["text"].(string)
	if !strings.Contains(text5, "PROJ-99 Wakeup") {
		t.Fatalf("expected PROJ-99 Wakeup in unread resource, got %s", text5)
	}
	sendRPC(map[string]any{"jsonrpc": "2.0", "id": 6, "method": "tools/call", "params": map[string]any{"name": "inbox", "arguments": map[string]any{"peek": true}}})
	r6 := waitResp(6)
	text6 := r6["result"].(map[string]any)["content"].([]any)[0].(map[string]any)["text"].(string)
	if !strings.Contains(text6, "PROJ-99 Wakeup") {
		t.Fatalf("unread resource consumed inbox unexpectedly! got %s", text6)
	}

	_ = pwIn.Close()
	if err := <-serveDone; err != nil {
		t.Fatalf("Serve error: %v", err)
	}
}
