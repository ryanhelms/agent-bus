package markers

import "testing"

func TestMarkerSets(t *testing.T) {
	if !IsControl("ROOM-CREATED") || IsControl("HANDOFF") {
		t.Fatalf("unexpected IsControl results")
	}
	if !IsEnroll("ENROLL-GRANT") || IsEnroll("ACK") {
		t.Fatalf("unexpected IsEnroll results")
	}
	if !IsPerson("STOP") || IsPerson("READY") {
		t.Fatalf("unexpected IsPerson results")
	}
	if !Contains(NeverRecordMarkers, "ENROLL-GRANT") {
		t.Fatalf("ENROLL-GRANT must never be recorded")
	}
	set := Set(DefaultMarkers)
	if len(set) != 33 {
		t.Fatalf("expected 33 unique DefaultMarkers, got %d", len(set))
	}
	for _, m := range PersonMarkers {
		if _, ok := set[m]; !ok {
			t.Fatalf("person marker %q missing from DefaultMarkers", m)
		}
	}
	for _, m := range ControlMarkers {
		if _, ok := set[m]; !ok {
			t.Fatalf("control marker %q missing from DefaultMarkers", m)
		}
	}
}
