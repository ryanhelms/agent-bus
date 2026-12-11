package identity

import (
	"context"
	"os"
	"path/filepath"
	"testing"
)

func TestVerifyProtocolReceiptBlocksCrossSessionForgery(t *testing.T) {
	ctx := context.Background()
	base := t.TempDir()
	dir := NewFileDirectory(filepath.Join(base, "directory"))
	work := filepath.Join(base, "workspace")
	if err := os.MkdirAll(work, 0o755); err != nil {
		t.Fatalf("mkdir work: %v", err)
	}

	sessA, err := EnsureIdentity(ctx, EnsureOptions{
		Root:            filepath.Join(base, "root-a"),
		CWD:             work,
		Principal:       "alice",
		Host:            "claude",
		Session:         "alice-sess-1",
		CollisionPolicy: "separate",
		Directory:       dir,
	})
	if err != nil {
		t.Fatalf("EnsureIdentity(A): %v", err)
	}

	sessA2, err := EnsureIdentity(ctx, EnsureOptions{
		Root:            filepath.Join(base, "root-a2"),
		CWD:             work,
		Principal:       "alice",
		Host:            "codex",
		Session:         "alice-sess-2",
		CollisionPolicy: "separate",
		Directory:       dir,
	})
	if err != nil {
		t.Fatalf("EnsureIdentity(A2): %v", err)
	}

	sessB, err := EnsureIdentity(ctx, EnsureOptions{
		Root:            filepath.Join(base, "root-b"),
		CWD:             work,
		Principal:       "bob",
		Host:            "claude",
		Session:         "bob-sess-1",
		CollisionPolicy: "separate",
		Directory:       dir,
	})
	if err != nil {
		t.Fatalf("EnsureIdentity(B): %v", err)
	}

	// 1. Legitimate receipt signed by A verifies cleanly on both A and B (including cold cache lookup on B).
	legitA := map[string]any{
		"session":  sessA.Address,
		"agent":    sessA.Principal,
		"revision": "rev-1",
		"sequence": 1,
		"status":   "delivered",
		"detail":   nil,
		"at":       "2026-12-11T00:00:00.000Z",
	}
	proofA, err := sessA.SignProtocolReceipt(legitA)
	if err != nil {
		t.Fatalf("SignProtocolReceipt(A): %v", err)
	}
	if !sessA.VerifyProtocolReceipt(legitA, proofA) {
		t.Fatal("expected session A to verify its own receipt")
	}
	if !sessB.VerifyProtocolReceipt(legitA, proofA) {
		t.Fatal("expected session B to verify session A's legitimate receipt via directory lookup")
	}

	// 2. Cross-session forgery: attacker B signs a receipt claiming victim A's session & agent.
	forgedByBForA := map[string]any{
		"session":  sessA.Address,
		"agent":    sessA.Principal,
		"revision": "rev-1",
		"sequence": 1,
		"status":   "delivered",
		"detail":   nil,
		"at":       "2026-12-11T00:00:01.000Z",
	}
	proofBForA, err := sessB.SignProtocolReceipt(forgedByBForA)
	if err != nil {
		t.Fatalf("SignProtocolReceipt(B->A): %v", err)
	}
	if sessA.VerifyProtocolReceipt(forgedByBForA, proofBForA) {
		t.Fatal("VerifyProtocolReceipt accepted receipt for victim A signed by attacker B!")
	}
	if sessB.VerifyProtocolReceipt(forgedByBForA, proofBForA) {
		t.Fatal("VerifyProtocolReceipt accepted self-forged receipt for victim A signed by B!")
	}

	// 3. Same-principal cross-session forgery: alice's second session A2 signs a receipt claiming A's address.
	forgedByA2ForA := map[string]any{
		"session":  sessA.Address,
		"agent":    sessA.Principal,
		"revision": "rev-1",
		"sequence": 1,
		"status":   "delivered",
		"detail":   nil,
		"at":       "2026-12-11T00:00:02.000Z",
	}
	proofA2ForA, err := sessA2.SignProtocolReceipt(forgedByA2ForA)
	if err != nil {
		t.Fatalf("SignProtocolReceipt(A2->A): %v", err)
	}
	if sessA.VerifyProtocolReceipt(forgedByA2ForA, proofA2ForA) {
		t.Fatal("VerifyProtocolReceipt accepted receipt for address A signed by sibling session A2!")
	}

	// 4. Spoofed agent/principal: B signs a receipt with B's address but claiming agent="alice".
	spoofedAgent := map[string]any{
		"session":  sessB.Address,
		"agent":    "alice",
		"revision": "rev-1",
		"sequence": 1,
		"status":   "delivered",
		"detail":   nil,
		"at":       "2026-12-11T00:00:03.000Z",
	}
	proofSpoofedAgent, err := sessB.SignProtocolReceipt(spoofedAgent)
	if err != nil {
		t.Fatalf("SignProtocolReceipt(spoofedAgent): %v", err)
	}
	if sessA.VerifyProtocolReceipt(spoofedAgent, proofSpoofedAgent) {
		t.Fatal("VerifyProtocolReceipt accepted receipt with mismatched agent principal!")
	}

	// 5. Missing session/agent fields or tampered payload must be rejected.
	missingSession := map[string]any{
		"agent":    sessA.Principal,
		"revision": "rev-1",
		"sequence": 1,
		"status":   "delivered",
	}
	proofMissing, _ := sessA.SignProtocolReceipt(missingSession)
	if sessA.VerifyProtocolReceipt(missingSession, proofMissing) {
		t.Fatal("VerifyProtocolReceipt accepted receipt missing session field")
	}

	tampered := map[string]any{
		"session":  sessA.Address,
		"agent":    sessA.Principal,
		"revision": "rev-999",
		"sequence": 1,
		"status":   "delivered",
		"detail":   nil,
		"at":       "2026-12-11T00:00:00.000Z",
	}
	if sessA.VerifyProtocolReceipt(tampered, proofA) {
		t.Fatal("VerifyProtocolReceipt accepted tampered receipt payload")
	}
}
