package plainenglish

import (
	"strings"
	"testing"
)

func TestCheckAcceptsCleanISOPlainEnglish(t *testing.T) {
	p := DefaultPolicy()
	cases := []struct {
		name    string
		subject string
		body    string
	}{
		{
			name:    "short update with bullets and code span",
			subject: "Deploy status for auth service",
			body: "We deployed `auth-service` v2.8.0 to staging.\n\n" +
				"- Smoke tests passed in 14 seconds.\n" +
				"- Error rates stayed at 0%.\n" +
				"- See https://status.example.test/auth for live charts.\n\n" +
				"Please confirm if we can release to production.",
		},
		{
			name:    "machine header preserved",
			subject: "PROJ-42 ready for review",
			body:    "agent-alpha: HANDOFF key=PROJ-42 state=ready\n\nTests passed on branch `fix/cache`. Please review and approve.",
		},
		{
			name:    "jargon inside backticks allowed as identifier",
			subject: "Rename legacy method",
			body:    "Please rename `utilize_cache()` to `use_cache()` before we merge.",
		},
		{
			name:    "code block with plain summary",
			subject: "Migration command ready",
			body:    "Run this command to update your local database.\n\n```sh\nagent-bus doctor --json\n```",
		},
		{
			name:    "empty body with short subject",
			subject: "Ready to start",
			body:    "",
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			res := Check(tc.subject, tc.body, p)
			if !res.OK {
				t.Fatalf("expected clean plain English to pass, got violations: %+v", res.Violations)
			}
		})
	}
}

func TestCheckRejectsISOPlainEnglishViolations(t *testing.T) {
	p := DefaultPolicy()

	t.Run("bureaucratic jargon", func(t *testing.T) {
		res := Check("Update", "We will utilize the aforementioned service in order to facilitate deployment prior to release.", p)
		if res.OK {
			t.Fatal("expected jargon message to be rejected")
		}
		errMsg := res.FormatError()
		if !strings.Contains(errMsg, `Replace "utilize" with "use"`) {
			t.Fatalf("expected actionable replacement hint, got: %s", errMsg)
		}
	})

	t.Run("sentence over 25 words", func(t *testing.T) {
		longSent := "This single sentence keeps going on and on with many extra words that make the point much harder for readers to scan quickly without pausing to breathe or reread the whole thought."
		res := Check("Long sentence test", longSent, p)
		if res.OK {
			t.Fatal("expected overlong sentence to be rejected")
		}
		if res.Stats.MaxSentenceWords <= 25 {
			t.Fatalf("expected MaxSentenceWords > 25, got %d", res.Stats.MaxSentenceWords)
		}
		found := false
		for _, v := range res.Violations {
			if v.Rule == "sentence_too_long" {
				found = true
			}
		}
		if !found {
			t.Fatalf("expected sentence_too_long violation, got %+v", res.Violations)
		}
	})

	t.Run("dense paragraph over 75 words", func(t *testing.T) {
		para := "First short sentence explains the goal clearly. Second short sentence lists one risk clearly. Third short sentence explains the rollback plan clearly. Fourth short sentence gives the test result clearly. Fifth short sentence explains the metric impact clearly. Sixth short sentence lists the owner clearly. Seventh short sentence mentions the staging build clearly. Eighth short sentence notes the cache TTL clearly. Ninth short sentence asks for final approval clearly. Tenth short sentence confirms the release window clearly. Eleventh short sentence wraps up the dense paragraph cleanly."
		res := Check("Dense paragraph", para, p)
		if res.OK {
			t.Fatal("expected dense >75 word paragraph to be rejected")
		}
		found := false
		for _, v := range res.Violations {
			if v.Rule == "paragraph_too_long" {
				found = true
			}
		}
		if !found {
			t.Fatalf("expected paragraph_too_long violation, got %+v", res.Violations)
		}
	})

	t.Run("raw JSON dump rejected", func(t *testing.T) {
		res := Check("Payload", `{"status":"ok","items":[1,2,3]}`, p)
		if res.OK || len(res.Violations) == 0 || res.Violations[0].Rule != "raw_data_dump" {
			t.Fatalf("expected raw_data_dump violation, got %+v", res)
		}
	})

	t.Run("raw stack trace rejected", func(t *testing.T) {
		res := Check("Crash", "goroutine 1 [running]:\nmain.main()\n\t/app/main.go:12 +0x25", p)
		if res.OK || len(res.Violations) == 0 || res.Violations[0].Rule != "raw_data_dump" {
			t.Fatalf("expected raw_data_dump violation for stack trace, got %+v", res)
		}
	})

	t.Run("code fence without plain summary rejected", func(t *testing.T) {
		res := Check("Snippet", "```json\n{\"a\":1}\n```", p)
		if res.OK || len(res.Violations) == 0 || res.Violations[0].Rule != "code_without_summary" {
			t.Fatalf("expected code_without_summary violation, got %+v", res)
		}
	})

	t.Run("tilde code fence without plain summary rejected", func(t *testing.T) {
		res := Check("Command", "~~~sh\nagent-bus doctor --json\n~~~", p)
		if res.OK || len(res.Violations) == 0 || res.Violations[0].Rule != "code_without_summary" {
			t.Fatalf("expected code_without_summary violation for tilde fence, got %+v", res)
		}
	})

	t.Run("nested backtick fence without plain summary rejected", func(t *testing.T) {
		res := Check("Example", "````md\n```sh\necho hi\n```\n````", p)
		if res.OK || len(res.Violations) == 0 || res.Violations[0].Rule != "code_without_summary" {
			t.Fatalf("expected code_without_summary violation for 4-backtick fence, got %+v", res)
		}
	})

	t.Run("non-English script rejected", func(t *testing.T) {
		res := Check("Status", "こんにちは、これはテストです。", p)
		if res.OK || len(res.Violations) == 0 || res.Violations[0].Rule != "non_english_script" {
			t.Fatalf("expected non_english_script violation, got %+v", res)
		}
	})

	t.Run("shouting subject rejected", func(t *testing.T) {
		res := Check("URGENT PRODUCTION DEPLOYMENT BROKEN TODAY", "Please check the logs.", p)
		if res.OK {
			t.Fatal("expected ALL-CAPS shouting subject to be rejected")
		}
	})

	t.Run("mode off skips checks", func(t *testing.T) {
		off := DefaultPolicy()
		off.Mode = ModeOff
		res := Check("Status", `{"raw":true}`, off)
		if !res.OK {
			t.Fatalf("expected ModeOff to pass, got %+v", res)
		}
	})
}

func TestFormatSubjectAndFormatBody(t *testing.T) {
	if got := FormatSubject("  Deploy\tstatus\nnow  "); got != "Deploy status now" {
		t.Fatalf("FormatSubject mismatch: %q", got)
	}

	raw := "agent-a: HANDOFF key=PROJ-7 state=ready\r\nFirst line.\r\n* Item one\r\n• Item two\r\n\r\n\r\nNext step: approve.\r\n"
	want := "agent-a: HANDOFF key=PROJ-7 state=ready\n\nFirst line.\n\n- Item one\n- Item two\n\nNext step: approve."
	if got := FormatBody(raw); got != want {
		t.Fatalf("FormatBody mismatch:\ngot:\n%q\nwant:\n%q", got, want)
	}

	// CommonMark tilde code fences must be separated from prose and preserved verbatim (never rewriting `* ` inside).
	tildeRaw := "Run this script.\n~~~sh\n* keep literal asterisk\n~~~"
	tildeWant := "Run this script.\n\n~~~sh\n* keep literal asterisk\n~~~"
	if got := FormatBody(tildeRaw); got != tildeWant {
		t.Fatalf("FormatBody tilde fence mismatch:\ngot:\n%q\nwant:\n%q", got, tildeWant)
	}
	if res := Check("Script", tildeWant, DefaultPolicy()); !res.OK {
		t.Fatalf("expected tilde code fence with plain summary to pass, got %+v", res.Violations)
	}
}

func TestShouldEnforceExemptions(t *testing.T) {
	if ShouldEnforce("INVITE", false, false, false) {
		t.Fatal("control marker INVITE must be exempt")
	}
	if ShouldEnforce("ENROLL-REQUEST", false, false, false) {
		t.Fatal("enroll marker must be exempt")
	}
	if ShouldEnforce("PROGRESS", true, false, false) {
		t.Fatal("system messages must be exempt")
	}
	if ShouldEnforce("PROGRESS", false, false, true) {
		t.Fatal("human operator messages must be exempt")
	}
	if !ShouldEnforce("PROGRESS", false, false, false) {
		t.Fatal("normal agent PROGRESS message must be enforced")
	}
}
