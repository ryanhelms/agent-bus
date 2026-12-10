package state

import (
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestCompactRootPrunesExpiredMessagesAndUpdatesIndex(t *testing.T) {
	root := t.TempDir()
	inboxDir := filepath.Join(root, "agents", "agent-alpha", "inbox")
	now := time.Date(2026, 6, 1, 12, 0, 0, 0, time.UTC)

	oldTS := now.Add(-10 * 24 * time.Hour).Format(time.RFC3339Nano)
	freshTS := now.Add(-1 * time.Hour).Format(time.RFC3339Nano)

	if ok, err := AppendMail(inboxDir, map[string]any{
		"envelope": map[string]any{"id": "msg-old", "ts": oldTS},
	}, "msg-old"); !ok || err != nil {
		t.Fatalf("append old: ok=%v err=%v", ok, err)
	}
	if ok, err := AppendMail(inboxDir, map[string]any{
		"envelope": map[string]any{"id": "msg-fresh", "ts": freshTS},
	}, "msg-fresh"); !ok || err != nil {
		t.Fatalf("append fresh: ok=%v err=%v", ok, err)
	}

	// Old state file in handled dir
	handledFile := filepath.Join(root, "state", "handled", "agent-alpha", "msg-old")
	_ = os.MkdirAll(filepath.Dir(handledFile), 0o700)
	_ = os.WriteFile(handledFile, []byte("done"), 0o600)
	oldMod := now.Add(-10 * 24 * time.Hour)
	_ = os.Chtimes(handledFile, oldMod, oldMod)

	dryRes, err := CompactRoot(CompactOptions{
		Root:   root,
		Days:   5,
		DryRun: true,
		Now:    func() time.Time { return now },
	})
	if err != nil {
		t.Fatal(err)
	}
	if dryRes.MessagesDeleted != 1 || dryRes.StateDeleted != 1 {
		t.Fatalf("unexpected dry run counts: %+v", dryRes)
	}
	if _, err := os.Stat(filepath.Join(inboxDir, "000000000001.json")); err != nil {
		t.Fatalf("dry run removed file unexpectedly: %v", err)
	}

	applyRes, err := CompactRoot(CompactOptions{
		Root:   root,
		Days:   5,
		DryRun: false,
		Now:    func() time.Time { return now },
	})
	if err != nil {
		t.Fatal(err)
	}
	if applyRes.MessagesDeleted != 1 || applyRes.StateDeleted != 1 {
		t.Fatalf("unexpected apply counts: %+v", applyRes)
	}
	if _, err := os.Stat(filepath.Join(inboxDir, "000000000001.json")); !os.IsNotExist(err) {
		t.Fatalf("expected old message deleted, err=%v", err)
	}
	if _, err := os.Stat(filepath.Join(inboxDir, ".ids", "msg-old")); !os.IsNotExist(err) {
		t.Fatalf("expected old id marker deleted, err=%v", err)
	}
	if _, err := os.Stat(handledFile); !os.IsNotExist(err) {
		t.Fatalf("expected old handled file deleted, err=%v", err)
	}
	bounds := MailLogBounds(inboxDir)
	if bounds.First != 2 || bounds.Last != 2 {
		t.Fatalf("expected updated bounds {2,2}, got %+v", bounds)
	}
}
