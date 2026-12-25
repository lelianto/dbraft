package retention

import (
	"slices"
	"testing"
	"time"
)

func zone(t *testing.T, name string) *time.Location {
	t.Helper()
	loc, err := time.LoadLocation(name)
	if err != nil {
		t.Fatal(err)
	}
	return loc
}

func backup(id string, at time.Time) Entry { return Entry{Path: id, Created: at, Verified: true} }

func reasons(d Decision, id string) []string {
	for _, kept := range d.Kept {
		if kept.Path == id {
			return kept.Reasons
		}
	}
	return nil
}

func TestEvaluateKeepsNewestBackupInEachTierBucket(t *testing.T) {
	now := time.Date(2026, 6, 30, 12, 0, 0, 0, time.UTC)
	var entries []Entry
	// Two backups a day for three years.
	for day := range 3 * 365 {
		at := now.AddDate(0, 0, -day)
		entries = append(entries, backup(at.Format("2006-01-02")+"-am", at.Add(-6*time.Hour)), backup(at.Format("2006-01-02")+"-pm", at))
	}
	d := Evaluate(entries, now, Policy{MaxAge: 24 * time.Hour, MinKeep: 2, Tiers: Tiers{Daily: 7, Weekly: 4, Monthly: 12, Yearly: 3, Zone: time.UTC}})

	for id, want := range map[string]string{
		"2026-06-24-pm": "daily",
		"2026-06-14-pm": "weekly",
		"2026-02-28-pm": "monthly",
		"2025-07-31-pm": "monthly",
		"2024-12-31-pm": "yearly",
	} {
		if got := reasons(d, id); !slices.Contains(got, want) {
			t.Errorf("%s kept for %v, want %s", id, got, want)
		}
	}
	for _, id := range []string{"2026-06-24-am", "2026-06-23-pm", "2025-06-30-pm", "2026-02-27-pm", "2024-12-30-pm"} {
		if !slices.Contains(d.Candidates, id) {
			t.Errorf("%s should be a candidate, kept for %v", id, reasons(d, id))
		}
	}
	if len(d.Candidates)+len(d.Kept) != len(entries) {
		t.Fatalf("%d candidates and %d kept do not cover %d entries", len(d.Candidates), len(d.Kept), len(entries))
	}
}

func TestEvaluateTiersOnlyAddProtection(t *testing.T) {
	now := time.Date(2026, 3, 1, 0, 0, 0, 0, time.UTC)
	var entries []Entry
	for day := range 400 {
		at := now.AddDate(0, 0, -day)
		entries = append(entries, backup(at.Format("2006-01-02"), at))
	}
	plain := Evaluate(entries, now, Policy{MaxAge: 30 * 24 * time.Hour, MinKeep: 5})
	tiered := Evaluate(entries, now, Policy{MaxAge: 30 * 24 * time.Hour, MinKeep: 5, Tiers: Tiers{Monthly: 6, Zone: time.UTC}})
	if len(tiered.Candidates) >= len(plain.Candidates) {
		t.Fatalf("tiers kept nothing extra: %d vs %d", len(tiered.Candidates), len(plain.Candidates))
	}
	for _, id := range tiered.Candidates {
		if !slices.Contains(plain.Candidates, id) {
			t.Fatalf("%s became deletable by adding a tier", id)
		}
	}
	if !slices.Equal(plain.Candidates, Plan(entries, now, 30*24*time.Hour, 5)) {
		t.Fatal("Plan and Evaluate disagree without tiers")
	}
}

func TestEvaluateUsesPolicyTimezoneForBuckets(t *testing.T) {
	now := time.Date(2026, 5, 20, 0, 0, 0, 0, time.UTC)
	entries := []Entry{
		backup("new-1", now.Add(-time.Hour)), backup("new-2", now.Add(-2*time.Hour)),
		// 18:00 UTC on 31 January is already 1 February in Jakarta.
		backup("late", time.Date(2026, 1, 31, 18, 0, 0, 0, time.UTC)),
		backup("early", time.Date(2026, 1, 31, 16, 0, 0, 0, time.UTC)),
	}
	policy := Policy{MaxAge: 24 * time.Hour, MinKeep: 2, Tiers: Tiers{Monthly: 12, Zone: time.UTC}}
	if d := Evaluate(entries, now, policy); !slices.Equal(d.Candidates, []string{"early"}) {
		t.Fatalf("UTC candidates %v", d.Candidates)
	}
	policy.Tiers.Zone = zone(t, "Asia/Jakarta")
	if d := Evaluate(entries, now, policy); len(d.Candidates) != 0 {
		t.Fatalf("Jakarta candidates %v", d.Candidates)
	}
}

func TestEvaluateCalendarEdges(t *testing.T) {
	newYork := zone(t, "America/New_York")
	for _, tc := range []struct {
		name  string
		tiers Tiers
		times []time.Time // Newest first.
		want  []string    // Letters a, b, c for times.
	}{
		{"23-hour spring day is one bucket", Tiers{Daily: 9, Zone: newYork}, []time.Time{
			time.Date(2026, 3, 8, 23, 30, 0, 0, newYork), time.Date(2026, 3, 8, 0, 30, 0, 0, newYork),
			time.Date(2026, 3, 7, 23, 30, 0, 0, newYork)}, []string{"b"}},
		{"25-hour autumn day is one bucket", Tiers{Daily: 9, Zone: newYork}, []time.Time{
			time.Date(2025, 11, 2, 23, 30, 0, 0, newYork), time.Date(2025, 11, 2, 0, 30, 0, 0, newYork),
			time.Date(2025, 11, 1, 23, 30, 0, 0, newYork)}, []string{"b"}},
		{"leap day belongs to February", Tiers{Monthly: 9, Zone: time.UTC}, []time.Time{
			time.Date(2024, 3, 1, 0, 0, 0, 0, time.UTC), time.Date(2024, 2, 29, 23, 59, 59, 0, time.UTC),
			time.Date(2024, 2, 28, 0, 0, 0, 0, time.UTC)}, []string{"c"}},
		{"ISO week spans the new year", Tiers{Weekly: 9, Zone: time.UTC}, []time.Time{
			time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC), time.Date(2025, 12, 29, 0, 0, 0, 0, time.UTC),
			time.Date(2025, 12, 28, 0, 0, 0, 0, time.UTC)}, []string{"b"}},
		{"same month in different years is separate", Tiers{Monthly: 9, Zone: time.UTC}, []time.Time{
			time.Date(2026, 1, 5, 0, 0, 0, 0, time.UTC), time.Date(2025, 1, 5, 0, 0, 0, 0, time.UTC),
			time.Date(2024, 1, 5, 0, 0, 0, 0, time.UTC)}, nil},
		{"gaps do not consume the count", Tiers{Yearly: 3, Zone: time.UTC}, []time.Time{
			time.Date(2025, 1, 5, 0, 0, 0, 0, time.UTC), time.Date(2015, 1, 5, 0, 0, 0, 0, time.UTC),
			time.Date(2014, 1, 5, 0, 0, 0, 0, time.UTC)}, []string{"c"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			now := time.Date(2026, 5, 20, 0, 0, 0, 0, time.UTC)
			var entries []Entry
			for i, at := range tc.times {
				entries = append(entries, backup(string(rune('a'+i)), at))
			}
			// Two newer copies satisfy the floor. They share one bucket in every tier.
			entries = append(entries, backup("floor-1", now.Add(-time.Hour)), backup("floor-2", now.Add(-2*time.Hour)))
			d := Evaluate(entries, now, Policy{MaxAge: 24 * time.Hour, MinKeep: 2, Tiers: tc.tiers})
			if !slices.Equal(d.Candidates, tc.want) {
				t.Fatalf("candidates %v, want %v", d.Candidates, tc.want)
			}
		})
	}
}

func TestEvaluateNeverOffersUnsafeDeletions(t *testing.T) {
	now := time.Date(2026, 5, 20, 0, 0, 0, 0, time.UTC)
	old := now.AddDate(-2, 0, 0)
	tiers := Tiers{Daily: 1, Zone: time.UTC}
	policy := Policy{MaxAge: 24 * time.Hour, MinKeep: 2, Tiers: tiers}

	d := Evaluate([]Entry{backup("a", old), backup("b", old.Add(-time.Hour)), {Path: "broken", Created: now, Verified: false}}, now, policy)
	if len(d.Candidates) != 0 {
		t.Fatalf("the last recoverable copies were offered: %v", d.Candidates)
	}
	if reasons(d, "broken") != nil {
		t.Fatal("an unverified backup was counted as a retained copy")
	}
	// An unverified backup must not take a tier slot from a verified one.
	d = Evaluate([]Entry{backup("a", old.Add(3*time.Hour)), backup("b", old.Add(2*time.Hour)), {Path: "broken", Created: old.Add(4 * time.Hour)}}, now, policy)
	if !slices.Contains(reasons(d, "a"), "daily") {
		t.Fatalf("verified backup lost its tier: %v", d.Kept)
	}

	valid := []Entry{backup("a", old), backup("b", old.Add(-time.Hour)), backup("c", old.Add(-2*time.Hour))}
	if d := Evaluate(valid, now, policy); !slices.Equal(d.Candidates, []string{"c"}) {
		t.Fatalf("control case candidates %v", d.Candidates)
	}
	for name, tc := range map[string]struct {
		entries []Entry
		policy  Policy
	}{
		"future timestamp":  {append(slices.Clone(valid), backup("d", now.Add(time.Hour))), policy},
		"zero timestamp":    {append(slices.Clone(valid), backup("d", time.Time{})), policy},
		"duplicate path":    {append(slices.Clone(valid), backup("c", old)), policy},
		"floor below two":   {valid, Policy{MaxAge: policy.MaxAge, MinKeep: 1, Tiers: tiers}},
		"no maximum age":    {valid, Policy{MinKeep: 2, Tiers: tiers}},
		"negative tier":     {valid, Policy{MaxAge: policy.MaxAge, MinKeep: 2, Tiers: Tiers{Daily: 1, Weekly: -1, Zone: time.UTC}}},
		"tier without zone": {valid, Policy{MaxAge: policy.MaxAge, MinKeep: 2, Tiers: Tiers{Daily: 1}}},
	} {
		if d := Evaluate(tc.entries, now, tc.policy); len(d.Candidates) != 0 {
			t.Errorf("%s offered %v", name, d.Candidates)
		}
	}
}

func TestEvaluateIsDeterministicForEqualTimestamps(t *testing.T) {
	now := time.Date(2026, 5, 20, 0, 0, 0, 0, time.UTC)
	old := now.AddDate(0, -2, 0)
	entries := []Entry{backup("d", old), backup("b", old), backup("c", old), backup("a", old)}
	policy := Policy{MaxAge: 24 * time.Hour, MinKeep: 2, Tiers: Tiers{Monthly: 1, Zone: time.UTC}}
	want := Evaluate(entries, now, policy).Candidates
	slices.Reverse(entries)
	if got := Evaluate(entries, now, policy).Candidates; !slices.Equal(got, want) || !slices.Equal(got, []string{"c", "d"}) {
		t.Fatalf("order changed the plan: %v then %v", want, got)
	}
}
