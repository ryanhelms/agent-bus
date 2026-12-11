package spi

import (
	"fmt"
	"regexp"
	"strconv"
	"strings"
)

// Semver represents a parsed semantic version with optional pre-release identifiers.
type Semver struct {
	Major int
	Minor int
	Patch int
	Pre   []string
}

var semverRe = regexp.MustCompile(`^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$`)
var digitsRe = regexp.MustCompile(`^\d+$`)

// ParseSemver parses a SemVer 2.0.0 string into a Semver struct.
func ParseSemver(raw string) (Semver, bool) {
	m := semverRe.FindStringSubmatch(strings.TrimSpace(raw))
	if len(m) == 0 {
		return Semver{}, false
	}
	maj, err1 := strconv.Atoi(m[1])
	min, err2 := strconv.Atoi(m[2])
	pat, err3 := strconv.Atoi(m[3])
	if err1 != nil || err2 != nil || err3 != nil {
		return Semver{}, false
	}
	var pre []string
	if m[4] != "" {
		pre = strings.Split(m[4], ".")
	}
	return Semver{Major: maj, Minor: min, Patch: pat, Pre: pre}, true
}

// CompareSemver returns -1, 0, or +1 per SemVer 2.0.0 precedence.
func CompareSemver(a, b Semver) int {
	if a.Major != b.Major {
		if a.Major < b.Major {
			return -1
		}
		return 1
	}
	if a.Minor != b.Minor {
		if a.Minor < b.Minor {
			return -1
		}
		return 1
	}
	if a.Patch != b.Patch {
		if a.Patch < b.Patch {
			return -1
		}
		return 1
	}
	if len(a.Pre) == 0 && len(b.Pre) == 0 {
		return 0
	}
	if len(a.Pre) == 0 {
		return 1
	}
	if len(b.Pre) == 0 {
		return -1
	}
	n := len(a.Pre)
	if len(b.Pre) > n {
		n = len(b.Pre)
	}
	for i := 0; i < n; i++ {
		if i >= len(a.Pre) {
			return -1
		}
		if i >= len(b.Pre) {
			return 1
		}
		if a.Pre[i] == b.Pre[i] {
			continue
		}
		aNum := digitsRe.MatchString(a.Pre[i])
		bNum := digitsRe.MatchString(b.Pre[i])
		if aNum && bNum {
			av, _ := strconv.Atoi(a.Pre[i])
			bv, _ := strconv.Atoi(b.Pre[i])
			if av < bv {
				return -1
			}
			return 1
		}
		if aNum {
			return -1
		}
		if bNum {
			return 1
		}
		if a.Pre[i] < b.Pre[i] {
			return -1
		}
		return 1
	}
	return 0
}

// DefaultContractVersion derives the default SemVer from a contract channel ID.
func DefaultContractVersion(contractID string) string {
	idx := strings.LastIndex(contractID, "@")
	if idx < 0 {
		return "1.0.0"
	}
	epoch := contractID[idx+1:]
	if strings.HasPrefix(epoch, "0.") {
		return epoch + ".0"
	}
	return epoch + ".0.0"
}

// MatchesContractEpoch checks whether a SemVer matches the contract's @epoch channel.
func MatchesContractEpoch(contractID string, sv Semver) bool {
	idx := strings.LastIndex(contractID, "@")
	if idx < 0 {
		return false
	}
	epoch := contractID[idx+1:]
	if strings.HasPrefix(epoch, "0.") {
		minor, err := strconv.Atoi(strings.TrimPrefix(epoch, "0."))
		return err == nil && sv.Major == 0 && sv.Minor == minor
	}
	major, err := strconv.Atoi(epoch)
	return err == nil && sv.Major == major
}

var rangeTokRe = regexp.MustCompile(`^(<=|>=|<|>|=|\^|~)?(.+)$`)

// SatisfiesRange evaluates whether version satisfies a SemVer range (`^`, `~`, comparators, `||`, `*`).
func SatisfiesRange(version, rng string) bool {
	if rng == "" || rng == "*" {
		return true
	}
	sv, ok := ParseSemver(version)
	if !ok {
		return false
	}
	for _, branch := range strings.Split(rng, "||") {
		tokens := strings.Fields(branch)
		if len(tokens) == 0 {
			continue
		}
		branchOK := true
		preMatch := false
		for _, tok := range tokens {
			if tok == "*" || tok == "x" || tok == "X" {
				continue
			}
			m := rangeTokRe.FindStringSubmatch(tok)
			if len(m) == 0 {
				branchOK = false
				break
			}
			op := m[1]
			if op == "" {
				op = "="
			}
			tv, tokOK := ParseSemver(m[2])
			if !tokOK {
				branchOK = false
				break
			}
			if len(tv.Pre) > 0 && tv.Major == sv.Major && tv.Minor == sv.Minor && tv.Patch == sv.Patch {
				preMatch = true
			}
			switch op {
			case "^":
				var upper Semver
				if tv.Major > 0 {
					upper = Semver{Major: tv.Major + 1}
				} else if tv.Minor > 0 {
					upper = Semver{Major: 0, Minor: tv.Minor + 1}
				} else {
					upper = Semver{Major: 0, Minor: 0, Patch: tv.Patch + 1}
				}
				if CompareSemver(sv, tv) < 0 || CompareSemver(sv, upper) >= 0 {
					branchOK = false
				}
			case "~":
				upper := Semver{Major: tv.Major, Minor: tv.Minor + 1}
				if CompareSemver(sv, tv) < 0 || CompareSemver(sv, upper) >= 0 {
					branchOK = false
				}
			case "=":
				if CompareSemver(sv, tv) != 0 {
					branchOK = false
				}
			case ">":
				if CompareSemver(sv, tv) <= 0 {
					branchOK = false
				}
			case ">=":
				if CompareSemver(sv, tv) < 0 {
					branchOK = false
				}
			case "<":
				if CompareSemver(sv, tv) >= 0 {
					branchOK = false
				}
			case "<=":
				if CompareSemver(sv, tv) > 0 {
					branchOK = false
				}
			default:
				branchOK = false
			}
			if !branchOK {
				break
			}
		}
		if branchOK && (len(sv.Pre) == 0 || preMatch) {
			return true
		}
	}
	return false
}

// ContractBindEnvVar returns HARNESS_SPI_BIND_<NAME>_V<EPOCH> matching harness-spi.
func ContractBindEnvVar(contractID string) string {
	idx := strings.LastIndex(contractID, "@")
	if idx < 0 {
		return ""
	}
	base := contractID[:idx]
	epoch := strings.ReplaceAll(contractID[idx+1:], ".", "_")
	var b strings.Builder
	prevUnderscore := false
	for _, r := range strings.ToUpper(base) {
		isAlnum := (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9')
		if isAlnum {
			b.WriteRune(r)
			prevUnderscore = false
		} else if !prevUnderscore && b.Len() > 0 {
			b.WriteByte('_')
			prevUnderscore = true
		}
	}
	norm := strings.Trim(b.String(), "_")
	return fmt.Sprintf("HARNESS_SPI_BIND_%s_V%s", norm, epoch)
}
