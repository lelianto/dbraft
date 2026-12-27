package worker

import (
	"cmp"
	"context"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"time"

	"github.com/lelianto/dbraft/internal/scheduler"
)

const calendarPageSize = 25
const slotLayout = "20060102T150405Z"

type activeSchedule struct {
	plan    *scheduler.Schedule
	started time.Time
}

// RunSchedule starts after upload reconciliation and shares its interval anchor with the calendar.
func (w *Worker) RunSchedule(plan *scheduler.Schedule) {
	active := &activeSchedule{plan, time.Now().UTC()}
	w.schedule.Store(active)
	defer w.schedule.Store(nil)
	plan.RunFrom(w.context, active.started, w.RunScheduled)
}

type calendarCursor struct {
	at time.Time
	id string
}

type calendarDays struct {
	first string
	last  string
	zone  *time.Location
}

func (d *calendarDays) contains(at time.Time) bool {
	if d == nil {
		return true
	}
	date := at.In(d.zone).Format(time.DateOnly)
	return date >= d.first && date <= d.last
}

type calendarEvent struct {
	ID       string
	At       time.Time
	Status   string
	Recorded bool
}

type calendarPage struct {
	Items []calendarEvent `json:"items"`
	More  bool            `json:"more"`
}

func calendarOrder(a, b calendarEvent) int {
	if order := a.At.Compare(b.At); order != 0 {
		return order
	}
	return cmp.Compare(a.ID, b.ID)
}

func (w *Worker) serveCalendar(ctx context.Context, rw http.ResponseWriter, query url.Values) {
	from, startErr := time.Parse(time.RFC3339Nano, query.Get("from"))
	to, endErr := time.Parse(time.RFC3339Nano, query.Get("to"))
	var days *calendarDays
	if query.Has("first") || query.Has("last") || query.Has("timezone") {
		first, last, timezone := query.Get("first"), query.Get("last"), query.Get("timezone")
		firstDay, firstErr := time.Parse(time.DateOnly, first)
		lastDay, lastErr := time.Parse(time.DateOnly, last)
		if timezone == "" || timezone == "Local" || len(timezone) > 100 || firstErr != nil || lastErr != nil ||
			lastDay.Before(firstDay) || lastDay.Sub(firstDay) > 30*24*time.Hour {
			managementJSON(rw, http.StatusBadRequest, map[string]string{"error": "Invalid local calendar range"})
			return
		}
		zone, err := time.LoadLocation(timezone)
		if err != nil {
			managementJSON(rw, http.StatusBadRequest, map[string]string{"error": "Invalid calendar timezone"})
			return
		}
		days = &calendarDays{first, last, zone}
	}
	var after calendarCursor
	if query.Has("after") || query.Has("afterId") {
		at, err := time.Parse(time.RFC3339Nano, query.Get("after"))
		id := query.Get("afterId")
		if err != nil || !idPattern.MatchString(id) || at.Before(from) || !at.Before(to) || !days.contains(at) {
			managementJSON(rw, http.StatusBadRequest, map[string]string{"error": "Invalid calendar cursor"})
			return
		}
		after = calendarCursor{at, id}
	}
	if startErr != nil || endErr != nil || !from.Before(to) || to.Sub(from) > 32*24*time.Hour {
		managementJSON(rw, http.StatusBadRequest, map[string]string{"error": "Invalid calendar range"})
		return
	}
	result, err := w.calendarRuns(ctx, from, to, time.Now().UTC(), after, days)
	if err != nil {
		managementJSON(rw, http.StatusServiceUnavailable, map[string]string{"error": "Calendar history unavailable"})
		return
	}
	managementJSON(rw, http.StatusOK, result)
}

func (w *Worker) calendarRuns(ctx context.Context, from, to, now time.Time, after calendarCursor, days *calendarDays) (calendarPage, error) {
	items := make([]calendarEvent, 0, calendarPageSize+1)
	add := func(event calendarEvent) {
		if event.At.Before(from) || !event.At.Before(to) || !days.contains(event.At) ||
			calendarOrder(event, calendarEvent{At: after.at, ID: after.id}) <= 0 {
			return
		}
		index, _ := slices.BinarySearchFunc(items, event, calendarOrder)
		if index >= calendarPageSize+1 {
			return
		}
		items = slices.Insert(items, index, event)
		if len(items) > calendarPageSize+1 {
			items = items[:calendarPageSize+1]
		}
	}
	if err := w.visitRecords(ctx, func(record Record) {
		at := record.Started.UTC()
		if record.Trigger == scheduledTrigger && scheduledIDPattern.MatchString(record.ID) {
			if slot, err := time.Parse(slotLayout, record.ID[len("sched-"):]); err == nil {
				at = slot
			}
		}
		add(calendarEvent{ID: record.ID, At: at, Status: record.Status, Recorded: true})
	}); err != nil {
		return calendarPage{}, err
	}

	if active := w.schedule.Load(); active != nil {
		lower := from.Add(-time.Nanosecond)
		if !after.at.IsZero() {
			lower = after.at.Add(-time.Nanosecond)
		}
		if lower.Before(active.started) {
			lower = active.started
		}
		next := active.plan.NextSlot(lower, active.started)
		for at := next; !at.IsZero() && at.Before(to); at = active.plan.NextSlot(at, active.started) {
			if err := ctx.Err(); err != nil {
				return calendarPage{}, err
			}
			id := "sched-" + at.UTC().Format(slotLayout)
			event := calendarEvent{ID: id, At: at.UTC(), Status: "scheduled"}
			if len(items) > calendarPageSize && calendarOrder(event, items[calendarPageSize]) > 0 {
				break
			}
			_, err := os.Lstat(filepath.Join(w.dir, id+".json"))
			if os.IsNotExist(err) {
				if at.Add(time.Minute).Before(now) {
					event.Status = "missed"
				}
				add(event)
			} else if err != nil {
				return calendarPage{}, err
			}
		}
	}
	if len(items) > calendarPageSize {
		return calendarPage{Items: items[:calendarPageSize], More: true}, nil
	}
	return calendarPage{Items: items}, nil
}
