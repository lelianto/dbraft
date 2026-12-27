package cli

import (
	"encoding/json"
	"errors"
	"flag"
	"io"
	"time"

	"github.com/lelianto/dbraft/internal/config"
	"github.com/lelianto/dbraft/internal/scheduler"
)

func checkSchedule(args []string, out io.Writer) error {
	flags := flag.NewFlagSet("check-schedule", flag.ContinueOnError)
	cron := flags.String("cron", "", "five- or six-field cron expression")
	interval := flags.String("interval", "", "Go duration between backups")
	zone := flags.String("timezone", "", "IANA timezone for cron")
	preset := flags.String("preset", "", "hourly, daily, weekdays, weekly, or monthly")
	at := flags.String("at", "", "preset time in 24-hour HH:MM format")
	day := flags.String("day", "", "weekly day (MON-SUN) or monthly date (1-31)")
	preview := flags.Bool("preview", false, "print the effective schedule and next three runs as JSON")
	if err := flags.Parse(args); err != nil {
		return err
	}
	if flags.NArg() != 0 || (*cron == "" && *interval == "" && *preset == "") {
		return errors.New("check-schedule requires a cron expression, interval, or preset")
	}
	expression, schedule, err := parseWorkerSchedule(*cron, *interval, *zone, *preset, *at, *day)
	if err != nil || (!*preview && *preset == "") {
		return err
	}
	if *interval != "" {
		expression = *interval
	} else if *zone == "" {
		*zone = "UTC"
	}
	return json.NewEncoder(out).Encode(struct {
		Expression string      `json:"expression"`
		Timezone   string      `json:"timezone,omitempty"`
		NextRuns   []time.Time `json:"nextRuns"`
	}{expression, *zone, schedule.NextRuns(time.Now().UTC(), 3)})
}

func workerSchedule() (*scheduler.Schedule, error) {
	_, schedule, err := parseWorkerSchedule(config.Env("SCHEDULE_CRON"), config.Env("SCHEDULE_INTERVAL"),
		config.Env("SCHEDULE_TIMEZONE"), config.Env("SCHEDULE_PRESET"), config.Env("SCHEDULE_AT"), config.Env("SCHEDULE_DAY"))
	return schedule, err
}

func parseWorkerSchedule(cron, interval, zone, preset, at, day string) (string, *scheduler.Schedule, error) {
	if preset != "" {
		if cron != "" || interval != "" {
			return "", nil, errors.New("choose a preset or a custom cron expression or interval")
		}
		return scheduler.ParsePreset(preset, at, day, zone)
	}
	if at != "" || day != "" {
		return "", nil, errors.New("schedule time and day require a preset")
	}
	schedule, err := scheduler.Parse(cron, interval, zone)
	return cron, schedule, err
}
