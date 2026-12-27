package scheduler

import (
	"errors"
	"fmt"
	"strconv"
	"strings"
	"time"
)

// ParsePreset resolves a named calendar pattern and validates it using the worker's cron parser.
func ParsePreset(name, at, day, timezone string) (string, *Schedule, error) {
	if name == "hourly" {
		if at != "" || day != "" {
			return "", nil, errors.New("the hourly preset runs at the top of each hour and takes no time or day")
		}
		const expression = "0 * * * *"
		schedule, err := Parse(expression, "", timezone)
		return expression, schedule, err
	}
	if name != "daily" && name != "weekdays" && name != "weekly" && name != "monthly" {
		return "", nil, errors.New("choose hourly, daily, weekdays, weekly, or monthly")
	}
	clock, err := time.Parse("15:04", at)
	if err != nil || clock.Format("15:04") != at {
		return "", nil, errors.New("enter the preset time in 24-hour HH:MM format")
	}
	if (name == "daily" || name == "weekdays") && day != "" {
		return "", nil, errors.New("the daily and weekdays presets take only a time")
	}
	monthDay, weekDay := "*", "*"
	switch name {
	case "weekdays":
		weekDay = "MON-FRI"
	case "weekly":
		weekDay = strings.ToUpper(day)
		switch weekDay {
		case "MON", "TUE", "WED", "THU", "FRI", "SAT", "SUN":
		default:
			return "", nil, errors.New("choose a weekly day from MON, TUE, WED, THU, FRI, SAT, or SUN")
		}
	case "monthly":
		value, err := strconv.Atoi(day)
		if err != nil || value < 1 || value > 31 || strconv.Itoa(value) != day {
			return "", nil, errors.New("enter a monthly day from 1 through 31")
		}
		monthDay = day
	}
	expression := fmt.Sprintf("%d %d %s * %s", clock.Minute(), clock.Hour(), monthDay, weekDay)
	schedule, err := Parse(expression, "", timezone)
	return expression, schedule, err
}
