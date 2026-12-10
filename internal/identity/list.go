package identity

import (
	"context"
	"path/filepath"
	"sort"
	"time"
)

// ListOptions parameterizes ListSessions.
type ListOptions struct {
	Root     string
	Repo     string
	Host     string
	Active   bool
	Metadata map[string]string
	Now      func() int64
}

// ListSessions enumerates cryptographically verified directory sessions matching opts.
func ListSessions(ctx context.Context, dir Directory, opts ListOptions) ([]SessionListEntry, error) {
	if dir == nil {
		dir = NewFileDirectory(filepath.Join(opts.Root, "identity", "directory"))
	}
	rows, err := loadVerifiedRows(ctx, dir)
	if err != nil {
		return nil, err
	}
	nowFn := opts.Now
	if nowFn == nil {
		nowFn = func() int64 { return time.Now().UnixMilli() }
	}
	nowMs := nowFn()
	normHost := ""
	if opts.Host != "" {
		normHost = NormalizedHost(opts.Host)
	}

	seen := map[string]struct{}{}
	out := make([]SessionListEntry, 0, len(rows))
	for _, row := range rows {
		if _, dup := seen[row.Data.ID]; dup {
			continue
		}
		seen[row.Data.ID] = struct{}{}

		if opts.Repo != "" {
			if row.Data.Repository == nil || *row.Data.Repository != opts.Repo {
				continue
			}
		}
		if normHost != "" && NormalizedHost(row.Data.Host) != normHost {
			continue
		}
		leaseActive := row.Data.Lease.Until > nowMs
		if opts.Active && !leaseActive {
			continue
		}
		if len(opts.Metadata) > 0 {
			match := true
			for k, want := range opts.Metadata {
				if row.Data.Metadata == nil || row.Data.Metadata[k] != want {
					match = false
					break
				}
			}
			if !match {
				continue
			}
		}
		var princPtr *string
		if row.Cert.Principal != nil && *row.Cert.Principal != "" {
			p := *row.Cert.Principal
			princPtr = &p
		}
		leaseUntil := ""
		if row.Data.Lease.Until > 0 {
			leaseUntil = time.UnixMilli(row.Data.Lease.Until).UTC().Format("2006-01-02T15:04:05.000Z")
		}
		meta := row.Data.Metadata
		if meta == nil {
			meta = map[string]string{}
		}
		out = append(out, SessionListEntry{
			Address:     row.Data.Address,
			Alias:       row.Data.Alias,
			Host:        row.Data.Host,
			Repository:  row.Data.Repository,
			Mailbox:     row.Data.Mailbox,
			Principal:   princPtr,
			LeaseActive: leaseActive,
			LeaseUntil:  leaseUntil,
			Metadata:    meta,
		})
	}
	sort.Slice(out, func(i, j int) bool {
		return out[i].Address < out[j].Address
	})
	return out, nil
}

// VisibleSessions lists all verified sessions from this session's Directory.
func (s *Session) VisibleSessions(ctx context.Context) ([]SessionListEntry, error) {
	if s == nil {
		return nil, nil
	}
	return ListSessions(ctx, s.dir, ListOptions{Root: s.root, Now: s.now})
}

// PublicIdentity builds the public summary object returned by `identity ensure|status|rename|join|takeover`.
func PublicIdentity(s *Session) map[string]any {
	if s == nil {
		return nil
	}
	online := s.dir != nil && s.dir.Type() == "nats"
	var leaseUntil any = nil
	if s.LeaseUntil > 0 {
		leaseUntil = time.UnixMilli(s.LeaseUntil).UTC().Format("2006-01-02T15:04:05.000Z")
	}
	meta := s.Metadata
	if meta == nil {
		meta = map[string]string{}
	}
	return map[string]any{
		"agent":            s.Principal,
		"principal":        s.Principal,
		"address":          s.Address,
		"alias":            s.Alias,
		"mailbox":          s.Mailbox,
		"session":          s.ID,
		"device":           s.Device,
		"host":             s.Host,
		"repository":       s.Repository,
		"source":           s.Source,
		"collision_policy": s.CollisionPolicy,
		"writable":         s.Writable,
		"online":           online,
		"lease_until":      leaseUntil,
		"metadata":         meta,
	}
}
