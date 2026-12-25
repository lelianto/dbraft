package worker

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/lelianto/dbraft/internal/remote"
)

type datedCatalog struct {
	created map[string]time.Time
	deleted []string
	failOn  string
}

func (c *datedCatalog) List(context.Context) ([]string, error) {
	ids := []string{"tampered"}
	for id := range c.created {
		ids = append(ids, id)
	}
	return ids, nil
}

func (c *datedCatalog) Verify(_ context.Context, id string) (remote.Manifest, error) {
	at, ok := c.created[id]
	if !ok {
		return remote.Manifest{}, remote.ErrUnverified
	}
	return remote.Manifest{VerifiedAt: at}, nil
}

func (c *datedCatalog) Quota(context.Context) (any, error) { return nil, nil }

func (c *datedCatalog) Delete(_ context.Context, id string) error {
	if id == c.failOn {
		return errors.New("provider failure")
	}
	c.deleted = append(c.deleted, id)
	delete(c.created, id)
	return nil
}

const gfsQuery = "days=1&minKeep=2&daily=0&weekly=0&monthly=2&yearly=0&timezone=Asia%2FJakarta"

func gfsWorker(t *testing.T) (*datedCatalog, func(path, body string) *httptest.ResponseRecorder) {
	t.Helper()
	token := strings.Repeat("m", 32)
	w, err := New(strings.Repeat("w", 32), t.TempDir(), func(context.Context, string, func() error) error { return nil })
	if err != nil {
		t.Fatal(err)
	}
	now := time.Now()
	month := func(back, day int) time.Time {
		return time.Date(now.Year(), now.Month()-time.Month(back), day, 5, 0, 0, 0, time.UTC)
	}
	// The three newest copies share a month at least two months back, so the result does not depend on today's date.
	catalog := &datedCatalog{created: map[string]time.Time{
		"m2-late": month(2, 20), "m2-mid": month(2, 15), "m2-early": month(2, 10),
		"m3-late": month(3, 20), "m3-early": month(3, 10), "m4-late": month(4, 20),
	}}
	handler := w.Management(token, catalog)
	return catalog, func(path, body string) *httptest.ResponseRecorder {
		req := httptest.NewRequest(http.MethodPost, path, strings.NewReader(body))
		req.Header.Set("Authorization", "Bearer "+token)
		out := httptest.NewRecorder()
		handler.ServeHTTP(out, req)
		return out
	}
}

func TestGFSPreviewReportsTiers(t *testing.T) {
	_, call := gfsWorker(t)
	out := call("/manage/retention?"+gfsQuery, "")
	var preview struct {
		GFS        bool
		Candidates []string
		Unverified []string
		Kept       []struct {
			ID      string
			Reasons []string
			Created time.Time
		}
	}
	if out.Code != 200 || json.Unmarshal(out.Body.Bytes(), &preview) != nil || !preview.GFS {
		t.Fatalf("preview failed: %d %s", out.Code, out.Body)
	}
	if !slices.Equal(preview.Candidates, []string{"m2-early", "m3-early", "m4-late"}) || !slices.Equal(preview.Unverified, []string{"tampered"}) {
		t.Fatalf("unexpected plan: %s", out.Body)
	}
	got := map[string]string{}
	for _, kept := range preview.Kept {
		if kept.Created.IsZero() {
			t.Fatalf("%s has no creation time", kept.ID)
		}
		got[kept.ID] = strings.Join(kept.Reasons, ",")
	}
	if len(got) != 3 || got["m2-late"] != "minimum,monthly" || got["m2-mid"] != "minimum" || got["m3-late"] != "monthly" {
		t.Fatalf("unexpected reasons: %v", got)
	}
}

func TestGFSRejectsInvalidPolicy(t *testing.T) {
	catalog, call := gfsWorker(t)
	for _, query := range []string{
		"days=1&minKeep=2&monthly=2", // Incomplete policies must not fall back to age-only rules.
		"days=1&minKeep=2&timezone=UTC",
		strings.Replace(gfsQuery, "monthly=2", "monthly=0", 1),
		strings.Replace(gfsQuery, "monthly=2", "monthly=-1", 1),
		strings.Replace(gfsQuery, "monthly=2", "monthly=two", 1),
		strings.Replace(gfsQuery, "monthly=2", "monthly=100000", 1),
		strings.Replace(gfsQuery, "Asia%2FJakarta", "Mars%2FBase", 1),
		strings.Replace(gfsQuery, "Asia%2FJakarta", "Local", 1),
		strings.Replace(gfsQuery, "Asia%2FJakarta", "", 1),
	} {
		if out := call("/manage/retention?"+query, ""); out.Code != 400 {
			t.Errorf("preview accepted %s: %d", query, out.Code)
		}
		if out := call("/manage/retention/delete?"+query, `{"confirm":"DELETE","ids":["m4-late"],"gfs":true}`); out.Code != 400 {
			t.Errorf("delete accepted %s: %d", query, out.Code)
		}
	}
	if len(catalog.deleted) != 0 {
		t.Fatalf("deleted %v", catalog.deleted)
	}
}

func TestGFSDeletionProtectsTiersAndReportsPartialFailure(t *testing.T) {
	catalog, call := gfsWorker(t)
	url := "/manage/retention/delete?" + gfsQuery
	for _, tc := range []struct {
		url, body string
		want      int
	}{
		{url, `{"confirm":"DELETE","ids":["m3-late"],"gfs":true}`, 409},
		{url, `{"confirm":"DELETE","ids":["m4-late","m3-late"],"gfs":true}`, 409},
		// The caller and the query must agree on whether tiers apply.
		{url, `{"confirm":"DELETE","ids":["m4-late"]}`, 400},
		{"/manage/retention/delete?days=1&minKeep=2", `{"confirm":"DELETE","ids":["m3-late"],"gfs":true}`, 400},
	} {
		if out := call(tc.url, tc.body); out.Code != tc.want || len(catalog.deleted) != 0 {
			t.Fatalf("%s: got %d %s, deleted %v", tc.body, out.Code, out.Body, catalog.deleted)
		}
	}

	catalog.failOn = "m3-early"
	out := call(url, `{"confirm":"DELETE","ids":["m4-late","m3-early","m2-early"],"gfs":true}`)
	var partial struct {
		Deleted    []string
		Unresolved string
	}
	if out.Code != 503 || json.Unmarshal(out.Body.Bytes(), &partial) != nil || !slices.Equal(partial.Deleted, []string{"m4-late"}) || partial.Unresolved != "m3-early" {
		t.Fatalf("partial failure: %d %s", out.Code, out.Body)
	}
	if !slices.Equal(catalog.deleted, []string{"m4-late"}) {
		t.Fatalf("deletion continued after a failure: %v", catalog.deleted)
	}
	catalog.failOn = ""
	if out := call(url, `{"confirm":"DELETE","ids":["m3-early","m2-early"],"gfs":true}`); out.Code != 200 {
		t.Fatalf("retry failed: %d %s", out.Code, out.Body)
	}
	if len(catalog.created) != 3 {
		t.Fatalf("protected copies changed: %v", catalog.created)
	}
}
