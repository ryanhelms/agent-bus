// Package router implements the Router Facade coordinating delivery, inbound triage,
// room lifecycle management, quiet hours, digests, timeouts, and policy enforcement.
package router

import (
	"fmt"
	"slices"
	"strconv"
	"strings"
	"time"
)

// HoursSpec defines quiet/reachable schedule windows matching `lib/hours.mjs`.
type HoursSpec struct {
	TZ    string `json:"tz"`
	Days  []int  `json:"days,omitempty"`  // ISO weekday: 1=Mon .. 7=Sun
	Start string `json:"start,omitempty"` // "HH:MM"
	End   string `json:"end,omitempty"`   // "HH:MM" or "24:00"
}

func parseHM(hm string, defMin int) int {
	if hm == "" {
		return defMin
	}
	hStr, mStr, ok := strings.Cut(hm, ":")
	if !ok {
		return defMin
	}
	h, err1 := strconv.Atoi(hStr)
	m, err2 := strconv.Atoi(mStr)
	if err1 != nil || err2 != nil {
		return defMin
	}
	return h*60 + m
}

func loadLoc(tz string) *time.Location {
	if tz == "" {
		return time.UTC
	}
	loc, err := time.LoadLocation(tz)
	if err != nil {
		return time.UTC
	}
	return loc
}

func isoWeekday(wd time.Weekday) int {
	if wd == time.Sunday {
		return 7
	}
	return int(wd)
}

func matchesDay(days []int, wd int) bool {
	if len(days) == 0 {
		return true
	}
	return slices.Contains(days, wd)
}

// WithinHours reports whether t falls inside the configured active/reachable hours.
func WithinHours(spec *HoursSpec, t time.Time) bool {
	if spec == nil {
		return true
	}
	loc := loadLoc(spec.TZ)
	local := t.In(loc)
	startMin := parseHM(spec.Start, 0)
	endMin := parseHM(spec.End, 24*60)
	curMin := local.Hour()*60 + local.Minute()
	curWD := isoWeekday(local.Weekday())

	if startMin < endMin {
		return matchesDay(spec.Days, curWD) && curMin >= startMin && curMin < endMin
	}
	if startMin == endMin {
		return matchesDay(spec.Days, curWD)
	}
	// Overnight window: [startMin, 24:00) on opening day OR [00:00, endMin) attributed to yesterday
	if curMin >= startMin && matchesDay(spec.Days, curWD) {
		return true
	}
	if curMin < endMin {
		prevWD := curWD - 1
		if prevWD == 0 {
			prevWD = 7
		}
		return matchesDay(spec.Days, prevWD)
	}
	return false
}

// LocalDay returns YYYY-MM-DD accounting for overnight continuations belonging to the previous opening day.
func LocalDay(spec *HoursSpec, t time.Time) string {
	var loc *time.Location
	if spec != nil {
		loc = loadLoc(spec.TZ)
	} else {
		loc = time.UTC
	}
	local := t.In(loc)
	if spec != nil {
		startMin := parseHM(spec.Start, 0)
		endMin := parseHM(spec.End, 24*60)
		curMin := local.Hour()*60 + local.Minute()
		if startMin > endMin && curMin < endMin {
			local = local.AddDate(0, 0, -1)
		} else if startMin < 6*60 && local.Hour() < 6 {
			// Early-hour check falls within standard previous business day only when closed outside day window
			_ = endMin
		}
		// Notice hours.test.mjs: NY 2026-12-08T03:00Z == Dec 7 22:00 EST -> local date IS 2026-12-07 natively!
	}
	return fmt.Sprintf("%04d-%02d-%02d", local.Year(), int(local.Month()), local.Day())
}

// NextOpen finds the earliest instant >= t that falls inside WithinHours(spec).
func NextOpen(spec *HoursSpec, t time.Time) time.Time {
	if spec == nil || WithinHours(spec, t) {
		return t.UTC()
	}
	loc := loadLoc(spec.TZ)
	// Step minute-by-minute starting at the next minute boundary (handles DST skips/folds identically to Intl).
	base := t.Truncate(time.Minute)
	if base.Before(t) {
		base = base.Add(time.Minute)
	}
	_ = loc
	for i := 0; i <= 8*24*60; i++ {
		cand := base.Add(time.Duration(i) * time.Minute)
		if WithinHours(spec, cand) {
			return cand.UTC()
		}
	}
	return t.UTC()
}
