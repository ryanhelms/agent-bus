package canonical

import (
	"encoding/json"
	"math"
	"os"
	"path/filepath"
	"reflect"
	"testing"

	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
)

type canonicalVectorFile struct {
	Cases []struct {
		Name         string `json:"name"`
		Value        any    `json:"value"`
		Strict       bool   `json:"strict"`
		Canonical    string `json:"canonical"`
		SHA256Hex    string `json:"sha256_hex"`
		SHA256Base64 string `json:"sha256_base64"`
	} `json:"cases"`
	DropUnsafeKeys struct {
		InputRawJSON string `json:"input_raw_json"`
		Expected     any    `json:"expected"`
	} `json:"drop_unsafe_keys"`
	DeepMerge struct {
		Base     any `json:"base"`
		Over     any `json:"over"`
		Expected any `json:"expected"`
	} `json:"deep_merge"`
}

func TestGoldenCanonicalVectors(t *testing.T) {
	raw, err := os.ReadFile(filepath.Join("..", "..", "testdata", "golden-v1.4.0", "canonical.json"))
	if err != nil {
		t.Fatalf("read golden canonical.json: %v", err)
	}
	dec := json.NewDecoder(bytesReader(raw))
	dec.UseNumber()
	var vec canonicalVectorFile
	if err := dec.Decode(&vec); err != nil {
		t.Fatalf("decode canonical.json: %v", err)
	}

	for _, c := range vec.Cases {
		t.Run(c.Name, func(t *testing.T) {
			val := c.Value
			if c.Name == "non_strict_drops_undefined" {
				val = map[string]any{
					"b":      2,
					"drop":   Undefined{},
					"a":      1,
					"nested": map[string]any{"skip": Undefined{}, "ok": true},
				}
			}
			got, err := Encode(val, c.Strict)
			if err != nil {
				t.Fatalf("Encode(%s): %v", c.Name, err)
			}
			if got != c.Canonical {
				t.Fatalf("canonical mismatch for %s:\n got: %s\nwant: %s", c.Name, got, c.Canonical)
			}
			sum := sha256.Sum256([]byte(got))
			if hex.EncodeToString(sum[:]) != c.SHA256Hex {
				t.Fatalf("sha256_hex mismatch for %s", c.Name)
			}
			if base64.StdEncoding.EncodeToString(sum[:]) != c.SHA256Base64 {
				t.Fatalf("sha256_base64 mismatch for %s", c.Name)
			}
		})
	}

	for _, bad := range []any{math.NaN(), math.Inf(1), math.Inf(-1), Undefined{}} {
		if _, err := Bytes(bad, true); err == nil {
			t.Fatalf("expected strict rejection for %v", bad)
		}
	}

	rawObj, err := DecodeRaw([]byte(vec.DropUnsafeKeys.InputRawJSON))
	if err != nil {
		t.Fatalf("DecodeRaw: %v", err)
	}
	cleaned := DropUnsafeKeys(rawObj)
	gotClean, _ := Encode(cleaned, true)
	wantClean, _ := Encode(vec.DropUnsafeKeys.Expected, true)
	if gotClean != wantClean {
		t.Fatalf("drop_unsafe_keys mismatch: got %s want %s", gotClean, wantClean)
	}

	merged := DeepMerge(vec.DeepMerge.Base, vec.DeepMerge.Over)
	gotMerged, _ := Encode(merged, true)
	wantMerged, _ := Encode(vec.DeepMerge.Expected, true)
	if !reflect.DeepEqual(gotMerged, wantMerged) {
		t.Fatalf("deep_merge mismatch: got %s want %s", gotMerged, wantMerged)
	}
}

func bytesReader(b []byte) *jsonByteReader { return &jsonByteReader{b: b} }

type jsonByteReader struct {
	b []byte
	i int
}

func (r *jsonByteReader) Read(p []byte) (int, error) {
	if r.i >= len(r.b) {
		return 0, os.ErrClosed
	}
	n := copy(p, r.b[r.i:])
	r.i += n
	if r.i >= len(r.b) {
		return n, nil
	}
	return n, nil
}
