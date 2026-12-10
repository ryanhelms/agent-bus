package extensions

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"time"

	buserr "github.com/ryanhelms/agent-bus/internal/errors"
	"github.com/ryanhelms/agent-bus/internal/secrets"
)

var WiretapKinds = []string{"post", "create", "update", "members", "archive", "protocol", "binding", "runtime"}

// WiretapOptions configures NewWiretapExtension.
type WiretapOptions struct {
	Name         string
	Mode         string
	Path         string
	OnRecord     func(record map[string]any) error
	IncludeKinds []string
	MaxEvents    int
	Rooms        []string
	Markers      []string
	Enabled      *bool
}

// WiretapExtension projects secret-scrubbed canonical backbone events to an NDJSON file and/or callback.
type WiretapExtension struct {
	mu           sync.Mutex
	name         string
	mode         string
	enabled      bool
	rooms        []string
	markers      []string
	sinkPath     string
	onRecord     func(record map[string]any) error
	includeKinds []string
	maxEvents    int
	seen         map[string]struct{}
	seenOrder    []string
	records      []map[string]any
	writtenCount int
}

// NewWiretapExtension constructs a read-only WiretapExtension (mode must be tap).
func NewWiretapExtension(opts WiretapOptions) (*WiretapExtension, error) {
	name := opts.Name
	if name == "" {
		name = "wiretap"
	}
	mode := opts.Mode
	if mode == "" {
		mode = ModeTap
	}
	if mode != ModeTap {
		return nil, buserr.New("bad_config", fmt.Sprintf("wiretap extension %q only supports mode tap", name))
	}
	if opts.IncludeKinds != nil {
		for _, k := range opts.IncludeKinds {
			if !slices.Contains(WiretapKinds, k) {
				return nil, buserr.New("bad_config", fmt.Sprintf("wiretap invalid include_kind %q", k))
			}
		}
	}
	maxEv := opts.MaxEvents
	if maxEv == 0 {
		maxEv = 2000
	}
	enabled := true
	if opts.Enabled != nil {
		enabled = *opts.Enabled
	}
	upperMarkers := make([]string, len(opts.Markers))
	for i, m := range opts.Markers {
		upperMarkers[i] = strings.ToUpper(m)
	}
	w := &WiretapExtension{
		name:         name,
		mode:         mode,
		enabled:      enabled,
		rooms:        slices.Clone(opts.Rooms),
		markers:      upperMarkers,
		sinkPath:     opts.Path,
		onRecord:     opts.OnRecord,
		includeKinds: slices.Clone(opts.IncludeKinds),
		maxEvents:    maxEv,
		seen:         make(map[string]struct{}),
	}
	if err := CheckExtension(w); err != nil {
		return nil, err
	}
	return w, nil
}

func (w *WiretapExtension) Name() string          { return w.name }
func (w *WiretapExtension) Type() string          { return "wiretap" }
func (w *WiretapExtension) Mode() string          { return w.mode }
func (w *WiretapExtension) Enabled() bool         { return w.enabled }
func (w *WiretapExtension) RoomFilters() []string { return w.rooms }
func (w *WiretapExtension) MarkerFilters() []string {
	return w.markers
}
func (w *WiretapExtension) Capabilities() Capabilities {
	return Capabilities{Rooms: true, Tap: true, UIEnhance: true}
}

func (w *WiretapExtension) remember(key string) {
	if key == "" {
		return
	}
	if _, ok := w.seen[key]; ok {
		return
	}
	w.seen[key] = struct{}{}
	w.seenOrder = append(w.seenOrder, key)
	capLimit := w.maxEvents * 2
	if capLimit < 4096 {
		capLimit = 4096
	}
	for len(w.seenOrder) > capLimit {
		old := w.seenOrder[0]
		w.seenOrder = w.seenOrder[1:]
		delete(w.seen, old)
	}
}

func (w *WiretapExtension) Start(_ context.Context, _ ExtensionContext) error {
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.sinkPath != "" {
		if err := os.MkdirAll(filepath.Dir(w.sinkPath), 0o700); err != nil {
			return err
		}
		if b, err := os.ReadFile(w.sinkPath); err == nil {
			for _, line := range strings.Split(string(b), "\n") {
				line = strings.TrimSpace(line)
				if line == "" {
					continue
				}
				var parsed map[string]any
				if json.Unmarshal([]byte(line), &parsed) == nil && parsed != nil {
					if seqNum, ok := parsed["seq"].(float64); ok {
						w.remember(fmt.Sprintf("seq:%d", uint64(seqNum)))
					} else if parsed["kind"] == "post" {
						if envMap, _ := parsed["envelope"].(map[string]any); envMap != nil {
							if id, ok := envMap["id"].(string); ok && id != "" {
								w.remember("post:" + id)
							}
						}
					} else if parsed["kind"] == "runtime" {
						if id, ok := parsed["id"].(string); ok && id != "" {
							w.remember("evt:" + id)
						}
					}
				}
			}
		}
	}
	return nil
}

func projectTapRecord(ev BackboneEvent) map[string]any {
	clean := ScrubEvent(ev)
	ts := clean.TS
	if ts == "" {
		ts = time.Now().UTC().Format("2006-01-02T15:04:05.000Z")
	}
	src := clean.Source
	if src == "" {
		src = "nats"
	}
	rec := map[string]any{
		"v":      1,
		"seq":    clean.Seq,
		"cursor": nullIfEmpty(clean.Cursor),
		"kind":   clean.Kind,
		"ts":     ts,
		"source": src,
	}
	switch clean.Kind {
	case "post":
		if clean.Envelope != nil {
			b, _ := json.Marshal(clean.Envelope)
			var m map[string]any
			_ = json.Unmarshal(b, &m)
			rec["envelope"] = secrets.RedactDeep(m)
		}
		if clean.Targets != nil {
			rec["targets"] = slices.Clone(clean.Targets)
		}
	case "create":
		if clean.Room != nil {
			rec["room"] = secrets.RedactDeep(clean.Room)
		}
	case "update":
		rec["name"] = clean.Name
		ch := clean.Changes
		if ch == nil {
			ch = map[string]any{}
		}
		rec["changes"] = secrets.RedactDeep(ch)
	case "members":
		rec["name"] = clean.Name
		ch := clean.Changes
		if ch == nil {
			ch = []any{}
		}
		rec["changes"] = secrets.RedactDeep(ch)
	case "archive":
		rec["name"] = clean.Name
		at := clean.At
		if at == "" {
			at = ts
		}
		rec["at"] = at
	case "protocol":
		rec["previous"] = clean.Previous
		rec["ref"] = secrets.RedactDeep(clean.Ref)
	case "binding":
		rec["endpoint"] = clean.Endpoint
		rec["principal"] = clean.Principal
	case "runtime":
		rec["id"] = nullIfEmpty(clean.ID)
		rec["event_type"] = nullIfEmpty(clean.EventType)
		tier := clean.Tier
		if tier == "" {
			tier = "runtime"
		}
		rec["tier"] = tier
		rec["actor"] = clean.Actor
		d := clean.Data
		if d == nil {
			d = map[string]any{}
		}
		rec["data"] = secrets.RedactDeep(d)
	default:
		rec["data"] = secrets.RedactDeep(cloneEventJSON(clean))
	}
	return rec
}

func (w *WiretapExtension) OnEvent(_ context.Context, ev BackboneEvent, _ ExtensionContext) (map[string]any, error) {
	if ev.Kind == "" {
		return nil, buserr.New("bad_extension", "wiretap event must have a kind")
	}
	if ev.Kind == "post" && ev.Envelope != nil && HasVia(ev.Envelope, w.name) {
		return map[string]any{"skipped": true, "reason": "loop"}, nil
	}
	if w.includeKinds != nil && !slices.Contains(w.includeKinds, ev.Kind) {
		return map[string]any{"skipped": true, "reason": "kind_filtered"}, nil
	}
	key := eventDedupeKey(ev)
	w.mu.Lock()
	if key != "" {
		if _, dup := w.seen[key]; dup {
			w.mu.Unlock()
			return map[string]any{"skipped": true, "duplicate": true}, nil
		}
	}
	record := projectTapRecord(ev)
	if w.sinkPath != "" {
		_ = os.MkdirAll(filepath.Dir(w.sinkPath), 0o700)
		b, _ := json.Marshal(record)
		b = append(b, '\n')
		fd, err := os.OpenFile(w.sinkPath, os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o600)
		if err != nil {
			w.mu.Unlock()
			return nil, buserr.Wrap("sink_unavailable", "cannot append wiretap sink", err)
		}
		_, wErr := fd.Write(b)
		_ = fd.Close()
		if wErr != nil {
			w.mu.Unlock()
			return nil, buserr.Wrap("sink_unavailable", "cannot write wiretap sink", wErr)
		}
	}
	if w.maxEvents > 0 {
		w.records = append(w.records, record)
		if len(w.records) > w.maxEvents {
			w.records = w.records[len(w.records)-w.maxEvents:]
		}
	}
	w.writtenCount++
	w.remember(key)
	cb := w.onRecord
	w.mu.Unlock()

	if cb != nil {
		if err := cb(record); err != nil {
			return nil, err
		}
	}
	return map[string]any{"tapped": true, "seq": record["seq"], "kind": ev.Kind}, nil
}

// ReadSink reads the NDJSON sink file or in-memory ring buffer.
func (w *WiretapExtension) ReadSink() ([]map[string]any, error) {
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.sinkPath == "" {
		out := make([]map[string]any, len(w.records))
		copy(out, w.records)
		return out, nil
	}
	b, err := os.ReadFile(w.sinkPath)
	if os.IsNotExist(err) {
		out := make([]map[string]any, len(w.records))
		copy(out, w.records)
		return out, nil
	}
	if err != nil {
		return nil, err
	}
	var out []map[string]any
	for _, line := range strings.Split(string(b), "\n") {
		line = strings.TrimSpace(line)
		if line == "" {
			continue
		}
		var m map[string]any
		if err := json.Unmarshal([]byte(line), &m); err != nil {
			return nil, err
		}
		out = append(out, m)
	}
	return out, nil
}

func (w *WiretapExtension) PollInbound(context.Context, ExtensionContext) (*InboundPollResult, error) {
	return &InboundPollResult{}, nil
}
func (w *WiretapExtension) AckInbound(context.Context, []InboundItem, ExtensionContext) error {
	return nil
}
func (w *WiretapExtension) NackInbound(context.Context, InboundItem, error, ExtensionContext) error {
	return nil
}
func (w *WiretapExtension) OnPause(context.Context, ExtensionContext) error  { return nil }
func (w *WiretapExtension) OnResume(context.Context, ExtensionContext) error { return nil }
func (w *WiretapExtension) Stop(context.Context) error                       { return nil }

func (w *WiretapExtension) Health(context.Context) (map[string]any, error) {
	w.mu.Lock()
	defer w.mu.Unlock()
	res := map[string]any{
		"ok":           true,
		"mode":         w.mode,
		"capabilities": w.Capabilities(),
		"written":      w.writtenCount,
	}
	if w.sinkPath != "" {
		res["path"] = w.sinkPath
	}
	return res, nil
}

func nullIfEmpty(s string) any {
	if s == "" {
		return nil
	}
	return s
}
