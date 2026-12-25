// Package scheduler runs a single process-local backup schedule.
package scheduler

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"time"
	_ "time/tzdata"

	"github.com/robfig/cron/v3"
)

type Schedule struct {
	cron     cron.Schedule
	zone     *time.Location
	interval time.Duration
}

// Parse accepts an optional five-field cron expression (or a leading seconds
// field) or an interval. An unconfigured schedule is represented by nil.
func Parse(expression, interval, timezone string) (*Schedule, error) {
	if expression != "" && interval != "" {
		return nil, errors.New("configure either DBRAFT_SCHEDULE_CRON or DBRAFT_SCHEDULE_INTERVAL")
	}
	if expression == "" {
		if timezone != "" {
			return nil, errors.New("DBRAFT_SCHEDULE_TIMEZONE requires DBRAFT_SCHEDULE_CRON")
		}
		if interval == "" {
			return nil, nil
		}
		duration, err := time.ParseDuration(interval)
		if err != nil || duration < time.Second {
			return nil, errors.New("DBRAFT_SCHEDULE_INTERVAL must be a Go duration of at least one second")
		}
		return &Schedule{interval: duration}, nil
	}
	fields := strings.Fields(expression)
	if (len(fields) != 5 && len(fields) != 6) || strings.ContainsAny(expression, "=@") {
		return nil, errors.New("DBRAFT_SCHEDULE_CRON requires five fields or six with leading seconds")
	}
	if timezone == "" {
		timezone = "UTC"
	}
	if timezone == "Local" {
		return nil, errors.New("DBRAFT_SCHEDULE_TIMEZONE requires an explicit IANA timezone")
	}
	zone, err := time.LoadLocation(timezone)
	if err != nil {
		return nil, fmt.Errorf("invalid DBRAFT_SCHEDULE_TIMEZONE: %w", err)
	}
	parser := cron.NewParser(cron.SecondOptional | cron.Minute | cron.Hour | cron.Dom | cron.Month | cron.Dow)
	plan, err := parser.Parse(strings.Join(fields, " "))
	if err != nil {
		return nil, fmt.Errorf("invalid DBRAFT_SCHEDULE_CRON: %w", err)
	}
	s := &Schedule{cron: plan, zone: zone}
	if now := time.Now(); s.next(now, now).IsZero() {
		return nil, errors.New("DBRAFT_SCHEDULE_CRON has no upcoming execution")
	}
	return s, nil
}

// NextSlot returns the first slot strictly after now, using started as the interval anchor.
func (s *Schedule) NextSlot(now, started time.Time) time.Time {
	if s.interval != 0 {
		elapsed := now.Sub(started)
		return started.Add(elapsed - elapsed%s.interval).Add(s.interval)
	}
	return s.cron.Next(now.In(s.zone))
}

func (s *Schedule) next(now, started time.Time) time.Time {
	return s.NextSlot(now, started)
}

// NextRuns previews future slots as if the scheduler started now.
func (s *Schedule) NextRuns(now time.Time, count int) []time.Time {
	var runs []time.Time
	next := now
	for len(runs) < count {
		next = s.next(next, now)
		if next.IsZero() {
			break
		}
		runs = append(runs, next)
	}
	return runs
}

// Run waits for the first scheduled slot, then runs callbacks serially. It
// advances to the next future slot after each callback, with no catch-up queue.
func (s *Schedule) Run(ctx context.Context, run func(time.Time)) {
	s.RunFrom(ctx, time.Now(), run)
}

// RunFrom uses the same initial anchor reported in schedule previews.
func (s *Schedule) RunFrom(ctx context.Context, started time.Time, run func(time.Time)) {
	for next := s.next(started, started); !next.IsZero() && ctx.Err() == nil; {
		timer := time.NewTimer(time.Until(next))
		select {
		case <-ctx.Done():
			timer.Stop()
			return
		case <-timer.C:
		}
		if time.Now().Before(next) {
			continue
		}
		if ctx.Err() != nil {
			return
		}
		run(next.UTC())
		next = s.next(time.Now(), started)
	}
}
