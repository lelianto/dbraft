// Package retention decides which verified backups a policy may delete.
package retention

import (
	"cmp"
	"fmt"
	"slices"
	"time"
)

type Entry struct {
	Path     string
	Created  time.Time
	Verified bool
}

// Tiers are Grandfather-Father-Son keep counts. Each tier keeps the newest
// verified backup in each of its most recent calendar periods that contain
// one, so a pause in backups does not use up the count.
type Tiers struct {
	Daily, Weekly, Monthly, Yearly int
	// Zone sets the calendar boundaries. It is required when a tier is set.
	Zone *time.Location
}

func (t Tiers) enabled() bool { return t.Daily|t.Weekly|t.Monthly|t.Yearly != 0 }

func (t Tiers) valid() bool {
	return min(t.Daily, t.Weekly, t.Monthly, t.Yearly) >= 0 && (!t.enabled() || t.Zone != nil)
}

type Policy struct {
	MaxAge  time.Duration
	MinKeep int
	Tiers   Tiers
	// LastRestored is the backup ID from the latest successful restore drill.
	LastRestored string
}

// Kept is a verified backup the policy retains, with every rule that protects it.
type Kept struct {
	Entry
	Reasons []string
}

// Decision covers every verified entry, newest first. It is empty when the
// policy or inventory is invalid.
type Decision struct {
	Candidates []string
	Kept       []Kept
}

// Plan returns candidates only. No deletion is performed.
// Keep at least minKeep verified backups, plus all recent or unverified entries.
func Plan(entries []Entry, now time.Time, maxAge time.Duration, minKeep int) []string {
	return Evaluate(entries, now, Policy{MaxAge: maxAge, MinKeep: minKeep}).Candidates
}

// Evaluate applies the policy without deleting anything. A verified backup is a
// candidate only when it is outside the minimum keep set, older than the
// maximum age, and not held by a tier. Tiers can only add protection.
func Evaluate(entries []Entry, now time.Time, policy Policy) Decision {
	if policy.MaxAge <= 0 || policy.MinKeep < 2 || !policy.Tiers.valid() {
		return Decision{}
	}
	seen := make(map[string]bool, len(entries))
	items := make([]Entry, 0, len(entries))
	for _, e := range entries {
		if e.Path == "" || seen[e.Path] || e.Created.IsZero() || e.Created.After(now) {
			return Decision{}
		}
		seen[e.Path] = true
		if e.Verified {
			items = append(items, e)
		}
	}
	slices.SortFunc(items, func(a, b Entry) int {
		return cmp.Or(b.Created.Compare(a.Created), cmp.Compare(a.Path, b.Path))
	})

	type tier struct {
		name   string
		count  int
		period func(time.Time) string
		last   string
	}
	tiers := []*tier{
		{name: "daily", count: policy.Tiers.Daily, period: func(t time.Time) string { return t.Format("2006-01-02") }},
		{name: "weekly", count: policy.Tiers.Weekly, period: func(t time.Time) string {
			year, week := t.ISOWeek()
			return fmt.Sprintf("%d-W%d", year, week)
		}},
		{name: "monthly", count: policy.Tiers.Monthly, period: func(t time.Time) string { return t.Format("2006-01") }},
		{name: "yearly", count: policy.Tiers.Yearly, period: func(t time.Time) string { return t.Format("2006") }},
	}

	var decision Decision
	for i, e := range items {
		var reasons []string
		if i < policy.MinKeep {
			reasons = append(reasons, "minimum")
		}
		if now.Sub(e.Created) <= policy.MaxAge {
			reasons = append(reasons, "recent")
		}
		if e.Path == policy.LastRestored {
			reasons = append(reasons, "restore-tested")
		}
		for _, t := range tiers {
			if t.count == 0 {
				continue
			}
			// Entries are newest first, so the first one in a period is its newest.
			if period := t.period(e.Created.In(policy.Tiers.Zone)); period != t.last {
				t.last = period
				t.count--
				reasons = append(reasons, t.name)
			}
		}
		if len(reasons) == 0 {
			decision.Candidates = append(decision.Candidates, e.Path)
		} else {
			decision.Kept = append(decision.Kept, Kept{e, reasons})
		}
	}
	return decision
}
