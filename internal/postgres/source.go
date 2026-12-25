package postgres

import (
	"context"
	"errors"
	"fmt"
	"github.com/lelianto/dbraft/internal/compression"
	"io"
	"os"
	"os/exec"
	"strings"
)

// Source uses libpq environment settings and a password file.
type Source struct {
	Supabase    bool
	DumpOptions DumpOptions
}

func (s Source) Compression() (compression.Resolved, error) { return compression.ForEngine("postgres") }

func (s Source) Export(ctx context.Context, w io.Writer) (err error) {
	resolved, err := compression.ForEngine("postgres")
	if err != nil {
		return err
	}
	wrapped, err := compression.Wrap(w, resolved)
	if err != nil {
		return err
	}
	w = wrapped
	defer func() {
		if cerr := wrapped.Close(); err == nil {
			err = cerr
		}
	}()
	if resolved.Level != nil {
		s.DumpOptions.CompressionLevel = resolved.Level
	}
	args, err := BuildDumpArgs(s.DumpOptions)
	if err != nil {
		return err
	}
	if s.Supabase && os.Getenv("PGPORT") != "5432" {
		return errors.New("Supabase requires direct or session pooler port 5432")
	}
	env, err := connectionEnv(os.Getenv("PGDATABASE"))
	if err != nil {
		return err
	}
	if s.DumpOptions.IncludeDependencies {
		return exportWithDependencies(ctx, s.DumpOptions, env, w)
	}
	return runDump(ctx, args, env, w)
}

func connectionEnv(database string) ([]string, error) {
	return connectionEnvWith(database, os.Getenv)
}

func connectionEnvWith(database string, get func(string) string) ([]string, error) {
	for _, key := range []string{"PGHOST", "PGUSER", "PGPASSFILE", "PGSSLROOTCERT"} {
		if get(key) == "" {
			return nil, fmt.Errorf("%s required", key)
		}
	}
	if get("PGPASSWORD") != "" || get("PGSERVICE") != "" {
		return nil, errors.New("use PGPASSFILE and explicit connection settings")
	}
	if database == "" {
		return nil, errors.New("database name required")
	}
	if strings.ContainsAny(database, "=:/\x00\r\n") {
		return nil, errors.New("expected a plain database name")
	}
	env := []string{}
	for _, v := range os.Environ() {
		if !strings.HasPrefix(v, "PG") {
			env = append(env, v)
		}
	}
	for _, key := range []string{"PGHOST", "PGHOSTADDR", "PGPORT", "PGUSER", "PGPASSFILE", "PGSSLROOTCERT", "PGCHANNELBINDING"} {
		if v := get(key); v != "" {
			env = append(env, key+"="+v)
		}
	}
	return append(env, "PGDATABASE="+database, "PGSSLMODE=verify-full", "PGCONNECT_TIMEOUT=15", "PGGSSENCMODE=disable"), nil
}

func runDump(ctx context.Context, args, env []string, w io.Writer) error {
	cmd := exec.CommandContext(ctx, "pg_dump", args...)
	cmd.Env = env
	cmd.Stdout = w
	// Do not emit raw server errors, which may contain sensitive information.
	cmd.Stderr = io.Discard
	if err := cmd.Run(); err != nil {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		return fmt.Errorf("pg_dump failed: %w", err)
	}
	return nil
}
