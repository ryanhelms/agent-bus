package secrets

import (
	"encoding/base64"
	"encoding/json"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"

	"github.com/ryanhelms/agent-bus/internal/canonical"
)

type secretsVectorFile struct {
	RuleCases []struct {
		Rule            string   `json:"rule"`
		Parts           []string `json:"parts"`
		WrapperPrefix   string   `json:"wrapper_prefix"`
		WrapperSuffix   string   `json:"wrapper_suffix"`
		ExpectedHits    []string `json:"expected_hits"`
		ExpectedScrubbed string  `json:"expected_scrubbed"`
	} `json:"rule_cases"`
	CleanCases []struct {
		Text            string   `json:"text"`
		ExpectedHits    []string `json:"expected_hits"`
		ExpectedScrubbed string  `json:"expected_scrubbed"`
	} `json:"clean_cases"`
	RegisteredCase struct {
		SecretParts       []string   `json:"secret_parts"`
		PemParts          []string   `json:"pem_parts"`
		ProbeParts        []string   `json:"probe_parts"`
		ExpectedHits      []string   `json:"expected_hits"`
		ExpectedScrubbed  string     `json:"expected_scrubbed"`
		ScanFieldsExpected []FieldHit `json:"scan_fields_expected"`
	} `json:"registered_case"`
	RedactDeep struct {
		InputJSONParts []string `json:"input_json_parts"`
		ExpectedB64    string   `json:"expected_b64"`
	} `json:"redact_deep"`
}

func TestGoldenSecretsVectors(t *testing.T) {
	raw, err := os.ReadFile(filepath.Join("..", "..", "testdata", "golden-v1.4.0", "secrets.json"))
	if err != nil {
		t.Fatalf("read golden secrets.json: %v", err)
	}
	var vec secretsVectorFile
	if err := json.Unmarshal(raw, &vec); err != nil {
		t.Fatalf("decode secrets.json: %v", err)
	}

	reg := NewRegistry()
	for _, c := range vec.RuleCases {
		t.Run(c.Rule, func(t *testing.T) {
			input := c.WrapperPrefix + strings.Join(c.Parts, "") + c.WrapperSuffix
			hits := reg.Scan(input)
			if !reflect.DeepEqual(hits, c.ExpectedHits) {
				t.Fatalf("Scan hits mismatch for %s: got %v want %v", c.Rule, hits, c.ExpectedHits)
			}
			scrubbed := reg.ScrubText(input)
			if scrubbed != c.ExpectedScrubbed {
				t.Fatalf("ScrubText mismatch for %s: got %q want %q", c.Rule, scrubbed, c.ExpectedScrubbed)
			}
		})
	}

	for _, c := range vec.CleanCases {
		hits := reg.Scan(c.Text)
		if !reflect.DeepEqual(hits, c.ExpectedHits) {
			t.Fatalf("clean Scan mismatch for %q: got %v want %v", c.Text, hits, c.ExpectedHits)
		}
		scrubbed := reg.ScrubText(c.Text)
		if scrubbed != c.ExpectedScrubbed {
			t.Fatalf("clean ScrubText mismatch for %q: got %q want %q", c.Text, scrubbed, c.ExpectedScrubbed)
		}
	}

	reg.RegisterSecret(strings.Join(vec.RegisteredCase.SecretParts, ""))
	reg.RegisterSecret(strings.Join(vec.RegisteredCase.PemParts, ""))
	probe := strings.Join(vec.RegisteredCase.ProbeParts, "")
	if hits := reg.Scan(probe); !reflect.DeepEqual(hits, vec.RegisteredCase.ExpectedHits) {
		t.Fatalf("registered Scan mismatch: got %v want %v", hits, vec.RegisteredCase.ExpectedHits)
	}
	if scrubbed := reg.ScrubText(probe); scrubbed != vec.RegisteredCase.ExpectedScrubbed {
		t.Fatalf("registered ScrubText mismatch: got %q want %q", scrubbed, vec.RegisteredCase.ExpectedScrubbed)
	}
	fieldHits := reg.ScanFields(map[string]any{
		"subject": "ok",
		"body":    "val=" + strings.Join(vec.RegisteredCase.SecretParts, ""),
	})
	if !reflect.DeepEqual(fieldHits, vec.RegisteredCase.ScanFieldsExpected) {
		t.Fatalf("ScanFields mismatch: got %+v want %+v", fieldHits, vec.RegisteredCase.ScanFieldsExpected)
	}

	var deepInput any
	if err := json.Unmarshal([]byte(strings.Join(vec.RedactDeep.InputJSONParts, "")), &deepInput); err != nil {
		t.Fatalf("decode deep input: %v", err)
	}
	cleanDeep := reg.RedactDeep(deepInput)
	gotCanon, err := canonical.Encode(cleanDeep, true)
	if err != nil {
		t.Fatalf("canonicalize RedactDeep: %v", err)
	}
	wantBytes, err := base64.StdEncoding.DecodeString(vec.RedactDeep.ExpectedB64)
	if err != nil {
		t.Fatalf("decode expected_b64: %v", err)
	}
	if gotCanon != string(wantBytes) {
		t.Fatalf("RedactDeep mismatch:\n got: %s\nwant: %s", gotCanon, string(wantBytes))
	}

	// Cycle safety check
	cyclic := map[string]any{"safe": "ok"}
	cyclic["self"] = cyclic
	cyclicClean := reg.RedactDeep(cyclic).(map[string]any)
	if cyclicClean["self"] != "[circular]" {
		t.Fatalf("expected [circular] sentinel, got %v", cyclicClean["self"])
	}
}
