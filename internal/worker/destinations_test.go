package worker

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/lelianto/dbraft/internal/remote"
)

func TestBackupHistoryRecordsEveryDestination(t *testing.T) {
	delivery := strings.Repeat("w", 32)
	partial := []remote.DestinationResult{
		{Destination: "primary:db", Role: "primary", Status: "verified", Attempts: 1},
		{Destination: "mirror:db", Role: "replica", Status: "failed", Attempts: 3, Error: "rclone upload failed"},
	}
	complete := []remote.DestinationResult{
		{Destination: "primary:db", Role: "primary", Status: "verified", Attempts: 1},
		{Destination: "mirror:db", Role: "replica", Status: "verified", Attempts: 2},
	}
	w, err := New(delivery, t.TempDir(), func(ctx context.Context, id string, _ func() error) error {
		if id == "partial" {
			ReportDestinations(ctx, partial)
			return &remote.ReplicationError{Results: partial, Err: errors.New("replica failed")}
		}
		ReportDestinations(ctx, complete)
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	for id, want := range map[string]string{"partial": "failed", "complete": "succeeded"} {
		out := request(w, delivery, id)
		var rec Record
		if err := json.Unmarshal(out.Body.Bytes(), &rec); err != nil || rec.Status != want || len(rec.Destinations) != 2 {
			t.Fatalf("%s: %d %s", id, out.Code, out.Body)
		}
	}

	token := strings.Repeat("m", 32)
	get := func(path string) string {
		req := httptest.NewRequest(http.MethodGet, path, nil)
		req.Header.Set("Authorization", "Bearer "+token)
		out := httptest.NewRecorder()
		w.Management(token, &testCatalog{}).ServeHTTP(out, req)
		if out.Code != 200 {
			t.Fatalf("%s: %d %s", path, out.Code, out.Body)
		}
		return out.Body.String()
	}
	var history []Record
	if err := json.Unmarshal([]byte(get("/manage/history")), &history); err != nil || len(history) != 2 {
		t.Fatalf("history: %v %+v", err, history)
	}
	for _, rec := range history {
		if rec.ID == "partial" && (rec.Destinations[1].Status != "failed" || rec.Destinations[1].Error == "") {
			t.Fatalf("failed destination lost from history: %+v", rec.Destinations)
		}
	}
	var alerts struct{ Items []backupAlert }
	if err := json.Unmarshal([]byte(get("/manage/alerts")), &alerts); err != nil || len(alerts.Items) != 1 {
		t.Fatalf("alerts: %v %+v", err, alerts)
	}
	if got := alerts.Items[0]; got.ID != "partial" || got.Kind != "failed" || strings.Join(got.Destinations, ",") != "mirror:db" {
		t.Fatalf("alert does not name the failed destination: %+v", got)
	}
}

func TestReportDestinationsOutsideAnExecutionIsIgnored(t *testing.T) {
	ReportDestinations(context.Background(), []remote.DestinationResult{{Destination: "x:"}})
}
