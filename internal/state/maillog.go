package state

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"
)

var mailLogMu sync.Mutex

// MailBounds holds the minimum and maximum sequence numbers present in a MailLog directory.
type MailBounds struct {
	First uint64 `json:"first"`
	Last  uint64 `json:"last"`
}

// MailEntry represents a single decoded numbered entry from a MailLog.
type MailEntry struct {
	Seq  uint64         `json:"seq"`
	Data map[string]any `json:"data"`
}

func seqFilename(seq uint64) string {
	return fmt.Sprintf("%012d.json", seq)
}

func parseSeqFilename(name string) (uint64, bool) {
	if !strings.HasSuffix(name, ".json") || len(name) != 17 {
		return 0, false
	}
	prefix := strings.TrimSuffix(name, ".json")
	for i := 0; i < len(prefix); i++ {
		if prefix[i] < '0' || prefix[i] > '9' {
			return 0, false
		}
	}
	n, err := strconv.ParseUint(prefix, 10, 64)
	return n, err == nil && n > 0
}

// SnapshotBounds scans a MailLog directory directly and returns exact bounds without mutating `.index.json`.
func SnapshotBounds(dir string) MailBounds {
	entries, err := os.ReadDir(dir)
	if err != nil {
		return MailBounds{}
	}
	var first, last uint64
	for _, e := range entries {
		if e.IsDir() {
			continue
		}
		if seq, ok := parseSeqFilename(e.Name()); ok {
			if first == 0 || seq < first {
				first = seq
			}
			if seq > last {
				last = seq
			}
		}
	}
	return MailBounds{First: first, Last: last}
}

// MailLogBounds reads `.index.json` or falls back to SnapshotBounds.
func MailLogBounds(dir string) MailBounds {
	raw, err := os.ReadFile(filepath.Join(dir, ".index.json"))
	if err == nil {
		var idx MailBounds
		if json.Unmarshal(raw, &idx) == nil && (idx.First > 0 || idx.Last > 0) {
			return idx
		}
	}
	return SnapshotBounds(dir)
}

func writeMailIndex(dir string, b MailBounds) error {
	raw, _ := json.MarshalIndent(b, "", "  ")
	raw = append(raw, '\n')
	p := filepath.Join(dir, ".index.json")
	tmp := fmt.Sprintf("%s.tmp.%d", p, os.Getpid())
	if err := os.WriteFile(tmp, raw, 0o600); err != nil {
		return err
	}
	if err := os.Rename(tmp, p); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	return nil
}

type mailIntent struct {
	Seq uint64 `json:"seq"`
	ID  string `json:"id"`
}

func recoverIntent(dir string, bounds *MailBounds) {
	intentPath := filepath.Join(dir, ".intent.json")
	raw, err := os.ReadFile(intentPath)
	if err != nil {
		return
	}
	var intent mailIntent
	if json.Unmarshal(raw, &intent) == nil && intent.Seq > 0 {
		msgPath := filepath.Join(dir, seqFilename(intent.Seq))
		if _, errStat := os.Stat(msgPath); errStat == nil {
			if bounds.First == 0 || intent.Seq < bounds.First {
				bounds.First = intent.Seq
			}
			if intent.Seq > bounds.Last {
				bounds.Last = intent.Seq
			}
			_ = writeMailIndex(dir, *bounds)
			if intent.ID != "" {
				_ = os.MkdirAll(filepath.Join(dir, ".ids"), 0o700)
				_ = os.WriteFile(filepath.Join(dir, ".ids", intent.ID), []byte(strconv.FormatUint(intent.Seq, 10)), 0o600)
			}
		}
	}
	_ = os.Remove(intentPath)
}

// AppendMail atomically appends record with deduplication on id.
// Returns (true, nil) if appended cleanly, or (false, nil) when duplicate id already exists.
func AppendMail(dir string, record map[string]any, id string) (bool, error) {
	mailLogMu.Lock()
	defer mailLogMu.Unlock()

	for _, sub := range []string{dir, filepath.Join(dir, ".ids"), filepath.Join(dir, ".writers")} {
		if err := os.MkdirAll(sub, 0o700); err != nil {
			return false, err
		}
	}

	bounds := MailLogBounds(dir)
	recoverIntent(dir, &bounds)

	if id != "" {
		idFile := filepath.Join(dir, ".ids", id)
		if _, err := os.Stat(idFile); err == nil {
			return false, nil
		}
	}

	nextSeq := bounds.Last + 1
	// Guard against stale index lagging behind existing message files.
	if snap := SnapshotBounds(dir); snap.Last >= nextSeq {
		nextSeq = snap.Last + 1
	}

	intentPath := filepath.Join(dir, ".intent.json")
	intentBytes, _ := json.Marshal(mailIntent{Seq: nextSeq, ID: id})
	if err := os.WriteFile(intentPath, intentBytes, 0o600); err != nil {
		return false, err
	}

	msgBytes, err := json.MarshalIndent(record, "", "  ")
	if err != nil {
		_ = os.Remove(intentPath)
		return false, err
	}
	msgBytes = append(msgBytes, '\n')

	target := filepath.Join(dir, seqFilename(nextSeq))
	tmp := target + ".tmp"
	if err := os.WriteFile(tmp, msgBytes, 0o600); err != nil {
		_ = os.Remove(intentPath)
		return false, err
	}
	if err := os.Rename(tmp, target); err != nil {
		_ = os.Remove(tmp)
		_ = os.Remove(intentPath)
		return false, err
	}
	_ = os.Chmod(target, 0o600)

	if id != "" {
		_ = os.WriteFile(filepath.Join(dir, ".ids", id), []byte(strconv.FormatUint(nextSeq, 10)), 0o600)
	}
	if bounds.First == 0 {
		bounds.First = nextSeq
	}
	bounds.Last = nextSeq
	_ = writeMailIndex(dir, bounds)
	_ = os.Remove(intentPath)
	return true, nil
}

// ReadMailSince reads all parseable sequence files in dir with seq > afterSeq.
// Unparseable / corrupted numbered files or scratch files are skipped gracefully.
func ReadMailSince(dir string, afterSeq uint64) ([]MailEntry, error) {
	entries, err := os.ReadDir(dir)
	if err != nil {
		if os.IsNotExist(err) {
			return []MailEntry{}, nil
		}
		return nil, err
	}
	type item struct {
		seq  uint64
		name string
	}
	var files []item
	for _, e := range entries {
		if e.IsDir() {
			continue
		}
		if seq, ok := parseSeqFilename(e.Name()); ok && seq > afterSeq {
			files = append(files, item{seq: seq, name: e.Name()})
		}
	}
	sort.Slice(files, func(i, j int) bool { return files[i].seq < files[j].seq })

	var out []MailEntry
	for _, f := range files {
		raw, err := os.ReadFile(filepath.Join(dir, f.name))
		if err != nil {
			continue
		}
		var doc map[string]any
		if json.Unmarshal(raw, &doc) != nil {
			continue
		}
		out = append(out, MailEntry{Seq: f.seq, Data: doc})
	}
	return out, nil
}
