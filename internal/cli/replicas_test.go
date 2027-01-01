package cli

import (
	"context"
	"errors"
	"slices"
	"strings"
	"testing"

	"github.com/lelianto/dbraft/internal/worker"
)

func TestReplicaDestinationsFromEnvironment(t *testing.T) {
	t.Setenv("DBRAFT_REMOTE", "primary:backups")
	for _, tc := range []struct {
		value string
		want  []string
		ok    bool
	}{
		{"", nil, true},
		{" mirror:copy , vault: ", []string{"mirror:copy", "vault:"}, true},
		{"primary:other", nil, false},
		{"mirror:a,mirror:b", nil, false},
		{"not a remote", nil, false},
	} {
		t.Setenv("DBRAFT_REPLICA_REMOTES", tc.value)
		got, err := replicaDestinations()
		if (err == nil) != tc.ok || (tc.ok && !slices.Equal(got, tc.want)) {
			t.Errorf("%q: got %v, %v", tc.value, got, err)
		}
	}
}

func TestReconcileRequiresEveryDestination(t *testing.T) {
	primary, mirror := "primary:copies", "mirror:copies"
	digest := strings.Repeat("a", 64)
	plan := &worker.UploadPlan{Destinations: []string{primary, mirror}, SHA256: digest}
	for name, tc := range map[string]struct {
		plan     *worker.UploadPlan
		digests  map[string]string
		outage   string
		complete bool
		fails    bool
	}{
		"all complete":       {plan, map[string]string{primary: digest, mirror: digest}, "", true, false},
		"replica missing":    {plan, map[string]string{primary: digest}, "", false, true},
		"replica unreadable": {plan, map[string]string{primary: digest}, mirror, false, true},
		"unexpected digest":  {plan, map[string]string{primary: digest, mirror: strings.Repeat("b", 64)}, "", false, true},
		"pending and absent": {nil, nil, "", false, false},
		"legacy upload":      {nil, map[string]string{primary: digest}, "", false, true},
	} {
		t.Run(name, func(t *testing.T) {
			verify := func(_ context.Context, destination, _ string) (string, error) {
				if destination == tc.outage {
					return "", errors.New("outage")
				}
				return tc.digests[destination], nil
			}
			complete, err := reconcileDestinations([]string{primary}, verify)(context.Background(), worker.Record{ID: "id", UploadPlan: tc.plan})
			if complete != tc.complete || (err != nil) != tc.fails {
				t.Fatalf("got %v, %v", complete, err)
			}
		})
	}
}
