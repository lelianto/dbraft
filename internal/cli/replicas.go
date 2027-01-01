package cli

import (
	"context"
	"errors"
	"fmt"

	"github.com/lelianto/dbraft/internal/backup"
	"github.com/lelianto/dbraft/internal/config"
	"github.com/lelianto/dbraft/internal/remote"
	"github.com/lelianto/dbraft/internal/worker"
)

// replicaDestinations reads DBRAFT_REPLICA_REMOTES. Each replica must use a
// different rclone remote from DBRAFT_REMOTE and from every other replica.
func replicaDestinations() ([]string, error) {
	replicas := remote.ParseReplicas(config.Env("REPLICA_REMOTES"))
	if len(replicas) == 0 {
		return nil, nil
	}
	if err := remote.ValidateDestinations(config.Env("REMOTE"), replicas); err != nil {
		return nil, fmt.Errorf("DBRAFT_REPLICA_REMOTES: %w", err)
	}
	return replicas, nil
}

// runRemoteBackup publishes to DBRAFT_REMOTE and every configured replica.
func runRemoteBackup(ctx context.Context, src backup.Source, name string, beforeUpload func() error) (backup.Result, []remote.DestinationResult, error) {
	replicas, err := replicaDestinations()
	if err != nil {
		return backup.Result{}, nil, err
	}
	primary := config.Env("REMOTE")
	recipient := config.Env("AGE_RECIPIENT")
	if len(replicas) == 0 && beforeUpload == nil {
		result, err := remote.Run(ctx, src, recipient, primary, name)
		return result, nil, err
	}
	var check func(backup.Result) error
	if beforeUpload != nil {
		check = func(staged backup.Result) error {
			worker.PlanUpload(ctx, worker.UploadPlan{Destinations: append([]string{primary}, replicas...), SHA256: staged.SHA256})
			return beforeUpload()
		}
	}
	result, results, err := remote.RunWithReplicas(ctx, src, recipient, primary, replicas, name, check)
	if len(replicas) == 0 {
		return result, nil, err
	}
	for _, r := range results {
		if r.Status != "verified" {
			progress("Destination %s %s after %d attempt(s).\n", r.Destination, r.Status, r.Attempts)
		}
	}
	return result, results, err
}

// Reconcile against the original upload plan even when the configuration changed.
// Without a plan, only the absence of objects is safe to report.
func reconcileDestinations(current []string, verify func(context.Context, string, string) (string, error)) func(context.Context, worker.Record) (bool, error) {
	return func(ctx context.Context, record worker.Record) (bool, error) {
		destinations := current
		var expected string
		if plan := record.UploadPlan; plan != nil {
			if len(plan.Destinations) == 0 || len(plan.SHA256) != 64 {
				return false, errors.New("invalid backup upload plan")
			}
			destinations, expected = plan.Destinations, plan.SHA256
			if err := remote.ValidateDestinations(destinations[0], destinations[1:]); err != nil {
				return false, err
			}
		}
		for _, destination := range destinations {
			digest, err := verify(ctx, destination, record.ID)
			if err != nil {
				return false, err
			}
			if digest != expected {
				return false, errors.New("backup does not match its upload plan on every destination")
			}
		}
		return expected != "", nil
	}
}

// checkReplicaConfig applies the primary destination checks to every replica.
func checkReplicaConfig(ctx context.Context) error {
	replicas, err := replicaDestinations()
	if err != nil {
		return err
	}
	for _, replica := range replicas {
		if err := remote.CheckConfig(ctx, config.Env("AGE_RECIPIENT"), replica); err != nil {
			return fmt.Errorf("replica %s: %w", replica, err)
		}
	}
	return nil
}
