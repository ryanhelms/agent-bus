//go:build !windows

package service

import "testing"

func TestIsProcStatDead(t *testing.T) {
	cases := []struct {
		stat string
		dead bool
	}{
		{"358 (agent-bus) Z 1 358 358 0 -1", true},
		{"412 (agent-bus (1)) Z 1 412 412 0 -1", true},
		{"413 (agent-bus) X 1 413 413 0 -1", true},
		{"414 (agent-bus) x 1 414 414 0 -1", true},
		{"415 (agent-bus) S 1 415 415 0 -1", false},
		{"416 (agent-bus) R 1 416 416 0 -1", false},
		{"malformed", false},
	}
	for _, tc := range cases {
		if got := isProcStatDead(tc.stat); got != tc.dead {
			t.Fatalf("isProcStatDead(%q) = %v, want %v", tc.stat, got, tc.dead)
		}
	}
}
