package cli

import (
	"context"
	"errors"
	"fmt"

	"github.com/lelianto/dbraft/internal/backup"
	"github.com/lelianto/dbraft/internal/config"
	"github.com/lelianto/dbraft/internal/remote"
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
	if len(replicas) == 0 {
		result, err := remote.RunWithUploadCheck(ctx, src, config.Env("AGE_RECIPIENT"), config.Env("REMOTE"), name, beforeUpload)
		return result, nil, err
	}
	result, results, err := remote.RunWithReplicas(ctx, src, config.Env("AGE_RECIPIENT"), config.Env("REMOTE"), replicas, name, beforeUpload)
	for _, r := range results {
		if r.Status != "verified" {
			progress("Destination %s %s after %d attempt(s).\n", r.Destination, r.Status, r.Attempts)
		}
	}
	return result, results, err
}

// reconcileDestinations reports an interrupted backup as complete only when
// every destination holds a verified copy. A backup that reached some
// destinations but not others is uncertain and must not be retried blindly.
func reconcileDestinations(primary func(context.Context, string) (bool, error), replicas []func(context.Context, string) (bool, error)) func(context.Context, string) (bool, error) {
	return func(ctx context.Context, id string) (bool, error) {
		complete, err := primary(ctx, id)
		if err != nil {
			return false, err
		}
		for _, replica := range replicas {
			copied, err := replica(ctx, id)
			if err != nil {
				return false, err
			}
			if copied != complete {
				return false, errors.New("backup reached only some destinations before interruption")
			}
		}
		return complete, nil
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
