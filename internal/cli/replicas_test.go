package cli

import (
	"context"
	"errors"
	"slices"
	"testing"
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
	state := func(complete bool, err error) func(context.Context, string) (bool, error) {
		return func(context.Context, string) (bool, error) { return complete, err }
	}
	outage := errors.New("outage")
	for name, tc := range map[string]struct {
		primary  func(context.Context, string) (bool, error)
		replicas []func(context.Context, string) (bool, error)
		complete bool
		fails    bool
	}{
		"no replicas":             {state(true, nil), nil, true, false},
		"all complete":            {state(true, nil), []func(context.Context, string) (bool, error){state(true, nil), state(true, nil)}, true, false},
		"nothing uploaded":        {state(false, nil), []func(context.Context, string) (bool, error){state(false, nil)}, false, false},
		"replica missing":         {state(true, nil), []func(context.Context, string) (bool, error){state(false, nil)}, false, true},
		"replica unreadable":      {state(true, nil), []func(context.Context, string) (bool, error){state(false, outage)}, false, true},
		"replica without primary": {state(false, nil), []func(context.Context, string) (bool, error){state(true, nil)}, false, true},
		"primary unreadable":      {state(false, outage), nil, false, true},
	} {
		t.Run(name, func(t *testing.T) {
			complete, err := reconcileDestinations(tc.primary, tc.replicas)(context.Background(), "id")
			if complete != tc.complete || (err != nil) != tc.fails {
				t.Fatalf("got %v, %v", complete, err)
			}
		})
	}
}
