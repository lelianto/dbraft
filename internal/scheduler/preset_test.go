package scheduler

import (
	"testing"
	"time"
)

func TestPresetExpansion(t *testing.T) {
	for _, test := range []struct{ name, at, day, want string }{
		{"hourly", "", "", "0 * * * *"},
		{"daily", "02:30", "", "30 2 * * *"},
		{"weekdays", "08:00", "", "0 8 * * MON-FRI"},
		{"weekly", "13:45", "sun", "45 13 * * SUN"},
		{"monthly", "00:15", "31", "15 0 31 * *"},
	} {
		t.Run(test.name, func(t *testing.T) {
			got, schedule, err := ParsePreset(test.name, test.at, test.day, "Asia/Jakarta")
			if err != nil || got != test.want || schedule == nil {
				t.Fatalf("got %q, %v, %v; want %q and a schedule", got, schedule, err, test.want)
			}
		})
	}
}

func TestPresetRejectsAmbiguousInput(t *testing.T) {
	for _, input := range [][4]string{
		{"yearly", "02:00", "", "UTC"},
		{"hourly", "02:00", "", "UTC"},
		{"hourly", "", "Monday", "UTC"},
		{"daily", "", "", "UTC"},
		{"daily", "2:00", "", "UTC"},
		{"daily", "12:00 AM", "", "UTC"},
		{"daily", "24:00", "", "UTC"},
		{"weekdays", "02:00", "SUN", "UTC"},
		{"weekly", "02:00", "MON-FRI", "UTC"},
		{"monthly", "02:00", "32", "UTC"},
		{"monthly", "02:00", "", "UTC"},
		{"hourly", "", "", "Local"},
		{"hourly", "", "", "Not/AZone"},
	} {
		if _, _, err := ParsePreset(input[0], input[1], input[2], input[3]); err == nil {
			t.Errorf("accepted invalid preset %q", input)
		}
	}
}

func TestPresetNextRunsAcrossDSTAndMissedSlots(t *testing.T) {
	for _, test := range []struct{ title, at, after, want string }{
		{"skip nonexistent spring time", "02:30", "2026-03-08T06:55:00Z", "2026-03-09T02:30:00-04:00"},
		{"first fall occurrence", "01:30", "2026-11-01T04:55:00Z", "2026-11-01T01:30:00-04:00"},
		{"second fall occurrence", "01:30", "2026-11-01T05:30:00Z", "2026-11-01T01:30:00-05:00"},
		{"skip past slots after downtime", "01:30", "2026-11-03T15:00:00Z", "2026-11-04T01:30:00-05:00"},
	} {
		t.Run(test.title, func(t *testing.T) {
			after, err := time.Parse(time.RFC3339, test.after)
			if err != nil {
				t.Fatal(err)
			}
			_, schedule, err := ParsePreset("daily", test.at, "", "America/New_York")
			if err != nil {
				t.Fatal(err)
			}
			if got := schedule.next(after, after).Format(time.RFC3339); got != test.want {
				t.Fatalf("got %s, want %s", got, test.want)
			}
		})
	}
}
