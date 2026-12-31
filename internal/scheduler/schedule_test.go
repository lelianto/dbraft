package scheduler

import (
	"testing"
	"time"
)

func TestScheduleNext(t *testing.T) {
	start := time.Date(2026, time.July, 1, 11, 59, 30, 0, time.UTC)
	for _, test := range []struct {
		name, cron, interval, zone string
		after                      time.Duration
		want                       time.Duration
	}{
		{name: "cron in configured timezone", cron: "0 8 * * MON-FRI", zone: "America/New_York", want: 30 * time.Second},
		{name: "cron with seconds", cron: "*/15 * * * * *", after: time.Second, want: 15 * time.Second},
		{name: "interval skips elapsed slots", interval: "10s", after: 35 * time.Second, want: 40 * time.Second},
		{name: "interval with a later anchor", interval: "10s", after: -time.Second, want: 10 * time.Second},
	} {
		t.Run(test.name, func(t *testing.T) {
			s, err := Parse(test.cron, test.interval, test.zone)
			if err != nil {
				t.Fatal(err)
			}
			if got := s.next(start.Add(test.after), start); !got.Equal(start.Add(test.want)) {
				t.Fatalf("next slot %s, want %s", got, start.Add(test.want))
			}
		})
	}
}

func TestScheduleConfiguration(t *testing.T) {
	for _, input := range [][3]string{
		{"* * * * *", "1m", ""},
		{"", "10ms", ""},
		{"", "1m", "UTC"},
		{"@every 1m", "", ""},
		{"CRON_TZ=UTC * * * * *", "", ""},
		{"0 0 31 2 *", "", ""},
		{"0 28 * * *", "", ""},
		{"0 1 * * *", "", "Not/AZone"},
	} {
		if _, err := Parse(input[0], input[1], input[2]); err == nil {
			t.Errorf("accepted invalid schedule %q", input)
		}
	}
}
