package bus

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/ryanhelms/agent-bus/internal/identity"
	"github.com/ryanhelms/agent-bus/internal/plainenglish"
	"github.com/ryanhelms/agent-bus/internal/spi"
)

func TestAgentMessagingProvider110Operations(t *testing.T) {
	home := t.TempDir()
	spiHome := t.TempDir()
	rootDir := filepath.Join(home, "bus-root")
	cfgPath := filepath.Join(home, "config.json")
	if err := os.MkdirAll(rootDir, 0o700); err != nil {
		t.Fatal(err)
	}
	cfgDoc := map[string]any{
		"agent":  "alpha",
		"root":   rootDir,
		"routes": []string{"local"},
		"adapters": map[string]any{
			"local": map[string]any{"type": "local"},
		},
	}
	rawCfg, _ := json.Marshal(cfgDoc)
	if err := os.WriteFile(cfgPath, rawCfg, 0o600); err != nil {
		t.Fatal(err)
	}

	whSecret := "unit-test-webhook-key-value"
	env := map[string]string{
		"HOME":                     home,
		"HARNESS_SPI_HOME":         spiHome,
		"AGENT_BUS_CONFIG":         cfgPath,
		"AGENT_BUS_ROOT":           rootDir,
		"AGENT_BUS_AGENT":          "alpha",
		"AGENT_BUS_WEBHOOK_SECRET": whSecret,
	}

	h := NewMultiContractSPIHandler(SPIProviderOptions{
		CWD:       home,
		Env:       env,
		Transport: "exec",
	})
	ctx := context.Background()

	// 1. spi.ping
	pingResp := h.HandleEnvelope(ctx, spi.WireRequestEnvelope{
		SPI: spi.SPIVersion, ID: "1", Contract: spi.ContractAgentMessaging, Op: "spi.ping",
	})
	if !pingResp.OK {
		t.Fatalf("spi.ping failed: %+v", pingResp.Error)
	}

	// 2. status
	stResp := h.HandleEnvelope(ctx, spi.WireRequestEnvelope{
		SPI: spi.SPIVersion, ID: "2", Contract: spi.ContractAgentMessaging, Op: "status",
	})
	if !stResp.OK {
		t.Fatalf("status failed: %+v", stResp.Error)
	}
	var st spi.MessagingStatusResult
	_ = json.Unmarshal(stResp.Result, &st)
	if !st.Connected || st.Identity == nil || *st.Identity != "alpha" {
		t.Fatalf("unexpected status result: %+v", st)
	}

	// 3. send (TCK probe + missing body error + real local send)
	probeParams, _ := json.Marshal(spi.MessagingSendParams{To: "__tck_probe__", Body: "TCK verification ping"})
	probeResp := h.HandleEnvelope(ctx, spi.WireRequestEnvelope{
		SPI: spi.SPIVersion, ID: "3", Contract: spi.ContractAgentMessaging, Op: "send", Params: probeParams,
	})
	if !probeResp.OK {
		t.Fatalf("send __tck_probe__ failed: %+v", probeResp.Error)
	}
	badParams, _ := json.Marshal(map[string]string{"to": "beta"})
	badResp := h.HandleEnvelope(ctx, spi.WireRequestEnvelope{
		SPI: spi.SPIVersion, ID: "4", Contract: spi.ContractAgentMessaging, Op: "send", Params: badParams,
	})
	if badResp.OK || badResp.Error == nil || badResp.Error.Code != spi.ErrInvalidParams {
		t.Fatalf("expected INVALID_PARAMS on missing body, got %+v", badResp)
	}
	sendParams, _ := json.Marshal(spi.MessagingSendParams{To: "beta", Body: "Build finished cleanly."})
	sendResp := h.HandleEnvelope(ctx, spi.WireRequestEnvelope{
		SPI: spi.SPIVersion, ID: "5", Contract: spi.ContractAgentMessaging, Op: "send", Params: sendParams,
	})
	if !sendResp.OK {
		t.Fatalf("real local send failed: %+v", sendResp.Error)
	}

	// 4. rooms, peers, ack
	roomsResp := h.HandleEnvelope(ctx, spi.WireRequestEnvelope{
		SPI: spi.SPIVersion, ID: "6", Contract: spi.ContractAgentMessaging, Op: "rooms",
	})
	if !roomsResp.OK {
		t.Fatalf("rooms failed: %+v", roomsResp.Error)
	}
	peersResp := h.HandleEnvelope(ctx, spi.WireRequestEnvelope{
		SPI: spi.SPIVersion, ID: "7", Contract: spi.ContractAgentMessaging, Op: "peers",
	})
	if !peersResp.OK {
		t.Fatalf("peers failed: %+v", peersResp.Error)
	}
	ackParams, _ := json.Marshal(spi.MessagingAckParams{MessageID: "tck-msg-1", Status: "handled"})
	ackResp := h.HandleEnvelope(ctx, spi.WireRequestEnvelope{
		SPI: spi.SPIVersion, ID: "8", Contract: spi.ContractAgentMessaging, Op: "ack", Params: ackParams,
	})
	if !ackResp.OK {
		t.Fatalf("ack failed: %+v", ackResp.Error)
	}

	// 5. webhook-verify (valid HMAC + bad signature)
	ts := fmt.Sprintf("%d", time.Now().Unix())
	payload := `{"event":"ping"}`
	mac := hmac.New(sha256.New, []byte(whSecret))
	mac.Write([]byte(ts + "." + payload))
	validSig := "sha256=" + hex.EncodeToString(mac.Sum(nil))
	maxSkew := 300
	whParams, _ := json.Marshal(spi.MessagingWebhookVerifyParams{
		Payload: payload, Signature: validSig, Timestamp: &ts, MaxSkewSeconds: &maxSkew,
	})
	whResp := h.HandleEnvelope(ctx, spi.WireRequestEnvelope{
		SPI: spi.SPIVersion, ID: "9", Contract: spi.ContractAgentMessaging, Op: "webhook-verify", Params: whParams,
	})
	if !whResp.OK {
		t.Fatalf("webhook-verify failed: %+v", whResp.Error)
	}
	var whRes spi.MessagingWebhookVerifyResult
	_ = json.Unmarshal(whResp.Result, &whRes)
	if !whRes.Valid {
		t.Fatalf("expected valid=true for valid HMAC, got %+v", whRes)
	}

	badSig := "sha256=" + strings.Repeat("0", 64)
	whBadParams, _ := json.Marshal(spi.MessagingWebhookVerifyParams{
		Payload: payload, Signature: badSig, Timestamp: &ts, MaxSkewSeconds: &maxSkew,
	})
	whBadResp := h.HandleEnvelope(ctx, spi.WireRequestEnvelope{
		SPI: spi.SPIVersion, ID: "10", Contract: spi.ContractAgentMessaging, Op: "webhook-verify", Params: whBadParams,
	})
	if !whBadResp.OK {
		t.Fatalf("webhook-verify bad signature should return ok=true with valid=false, got %+v", whBadResp)
	}
	var whBadRes spi.MessagingWebhookVerifyResult
	_ = json.Unmarshal(whBadResp.Result, &whBadRes)
	if whBadRes.Valid {
		t.Fatal("expected valid=false on mismatched signature")
	}

	// 6. context-provider@1 + policy-guard@1
	ctxResp := h.HandleEnvelope(ctx, spi.WireRequestEnvelope{
		SPI: spi.SPIVersion, ID: "11", Contract: spi.ContractContextProvider, Op: "collect",
	})
	if !ctxResp.OK {
		t.Fatalf("context-provider collect failed: %+v", ctxResp.Error)
	}
	safeCmd, _ := json.Marshal(spi.PolicyEvaluateCommandParams{Command: "git status"})
	safeResp := h.HandleEnvelope(ctx, spi.WireRequestEnvelope{
		SPI: spi.SPIVersion, ID: "12", Contract: spi.ContractPolicyGuard, Op: "evaluate-command", Params: safeCmd,
	})
	var safeVerdict spi.PolicyVerdict
	_ = json.Unmarshal(safeResp.Result, &safeVerdict)
	if !safeResp.OK || safeVerdict.Decision != spi.PolicyAllow {
		t.Fatalf("expected allow for safe command, got %+v %+v", safeResp, safeVerdict)
	}

	secretCmd, _ := json.Marshal(spi.PolicyEvaluateCommandParams{Command: "echo " + strings.Join([]string{"gh", "p_", strings.Repeat("a", 32)}, "")})
	denyResp := h.HandleEnvelope(ctx, spi.WireRequestEnvelope{
		SPI: spi.SPIVersion, ID: "13", Contract: spi.ContractPolicyGuard, Op: "evaluate-command", Params: secretCmd,
	})
	var denyVerdict spi.PolicyVerdict
	_ = json.Unmarshal(denyResp.Result, &denyVerdict)
	if !denyResp.OK || denyVerdict.Decision != spi.PolicyDeny {
		t.Fatalf("expected deny for command containing secret, got %+v %+v", denyResp, denyVerdict)
	}
}

func TestHarnessDiscoveryConsumerZeroProviderAndMockSwap(t *testing.T) {
	home := t.TempDir()
	spiHome := t.TempDir()
	if err := os.MkdirAll(filepath.Join(home, ".claude"), 0o700); err != nil {
		t.Fatal(err)
	}
	env := map[string]string{
		"HOME":             home,
		"HARNESS_SPI_HOME": spiHome,
	}

	// 1. Zero providers installed -> fail-open built-in fallback detects .claude
	gotBuiltin := DetectInstalledHarnesses(env)
	if len(gotBuiltin) != 1 || gotBuiltin[0].Name != "claude" {
		t.Fatalf("expected built-in fallback to detect claude, got %+v", gotBuiltin)
	}
	adaptersBuiltin := identity.ResolveHarnessAdaptersWithSPI(context.Background(), env)
	if adaptersBuiltin["claude"] == nil {
		t.Fatal("expected built-in claude adapter in fallback")
	}

	// 2. Register swapped mock harness-discovery@1 provider reporting a custom harness ("mock-ide")
	mockCfgDir := filepath.Join(home, ".mock-ide")
	if err := os.MkdirAll(mockCfgDir, 0o700); err != nil {
		t.Fatal(err)
	}
	mockStatic, _ := json.Marshal(map[string]any{
		"detect": map[string]any{
			"detectedIds": []string{"mock-ide"},
			"harnesses": map[string]any{
				"mock-ide": map[string]any{
					"id":            "mock-ide",
					"configDir":     mockCfgDir,
					"adapter":       "mock-ide",
					"binaryVersion": "9.1.0",
					"detected":      true,
				},
			},
		},
	})
	if _, err := spi.RegisterProvider(spi.ProviderDescriptor{
		SPIVersion:      spi.SPIVersion,
		Contract:        spi.ContractHarnessDiscovery,
		ContractVersion: "1.0.0",
		ID:              "mock-discovery",
		Name:            "Mock Discovery",
		Version:         "1.0.0",
		Priority:        100,
		Features:        []string{"detect", "resolve-homes"},
		Transport:       "static",
		Static:          mockStatic,
	}, env); err != nil {
		t.Fatal(err)
	}

	gotMock := DetectInstalledHarnesses(env)
	if len(gotMock) != 1 || gotMock[0].Name != "mock-ide" || gotMock[0].InstalledVersion != "9.1.0" {
		t.Fatalf("expected swapped mock harness-discovery@1 to report mock-ide v9.1.0, got %+v", gotMock)
	}
	adaptersMock := identity.ResolveHarnessAdaptersWithSPI(context.Background(), env)
	if adaptersMock["mock-ide"] == nil {
		t.Fatal("expected ResolveHarnessAdaptersWithSPI to surface mock-ide")
	}
}

func TestVoiceProfileConsumerZeroProviderAndMockSwap(t *testing.T) {
	spiHome := t.TempDir()
	env := map[string]string{
		"HOME":             t.TempDir(),
		"HARNESS_SPI_HOME": spiHome,
	}
	ctx := context.Background()

	// 1. Zero providers installed -> fail-open ISO 24495-1:2023 fallback
	guidanceBuiltin := plainenglish.ResolveGuidance(ctx, env)
	if !strings.Contains(guidanceBuiltin, "ISO 24495-1:2023") {
		t.Fatalf("expected built-in ISO 24495-1:2023 guidance fallback, got %q", guidanceBuiltin)
	}
	polBuiltin := plainenglish.ResolvePolicy(ctx, env, plainenglish.DefaultPolicy())
	if polBuiltin.Standard != plainenglish.Standard || polBuiltin.MaxSentenceWords != plainenglish.DefaultMaxSentenceWords {
		t.Fatalf("unexpected fallback policy: %+v", polBuiltin)
	}

	// 2. Swapped mock voice-profile@0.1 provider (e.g. Executive BLUF)
	mockStatic, _ := json.Marshal(map[string]any{
		"get-profile": map[string]any{
			"profileId":           "executive-bluf",
			"name":                "Executive BLUF",
			"standard":            "Executive BLUF v1",
			"tone":                "crisp, executive",
			"pace":                "brisk",
			"readingGradeTarget":  9,
			"maxSentenceWords":    12,
			"activeVoiceRequired": true,
			"jargonPolicy":        "domain-precise",
			"formattingRules":     []string{"Bottom line first"},
			"principles":          []string{"Direct"},
		},
		"render-directives": map[string]any{
			"profileId":    "executive-bluf",
			"standard":     "Executive BLUF v1",
			"systemPrompt": "Lead with the Bottom Line Up Front in <=12-word sentences.",
			"doRules":      []string{"Lead with the decision."},
			"dontRules":    []string{"Do not bury the conclusion."},
			"checklist":    []string{"Is the decision in sentence 1?"},
		},
	})
	if _, err := spi.RegisterProvider(spi.ProviderDescriptor{
		SPIVersion:      spi.SPIVersion,
		Contract:        spi.ContractVoiceProfile,
		ContractVersion: "0.1.0",
		ID:              "executive-bluf",
		Name:            "Executive BLUF",
		Version:         "0.1.0",
		Priority:        120,
		Features:        []string{"get-profile", "render-directives"},
		Transport:       "static",
		Static:          mockStatic,
	}, env); err != nil {
		t.Fatal(err)
	}

	guidanceMock := plainenglish.ResolveGuidance(ctx, env)
	if !strings.Contains(guidanceMock, "Bottom Line Up Front") {
		t.Fatalf("expected swapped voice-profile@0.1 guidance, got %q", guidanceMock)
	}
	polMock := plainenglish.ResolvePolicy(ctx, env, plainenglish.DefaultPolicy())
	if polMock.Standard != "Executive BLUF v1" || polMock.MaxSentenceWords != 12 {
		t.Fatalf("expected swapped Executive BLUF v1 policy (max 12 words), got %+v", polMock)
	}
	// A 16-word sentence passes 25-word default, but fails swapped 12-word BLUF profile!
	resMock := plainenglish.CheckWithSPI(ctx, env, "Deploy update", "One two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen.", plainenglish.DefaultPolicy())
	if resMock.OK || resMock.Standard != "Executive BLUF v1" {
		t.Fatalf("expected CheckWithSPI to enforce swapped 12-word Executive BLUF v1 limit, got %+v", resMock)
	}
}
