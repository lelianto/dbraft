package retention

import (
	"slices"
	"testing"
	"time"
)

// The RT tests map to the retention safety scenarios in docs/validation.md.

var safetyNow = time.Date(2026, 5, 20, 12, 0, 0, 0, time.UTC)

func daysAgo(id string, days int) Entry { return backup(id, safetyNow.AddDate(0, 0, -days)) }

func TestRT01MinimumKeepHoldsNewestVerifiedBackups(t *testing.T) {
	entries := []Entry{daysAgo("d10", 10), daysAgo("d20", 20), daysAgo("d30", 30), daysAgo("d40", 40)}
	d := Evaluate(entries, safetyNow, Policy{MaxAge: 24 * time.Hour, MinKeep: 3})
	if !slices.Equal(d.Candidates, []string{"d40"}) {
		t.Fatalf("candidates %v, want [d40]", d.Candidates)
	}
	for _, id := range []string{"d10", "d20", "d30"} {
		if !slices.Contains(reasons(d, id), "minimum") {
			t.Errorf("%s kept for %v, want minimum", id, reasons(d, id))
		}
	}
}

func TestRT02OnlyBackupsOlderThanMaximumAgeAreEligible(t *testing.T) {
	policy := Policy{MaxAge: 7 * 24 * time.Hour, MinKeep: 2}
	boundary := backup("boundary", safetyNow.Add(-policy.MaxAge))
	expired := backup("expired", safetyNow.Add(-policy.MaxAge-time.Second))
	entries := []Entry{daysAgo("d1", 1), daysAgo("d2", 2), boundary, expired}
	d := Evaluate(entries, safetyNow, policy)
	if !slices.Equal(d.Candidates, []string{"expired"}) {
		t.Fatalf("candidates %v, want [expired]", d.Candidates)
	}
	if !slices.Contains(reasons(d, "boundary"), "recent") {
		t.Fatalf("a backup exactly at the maximum age was not kept as recent: %v", reasons(d, "boundary"))
	}
}

func TestRT04UnverifiedBackupsAreNeverCandidatesOrCounted(t *testing.T) {
	unverified := Entry{Path: "unverified", Created: safetyNow.AddDate(0, 0, -90)}
	entries := []Entry{
		{Path: "new-unverified", Created: safetyNow.Add(-time.Hour)},
		daysAgo("d30", 30), daysAgo("d40", 40), daysAgo("d50", 50), unverified,
	}
	d := Evaluate(entries, safetyNow, Policy{MaxAge: 24 * time.Hour, MinKeep: 2})
	if !slices.Equal(d.Candidates, []string{"d50"}) {
		t.Fatalf("candidates %v, want [d50]", d.Candidates)
	}
	if reasons(d, "unverified") != nil || reasons(d, "new-unverified") != nil {
		t.Fatal("an unverified backup counted toward the minimum keep")
	}
}

func TestRT07IncrementalChainProtectsEveryAncestor(t *testing.T) {
	child := func(id string, days int, parent string) Entry {
		e := daysAgo(id, days)
		e.Parent = parent
		return e
	}
	policy := Policy{MaxAge: 24 * time.Hour, MinKeep: 2}
	// full <- inc1 <- inc2 is the only chain behind the two retained copies.
	entries := []Entry{
		child("inc2", 10, "inc1"), daysAgo("other", 11),
		child("inc1", 20, "full"), daysAgo("full", 30), daysAgo("lonely", 40),
	}
	d := Evaluate(entries, safetyNow, policy)
	if !slices.Equal(d.Candidates, []string{"lonely"}) {
		t.Fatalf("candidates %v, want [lonely]", d.Candidates)
	}
	for _, id := range []string{"inc1", "full"} {
		if !slices.Contains(reasons(d, id), "dependency") {
			t.Errorf("%s kept for %v, want dependency", id, reasons(d, id))
		}
	}

	t.Run("an unverified dependent still protects its base", func(t *testing.T) {
		entries := []Entry{daysAgo("a", 1), daysAgo("b", 2), daysAgo("base", 30),
			{Path: "broken", Created: safetyNow.AddDate(0, 0, -20), Parent: "base"}}
		if d := Evaluate(entries, safetyNow, policy); len(d.Candidates) != 0 {
			t.Fatalf("a base with a remaining dependent was offered: %v", d.Candidates)
		}
	})

	t.Run("the tip of an expired chain is deletable first", func(t *testing.T) {
		entries := []Entry{daysAgo("a", 1), daysAgo("b", 2), child("tip", 20, "base"), daysAgo("base", 30)}
		if d := Evaluate(entries, safetyNow, policy); !slices.Equal(d.Candidates, []string{"tip"}) {
			t.Fatalf("candidates %v, want [tip]", d.Candidates)
		}
	})

	for name, entries := range map[string][]Entry{
		"missing parent":  {daysAgo("a", 1), daysAgo("b", 2), daysAgo("old", 30), child("orphan", 20, "gone")},
		"self reference":  {daysAgo("a", 1), daysAgo("b", 2), daysAgo("old", 30), child("loop", 20, "loop")},
		"dependency loop": {daysAgo("a", 1), daysAgo("b", 2), daysAgo("old", 30), child("x", 20, "y"), child("y", 21, "x")},
		"newer parent":    {daysAgo("a", 1), daysAgo("b", 2), daysAgo("old", 30), child("early", 25, "late"), daysAgo("late", 20)},
	} {
		t.Run(name+" fails closed", func(t *testing.T) {
			if d := Evaluate(entries, safetyNow, policy); len(d.Candidates) != 0 || len(d.Kept) != 0 {
				t.Fatalf("invalid chain produced a plan: %+v", d)
			}
		})
	}
}

func TestRT08LastRecoverableBackupsAreNeverOffered(t *testing.T) {
	policy := Policy{MaxAge: 24 * time.Hour, MinKeep: 2}
	for name, entries := range map[string][]Entry{
		"only old verified copies":   {daysAgo("a", 400), daysAgo("b", 500)},
		"unverified newer copies":    {{Path: "n1", Created: safetyNow}, {Path: "n2", Created: safetyNow}, daysAgo("a", 400), daysAgo("b", 500)},
		"one verified copy":          {daysAgo("a", 400)},
		"no verified copy":           {{Path: "n1", Created: safetyNow.AddDate(-1, 0, 0)}},
		"restore-tested oldest copy": {daysAgo("a", 1), daysAgo("b", 2), daysAgo("proven", 400)},
	} {
		t.Run(name, func(t *testing.T) {
			p := policy
			p.LastRestored = "proven"
			if d := Evaluate(entries, safetyNow, p); len(d.Candidates) != 0 {
				t.Fatalf("offered %v", d.Candidates)
			}
		})
	}
}
