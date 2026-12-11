// Package secrets implements the conservative secret scanner, runtime secret
// registry, text scrubber, and cycle-safe deep object redactor matching lib/secrets.mjs.
package secrets

import (
	"encoding/base64"
	"encoding/hex"
	"fmt"
	"reflect"
	"regexp"
	"sort"
	"strings"
	"sync"
	"time"
)

const (
	minSecretLen     = 8
	maxKnown         = 2048
	maxRedactDepth   = 64
	redactedSentinel = "[redacted]"
)

var timeType = reflect.TypeOf(time.Time{})

// Rule defines one named secret detection pattern.
type Rule struct {
	Name       string
	Pattern    *regexp.Regexp
	skipPrefix string // optional negative-lookahead character set for capture group 1
}

var pemArmourLineRE = regexp.MustCompile(`-----[^-]+-----`)
var whitespaceRE = regexp.MustCompile(`\s+`)

// Rules matches the 16 conservative secret rules in lib/secrets.mjs.
// Note: Go regexp (RE2) does not support negative lookaheads, so credential-assignment
// uses capture group 1 + skipPrefix checks to reproduce `(?![<${*])`.
var Rules = []Rule{
	{Name: "private-key", Pattern: regexp.MustCompile(`-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----`)},
	{Name: "nats-nkey-seed", Pattern: regexp.MustCompile(`-----BEGIN (?:USER|ACCOUNT|OPERATOR|SERVER|CLUSTER) NKEY SEED-----|\bS[AOUCNPX][A-Z2-7]{54}\b`)},
	{Name: "github-token", Pattern: regexp.MustCompile(`\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,})`)},
	{Name: "slack-token", Pattern: regexp.MustCompile(`\b(?:xox[abceprs]|xapp)-[A-Za-z0-9-]{10,}`)},
	{Name: "slack-webhook", Pattern: regexp.MustCompile(`https://hooks\.slack\.com/services/[A-Za-z0-9/_-]{12,}`)},
	{Name: "jira-token", Pattern: regexp.MustCompile(`\bATATT3x[A-Za-z0-9_=-]{20,}\b`)},
	{Name: "aws-access-key", Pattern: regexp.MustCompile(`\b(?:AKIA|ASIA)[A-Z0-9]{16}\b`)},
	{Name: "google-api-key", Pattern: regexp.MustCompile(`\bAIza[0-9A-Za-z_-]{35}\b`)},
	{Name: "llm-api-key", Pattern: regexp.MustCompile(`\bsk-(?:ant-)?[A-Za-z0-9_-]{20,}`)},
	{Name: "jwt", Pattern: regexp.MustCompile(`\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}`)},
	{Name: "bearer-token", Pattern: regexp.MustCompile(`(?i)\bBearer\s+[A-Za-z0-9._~+/=-]{20,}`)},
	{Name: "basic-auth", Pattern: regexp.MustCompile(`(?i)\bAuthorization\s*:\s*Basic\s+[A-Za-z0-9+/=]{8,}`)},
	{Name: "url-credentials", Pattern: regexp.MustCompile(`(?i)\b[a-z][a-z0-9+.-]*://[^\s/:@]+:[^\s/@]{3,}@`)},
	{Name: "cloud-account-key", Pattern: regexp.MustCompile(`\b(?:AccountKey|SharedAccessKey)=[A-Za-z0-9+/=]{20,}`)},
	{Name: "enroll-bundle", Pattern: regexp.MustCompile(`"(?:credentials|private_key|shared_secret|derived_key|session_key|plaintext)"\s*:`)},
	{
		Name:       "credential-assignment",
		Pattern:    regexp.MustCompile(`(?i)\b(?:password|passwd|secret|token|api[_-]?key|access[_-]?key|client[_-]?secret)\b["']?\s*[:=]\s*["']?([^\s"']{8,})`),
		skipPrefix: "<${*",
	},
}

// SecretFields are unconditionally blanked by RedactDeep.
var SecretFields = func() map[string]bool {
	names := []string{
		"credentials",
		"private_key",
		"privateKey",
		"privatePem",
		"shared_secret",
		"derived_key",
		"session_key",
		"plaintext",
		"bundle",
	}
	m := make(map[string]bool, len(names))
	for _, n := range names {
		m[n] = true
	}
	return m
}()

var secretFieldsLower = func() map[string]bool {
	m := make(map[string]bool, len(SecretFields))
	for k := range SecretFields {
		m[strings.ToLower(k)] = true
	}
	return m
}()

func isStructOrPtrToStruct(t reflect.Type) bool {
	for t != nil && t.Kind() == reflect.Pointer {
		t = t.Elem()
	}
	return t != nil && t.Kind() == reflect.Struct
}

func isSecretStructField(sf reflect.StructField) bool {
	matched := ""
	if tag := sf.Tag.Get("json"); tag != "" {
		tagName := strings.Split(tag, ",")[0]
		if tagName != "" && tagName != "-" {
			if SecretFields[tagName] || secretFieldsLower[strings.ToLower(tagName)] {
				matched = strings.ToLower(tagName)
			}
		}
	}
	if matched == "" && (SecretFields[sf.Name] || secretFieldsLower[strings.ToLower(sf.Name)]) {
		matched = strings.ToLower(sf.Name)
	}
	if matched == "" {
		return false
	}
	// Structured protocol bundle fields (e.g. *protocol.Bundle) carry public governance rules
	// rather than opaque enrollment secret blobs — traverse and scrub them recursively instead of zeroing.
	if matched == "bundle" && isStructOrPtrToStruct(sf.Type) {
		return false
	}
	return true
}

// FieldHit records a field name and matching rule.
type FieldHit struct {
	Field string `json:"field"`
	Rule  string `json:"rule"`
}

// Registry tracks runtime-known secrets (LRU bounded at 2048 entries) for scrubbing.
type Registry struct {
	mu    sync.Mutex
	order []string
	set   map[string]struct{}
}

// NewRegistry returns an isolated secret registry.
func NewRegistry() *Registry {
	return &Registry{set: make(map[string]struct{})}
}

// Default is the process-wide secret registry.
var Default = NewRegistry()

func (r *Registry) addKnown(v string) {
	if _, ok := r.set[v]; ok {
		for i, item := range r.order {
			if item == v {
				r.order = append(r.order[:i], r.order[i+1:]...)
				break
			}
		}
		r.order = append(r.order, v)
		return
	}
	if len(r.order) >= maxKnown {
		oldest := r.order[0]
		r.order = r.order[1:]
		delete(r.set, oldest)
	}
	r.set[v] = struct{}{}
	r.order = append(r.order, v)
}

// RegisterSecret records a secret string (or PEM without armour lines) if >= 8 bytes.
func (r *Registry) RegisterSecret(value string) {
	if len(value) < minSecretLen {
		return
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	r.addKnown(value)
	body := whitespaceRE.ReplaceAllString(pemArmourLineRE.ReplaceAllString(value, ""), "")
	if body != value && len(body) >= minSecretLen {
		r.addKnown(body)
	}
}

// RegisterSecretBytes records hex, base64, and raw-url-base64 representations of raw bytes.
func (r *Registry) RegisterSecretBytes(b []byte) {
	r.RegisterSecret(hex.EncodeToString(b))
	r.RegisterSecret(base64.StdEncoding.EncodeToString(b))
	r.RegisterSecret(base64.RawURLEncoding.EncodeToString(b))
}

// UnregisterSecret removes a previously registered secret.
func (r *Registry) UnregisterSecret(value string) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if _, ok := r.set[value]; !ok {
		return
	}
	delete(r.set, value)
	for i, item := range r.order {
		if item == value {
			r.order = append(r.order[:i], r.order[i+1:]...)
			break
		}
	}
}

// ForgetSecrets clears all registered secrets.
func (r *Registry) ForgetSecrets() {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.order = nil
	r.set = make(map[string]struct{})
}

func (r *Registry) snapshotOrdered() []string {
	r.mu.Lock()
	out := make([]string, len(r.order))
	copy(out, r.order)
	r.mu.Unlock()
	sort.SliceStable(out, func(i, j int) bool {
		return len(out[i]) > len(out[j])
	})
	return out
}

func matchRule(rule Rule, text string) bool {
	if rule.skipPrefix == "" {
		return rule.Pattern.MatchString(text)
	}
	matches := rule.Pattern.FindAllStringSubmatch(text, -1)
	for _, m := range matches {
		if len(m) >= 2 && len(m[1]) > 0 && !strings.ContainsRune(rule.skipPrefix, rune(m[1][0])) {
			return true
		}
	}
	return false
}

func replaceRule(rule Rule, text string) string {
	replacement := fmt.Sprintf("[redacted:%s]", rule.Name)
	if rule.skipPrefix == "" {
		return rule.Pattern.ReplaceAllString(text, replacement)
	}
	locs := rule.Pattern.FindAllStringSubmatchIndex(text, -1)
	if len(locs) == 0 {
		return text
	}
	var b strings.Builder
	last := 0
	for _, loc := range locs {
		if len(loc) < 4 || loc[2] < 0 || loc[3] <= loc[2] {
			continue
		}
		captured := text[loc[2]:loc[3]]
		if len(captured) > 0 && strings.ContainsRune(rule.skipPrefix, rune(captured[0])) {
			continue
		}
		b.WriteString(text[last:loc[0]])
		b.WriteString(replacement)
		last = loc[1]
	}
	b.WriteString(text[last:])
	return b.String()
}

// Scan returns matching rule names for text (plus "registered-secret" if any registered value appears).
func (r *Registry) Scan(text string) []string {
	hits := []string{}
	ordered := r.snapshotOrdered()
	for _, v := range ordered {
		if strings.Contains(text, v) {
			hits = append(hits, "registered-secret")
			break
		}
	}
	for _, rule := range Rules {
		if matchRule(rule, text) {
			hits = append(hits, rule.Name)
		}
	}
	return hits
}

func (r *Registry) appendFieldHits(out []FieldHit, field, text string) []FieldHit {
	for _, rule := range r.Scan(text) {
		out = append(out, FieldHit{Field: field, Rule: rule})
	}
	return out
}

// ScanStringFields checks a strongly typed string map and returns all secret hits.
func (r *Registry) ScanStringFields(fields map[string]string) []FieldHit {
	out := []FieldHit{}
	keys := make([]string, 0, len(fields))
	for k := range fields {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	for _, field := range keys {
		out = r.appendFieldHits(out, field, fields[field])
	}
	return out
}

// ScanFields checks a map of field -> string or []string and returns all hits.
func (r *Registry) ScanFields(fields map[string]any) []FieldHit {
	out := []FieldHit{}
	keys := make([]string, 0, len(fields))
	for k := range fields {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	for _, field := range keys {
		val := fields[field]
		switch x := val.(type) {
		case string:
			out = r.appendFieldHits(out, field, x)
		case []string:
			for _, s := range x {
				out = r.appendFieldHits(out, field, s)
			}
		case []any:
			for _, item := range x {
				if s, ok := item.(string); ok {
					out = r.appendFieldHits(out, field, s)
				}
			}
		}
	}
	return out
}

// ScrubText replaces registered secrets (longest-first) and rule matches.
func (r *Registry) ScrubText(text string, extra ...string) string {
	known := r.snapshotOrdered()
	combined := make([]string, 0, len(known)+len(extra))
	combined = append(combined, known...)
	for _, x := range extra {
		if len(x) >= minSecretLen {
			combined = append(combined, x)
		}
	}
	sort.SliceStable(combined, func(i, j int) bool {
		return len(combined[i]) > len(combined[j])
	})
	out := text
	for _, v := range combined {
		if v != "" {
			out = strings.ReplaceAll(out, v, "[redacted]")
		}
	}
	for _, rule := range Rules {
		out = replaceRule(rule, out)
	}
	return out
}

// RedactDeep returns a deep copy of value with SecretFields blanked and all strings scrubbed.
func (r *Registry) RedactDeep(value any) any {
	seen := make(map[uintptr]bool)
	return r.redactValue(value, seen, 0)
}

func (r *Registry) redactValue(value any, seen map[uintptr]bool, depth int) any {
	if value == nil {
		return nil
	}
	if depth > maxRedactDepth {
		return redactedSentinel
	}
	switch x := value.(type) {
	case string:
		return r.ScrubText(x)
	case []string:
		out := make([]any, len(x))
		for i, s := range x {
			out[i] = r.ScrubText(s)
		}
		return out
	case []any:
		rv := reflect.ValueOf(x)
		ptr := rv.Pointer()
		if ptr != 0 {
			if seen[ptr] {
				return "[circular]"
			}
			seen[ptr] = true
			defer delete(seen, ptr)
		}
		out := make([]any, len(x))
		for i, item := range x {
			out[i] = r.redactValue(item, seen, depth+1)
		}
		return out
	case map[string]any:
		rv := reflect.ValueOf(x)
		ptr := rv.Pointer()
		if ptr != 0 {
			if seen[ptr] {
				return "[circular]"
			}
			seen[ptr] = true
			defer delete(seen, ptr)
		}
		out := make(map[string]any, len(x))
		for k, v := range x {
			if SecretFields[k] {
				out[k] = redactedSentinel
			} else {
				out[k] = r.redactValue(v, seen, depth+1)
			}
		}
		return out
	case map[string]string:
		out := make(map[string]any, len(x))
		for k, v := range x {
			if SecretFields[k] {
				out[k] = redactedSentinel
			} else {
				out[k] = r.ScrubText(v)
			}
		}
		return out
	default:
		rv := reflect.ValueOf(value)
		if rv.Kind() == reflect.Struct {
			return r.redactTypedValue(rv, seen, depth).Interface()
		}
		if rv.Kind() == reflect.Pointer {
			if rv.IsNil() {
				return nil
			}
			t := rv.Type()
			for t.Kind() == reflect.Pointer {
				t = t.Elem()
			}
			if t.Kind() == reflect.Struct {
				ptr := rv.Pointer()
				if ptr != 0 && seen[ptr] {
					return "[circular]"
				}
				return r.redactTypedValue(rv, seen, depth).Interface()
			}
		}
		for rv.Kind() == reflect.Pointer {
			if rv.IsNil() {
				return nil
			}
			ptr := rv.Pointer()
			if seen[ptr] {
				return "[circular]"
			}
			seen[ptr] = true
			defer delete(seen, ptr)
			rv = rv.Elem()
		}
		if rv.Kind() == reflect.String {
			return reflect.ValueOf(r.ScrubText(rv.String())).Convert(rv.Type()).Interface()
		}
		if rv.Kind() == reflect.Struct {
			return r.redactTypedValue(rv, seen, depth).Interface()
		}
		if rv.Kind() == reflect.Map && rv.Type().Key().Kind() == reflect.String {
			ptr := rv.Pointer()
			if ptr != 0 {
				if seen[ptr] {
					return "[circular]"
				}
				seen[ptr] = true
				defer delete(seen, ptr)
			}
			out := make(map[string]any, rv.Len())
			iter := rv.MapRange()
			for iter.Next() {
				k := iter.Key().String()
				if SecretFields[k] {
					out[k] = redactedSentinel
				} else {
					out[k] = r.redactValue(iter.Value().Interface(), seen, depth+1)
				}
			}
			return out
		}
		if rv.Kind() == reflect.Slice || rv.Kind() == reflect.Array {
			if rv.Kind() == reflect.Slice {
				ptr := rv.Pointer()
				if ptr != 0 && rv.Len() > 0 {
					if seen[ptr] {
						return "[circular]"
					}
					seen[ptr] = true
					defer delete(seen, ptr)
				}
			}
			out := make([]any, rv.Len())
			for i := 0; i < rv.Len(); i++ {
				out[i] = r.redactValue(rv.Index(i).Interface(), seen, depth+1)
			}
			return out
		}
		return value
	}
}

func redactSecretTypedField(fv reflect.Value, forceString bool) reflect.Value {
	ft := fv.Type()
	switch ft.Kind() {
	case reflect.String:
		if forceString || fv.Len() > 0 {
			return reflect.ValueOf(redactedSentinel).Convert(ft)
		}
		return fv
	case reflect.Interface:
		if ft.NumMethod() == 0 && (forceString || !fv.IsNil()) {
			return reflect.ValueOf(redactedSentinel)
		}
		return reflect.Zero(ft)
	case reflect.Pointer:
		if !fv.IsNil() && ft.Elem().Kind() == reflect.String && (forceString || fv.Elem().Len() > 0) {
			p := reflect.New(ft.Elem())
			p.Elem().Set(reflect.ValueOf(redactedSentinel).Convert(ft.Elem()))
			return p
		}
		return reflect.Zero(ft)
	default:
		return reflect.Zero(ft)
	}
}

func (r *Registry) redactTypedValue(rv reflect.Value, seen map[uintptr]bool, depth int) reflect.Value {
	if !rv.IsValid() {
		return rv
	}
	if depth > maxRedactDepth {
		return reflect.Zero(rv.Type())
	}
	switch rv.Kind() {
	case reflect.String:
		return reflect.ValueOf(r.ScrubText(rv.String())).Convert(rv.Type())
	case reflect.Interface:
		if rv.IsNil() {
			return rv
		}
		if rv.Type().NumMethod() == 0 {
			redacted := r.redactValue(rv.Elem().Interface(), seen, depth+1)
			if redacted == nil {
				return reflect.Zero(rv.Type())
			}
			return reflect.ValueOf(redacted)
		}
		elem := r.redactTypedValue(rv.Elem(), seen, depth+1)
		if elem.IsValid() && elem.Type().AssignableTo(rv.Type()) {
			return elem
		}
		return rv
	case reflect.Pointer:
		if rv.IsNil() {
			return rv
		}
		ptr := rv.Pointer()
		if ptr != 0 {
			if seen[ptr] {
				return reflect.Zero(rv.Type())
			}
			seen[ptr] = true
			defer delete(seen, ptr)
		}
		elem := r.redactTypedValue(rv.Elem(), seen, depth+1)
		out := reflect.New(rv.Type().Elem())
		out.Elem().Set(elem)
		return out
	case reflect.Struct:
		if rv.Type() == timeType {
			return rv
		}
		out := reflect.New(rv.Type()).Elem()
		out.Set(rv)
		t := rv.Type()
		for i := 0; i < rv.NumField(); i++ {
			sf := t.Field(i)
			if !sf.IsExported() {
				continue
			}
			dst := out.Field(i)
			if !dst.CanSet() {
				continue
			}
			fv := rv.Field(i)
			if isSecretStructField(sf) {
				dst.Set(redactSecretTypedField(fv, false))
			} else {
				dst.Set(r.redactTypedValue(fv, seen, depth+1))
			}
		}
		return out
	case reflect.Slice:
		if rv.IsNil() {
			return rv
		}
		if rv.Type().Elem().Kind() == reflect.Uint8 {
			out := reflect.MakeSlice(rv.Type(), rv.Len(), rv.Len())
			reflect.Copy(out, rv)
			return out
		}
		ptr := rv.Pointer()
		if ptr != 0 && rv.Len() > 0 {
			if seen[ptr] {
				return reflect.Zero(rv.Type())
			}
			seen[ptr] = true
			defer delete(seen, ptr)
		}
		out := reflect.MakeSlice(rv.Type(), rv.Len(), rv.Len())
		for i := 0; i < rv.Len(); i++ {
			out.Index(i).Set(r.redactTypedValue(rv.Index(i), seen, depth+1))
		}
		return out
	case reflect.Array:
		out := reflect.New(rv.Type()).Elem()
		for i := 0; i < rv.Len(); i++ {
			out.Index(i).Set(r.redactTypedValue(rv.Index(i), seen, depth+1))
		}
		return out
	case reflect.Map:
		if rv.IsNil() {
			return rv
		}
		ptr := rv.Pointer()
		if ptr != 0 {
			if seen[ptr] {
				return reflect.Zero(rv.Type())
			}
			seen[ptr] = true
			defer delete(seen, ptr)
		}
		out := reflect.MakeMapWithSize(rv.Type(), rv.Len())
		keyIsString := rv.Type().Key().Kind() == reflect.String
		iter := rv.MapRange()
		for iter.Next() {
			k := iter.Key()
			v := iter.Value()
			if keyIsString && SecretFields[k.String()] {
				out.SetMapIndex(k, redactSecretTypedField(v, true))
			} else {
				out.SetMapIndex(k, r.redactTypedValue(v, seen, depth+1))
			}
		}
		return out
	default:
		return rv
	}
}

// Package-level helpers bound to Default registry.
func RegisterSecret(v string)                 { Default.RegisterSecret(v) }
func RegisterSecretBytes(b []byte)            { Default.RegisterSecretBytes(b) }
func UnregisterSecret(v string)               { Default.UnregisterSecret(v) }
func ForgetSecrets()                          { Default.ForgetSecrets() }
func Scan(text string) []string               { return Default.Scan(text) }
func ScanFields(f map[string]any) []FieldHit        { return Default.ScanFields(f) }
func ScanStringFields(f map[string]string) []FieldHit { return Default.ScanStringFields(f) }
func ScrubText(text string, extra ...string) string { return Default.ScrubText(text, extra...) }
func RedactDeep(v any) any                    { return Default.RedactDeep(v) }
