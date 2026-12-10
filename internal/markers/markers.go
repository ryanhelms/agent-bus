// Package markers defines canonical agent-bus message markers and marker sets.
package markers

import "slices"

// ControlMarkers carry room membership and lifecycle notifications.
var ControlMarkers = []string{
	"INVITE",
	"JOIN",
	"LEAVE",
	"ROOM-CREATED",
	"ROOM-ARCHIVED",
}

// EnrollMarkers carry trust-establishment grants, requests, and approvals.
var EnrollMarkers = []string{
	"ENROLL-REQUEST",
	"ENROLL-GRANT",
	"ENROLL-APPROVED",
}

// PersonMarkers are conversational commands recognized from human inputs.
var PersonMarkers = []string{
	"ASK",
	"DO",
	"STATUS",
	"PAUSE",
	"RESUME",
	"STOP",
}

// DefaultMarkers is the default allowlist of envelope markers.
var DefaultMarkers = []string{
	"TRIAGE-PROPOSAL",
	"TRIAGE-REPLY",
	"TRIAGE-DECISION",
	"HANDOFF",
	"ACK",
	"PROGRESS",
	"QUESTION",
	"ANSWER",
	"TIMEOUT",
	"VERIFY-REQUEST",
	"VERIFY-RESULT",
	"EVIDENCE",
	"READY",
	"MERGED",
	"BLOCKED",
	"PAUSED",
	"HANDBACK",
	"EPIC-REVIEW",
	"PROTOCOL CHANGE",
	"INVITE",
	"JOIN",
	"LEAVE",
	"ROOM-CREATED",
	"ROOM-ARCHIVED",
	"ENROLL-REQUEST",
	"ENROLL-GRANT",
	"ENROLL-APPROVED",
	"ASK",
	"DO",
	"STATUS",
	"PAUSE",
	"RESUME",
	"STOP",
}

// DefaultGateMarkers gate handoffs or state transitions when active protocols define gates.
var DefaultGateMarkers = []string{
	"READY",
	"MERGED",
	"HANDBACK",
	"PROTOCOL CHANGE",
	"TRIAGE-DECISION",
}

// DefaultReceiptMarkers default to requesting receipts.
var DefaultReceiptMarkers = []string{
	"QUESTION",
	"HV-REQUEST",
}

// DefaultRecordMarkers trigger durable record sink entries when routed to RecordSink.
var DefaultRecordMarkers = []string{
	"HANDOFF",
	"VERIFY-REQUEST",
	"VERIFY-RESULT",
	"EVIDENCE",
	"READY",
	"MERGED",
	"BLOCKED",
	"PAUSED",
	"HANDBACK",
	"PROTOCOL CHANGE",
	"ROOM-CREATED",
	"ENROLL-APPROVED",
}

// DefaultUrgentMarkers are prioritized ahead of chronological inbox traffic.
var DefaultUrgentMarkers = []string{
	"BLOCKED",
	"PAUSED",
}

// NeverRecordMarkers carry secret grants and must never be written to record logs.
var NeverRecordMarkers = []string{
	"ENROLL-GRANT",
}

// Contains reports whether marker is in list.
func Contains(list []string, marker string) bool {
	return slices.Contains(list, marker)
}

// IsControl reports whether marker is a room control marker.
func IsControl(marker string) bool {
	return Contains(ControlMarkers, marker)
}

// IsEnroll reports whether marker is an enrollment marker.
func IsEnroll(marker string) bool {
	return Contains(EnrollMarkers, marker)
}

// IsPerson reports whether marker is a person command marker.
func IsPerson(marker string) bool {
	return Contains(PersonMarkers, marker)
}

// Set builds a lookup map from a marker slice.
func Set(list []string) map[string]struct{} {
	out := make(map[string]struct{}, len(list))
	for _, m := range list {
		out[m] = struct{}{}
	}
	return out
}
