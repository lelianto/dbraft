package worker

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/lelianto/dbraft/internal/scheduler"
)

func TestCalendarFiltersLocalDatesBeforePagination(t *testing.T) {
	w, err := New(strings.Repeat("x", 32), t.TempDir(), func(context.Context, string, func() error) error { return nil })
	if err != nil {
		t.Fatal(err)
	}
	first := time.Date(2009, 11, 1, 2, 30, 30, 0, time.UTC)
	for i := 0; i < calendarPageSize+2; i++ {
		record := Record{ID: fmt.Sprintf("previous-day-%02d", i), Status: "succeeded", Started: first.Add(15 * time.Minute)}
		if err := saveRecord(w.dir, filepath.Join(w.dir, record.ID+".json"), record, true); err != nil {
			t.Fatal(err)
		}
	}
	for id, at := range map[string]time.Time{"first-midnight": first, "second-midnight": first.Add(time.Hour)} {
		record := Record{ID: id, Status: "succeeded", Started: at}
		if err := saveRecord(w.dir, filepath.Join(w.dir, id+".json"), record, true); err != nil {
			t.Fatal(err)
		}
	}
	response := httptest.NewRecorder()
	w.serveCalendar(context.Background(), response, url.Values{
		"from": {"2009-11-01T02:30:00Z"}, "to": {"2009-11-02T03:30:00Z"},
		"first": {"2009-11-01"}, "last": {"2009-11-01"}, "timezone": {"America/St_Johns"},
	})
	var page calendarPage
	if response.Code != http.StatusOK || json.Unmarshal(response.Body.Bytes(), &page) != nil {
		t.Fatalf("invalid calendar response: %d %s", response.Code, response.Body)
	}
	if page.More || len(page.Items) != 2 || page.Items[0].ID != "first-midnight" || page.Items[1].ID != "second-midnight" {
		t.Fatalf("unexpected page: %+v", page)
	}
}

func TestCalendarUsesActualRunsAndMarksUnrecordedActiveSlots(t *testing.T) {
	w, err := New(strings.Repeat("x", 32), t.TempDir(), func(context.Context, string, func() error) error { return nil })
	if err != nil {
		t.Fatal(err)
	}
	start := time.Date(2026, 11, 1, 4, 0, 0, 0, time.UTC)
	plan, err := scheduler.Parse("30 1 * * *", "", "America/New_York")
	if err != nil {
		t.Fatal(err)
	}
	w.schedule.Store(&activeSchedule{plan, start})
	slot := start.Add(90 * time.Minute)
	record := Record{ID: "sched-20261101T053000Z", Status: "failed", Started: slot.Add(2 * time.Second), Trigger: scheduledTrigger}
	if err := saveRecord(w.dir, filepath.Join(w.dir, record.ID+".json"), record, true); err != nil {
		t.Fatal(err)
	}
	end := start.AddDate(0, 0, 2)
	page, err := w.calendarRuns(context.Background(), start, end, slot.Add(2*time.Hour), calendarCursor{}, nil)
	if err != nil {
		t.Fatal(err)
	}
	if len(page.Items) != 3 || page.Items[0].Status != "failed" || !page.Items[0].At.Equal(slot) || !page.Items[0].Recorded ||
		page.Items[1].Status != "missed" || !page.Items[1].At.Equal(slot.Add(time.Hour)) ||
		page.Items[2].Status != "scheduled" {
		t.Fatalf("unexpected calendar: %+v", page)
	}
}

func TestCalendarKeysetPaginationKeepsTimestampTies(t *testing.T) {
	w, err := New(strings.Repeat("x", 32), t.TempDir(), func(context.Context, string, func() error) error { return nil })
	if err != nil {
		t.Fatal(err)
	}
	from := time.Date(2026, 8, 1, 0, 0, 0, 0, time.UTC)
	for i := 0; i < calendarPageSize+3; i++ {
		rec := Record{ID: fmt.Sprintf("test-%03d", i), Started: from, Status: "succeeded"}
		if err := saveRecord(w.dir, filepath.Join(w.dir, rec.ID+".json"), rec, true); err != nil {
			t.Fatal(err)
		}
	}
	first, err := w.calendarRuns(context.Background(), from, from.Add(time.Hour), from, calendarCursor{}, nil)
	if err != nil || len(first.Items) != calendarPageSize || !first.More {
		t.Fatalf("first page: %+v, %v", first, err)
	}
	last := first.Items[len(first.Items)-1]
	next, err := w.calendarRuns(context.Background(), from, from.Add(time.Hour), from, calendarCursor{last.At, last.ID}, nil)
	if err != nil || next.More || len(next.Items) != 3 || next.Items[0].ID <= last.ID {
		t.Fatalf("second page: %+v, %v", next, err)
	}
}

func TestScheduledSlotsOutsideRecordFormatAreRejected(t *testing.T) {
	start := time.Date(10000, 1, 1, 0, 0, 0, 0, time.UTC)
	plan, err := scheduler.Parse("", "1h", "")
	if err != nil {
		t.Fatal(err)
	}
	called := false
	w, err := New(strings.Repeat("x", 32), t.TempDir(), func(context.Context, string, func() error) error {
		called = true
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	w.schedule.Store(&activeSchedule{plan, start})
	slot := start.Add(time.Hour)

	t.Run("calendar", func(t *testing.T) {
		if _, err := w.calendarRuns(context.Background(), start, slot.Add(time.Hour), start, calendarCursor{}, nil); err == nil {
			t.Fatal("calendar accepted a slot without a valid record name")
		}
	})

	t.Run("scheduled backup", func(t *testing.T) {
		w.RunScheduled(slot)
		if called {
			t.Fatal("backup ran without a valid reservation name")
		}
		if _, err := os.Lstat(filepath.Join(w.dir, "sched-"+slot.Format(slotLayout)+".json")); !os.IsNotExist(err) {
			t.Fatalf("invalid reservation should not exist: %v", err)
		}
	})
}
