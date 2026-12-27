package cli

import (
	"bytes"
	"encoding/json"
	"strings"
	"testing"
	"time"
)

func TestCheckSchedulePresetPreview(t *testing.T) {
	var out bytes.Buffer
	err := checkSchedule([]string{"-preset", "daily", "-at", "02:30", "-timezone", "Asia/Jakarta"}, &out)
	if err != nil {
		t.Fatal(err)
	}
	var got struct {
		Expression string      `json:"expression"`
		Timezone   string      `json:"timezone"`
		NextRuns   []time.Time `json:"nextRuns"`
	}
	if err := json.Unmarshal(out.Bytes(), &got); err != nil {
		t.Fatal(err)
	}
	if got.Expression != "30 2 * * *" || got.Timezone != "Asia/Jakarta" || len(got.NextRuns) != 3 {
		t.Fatalf("unexpected preview: %s", out.String())
	}
	for _, run := range got.NextRuns {
		if !strings.HasSuffix(run.Format(time.RFC3339), "T02:30:00+07:00") {
			t.Fatalf("unexpected run: %s", run)
		}
	}
}

func TestCheckScheduleRejectsMixedModes(t *testing.T) {
	for _, args := range [][]string{
		{"-preset", "hourly", "-cron", "0 * * * *"},
		{"-preset", "hourly", "-interval", "1h"},
		{"-interval", "1h", "-at", "02:30"},
	} {
		if err := checkSchedule(args, &bytes.Buffer{}); err == nil {
			t.Errorf("accepted mixed flags %q", args)
		}
	}
	var out bytes.Buffer
	if err := checkSchedule([]string{"-interval", "30m"}, &out); err != nil || out.Len() != 0 {
		t.Fatalf("legacy validation returned %q, %v", out.String(), err)
	}
}
