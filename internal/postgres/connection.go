package postgres

import (
	"bufio"
	"context"
	"errors"
	"github.com/lelianto/dbraft/internal/compression"
	"io"
	"os"
	"os/exec"
	"strings"
)

// Connection uses a set of libpq settings, optionally prefixed for isolation
// from the source server's environment.
type Connection struct {
	Prefix   string
	Database string
}

func (c Connection) environment() ([]string, error) {
	host := os.Getenv(c.Prefix + "PGHOST")
	if strings.ContainsAny(host, ",/@ \t\r\n") {
		return nil, errors.New("PostgreSQL requires a single TCP hostname or address in PGHOST")
	}
	return connectionEnvWith(c.Database, func(key string) string { return os.Getenv(c.Prefix + key) })
}

func (c Connection) Compression() (compression.Resolved, error) {
	return compression.ForEngine("postgres")
}

func (c Connection) Export(ctx context.Context, out io.Writer) (err error) {
	resolved, err := compression.ForEngine("postgres")
	if err != nil {
		return err
	}
	wrapped, err := compression.Wrap(out, resolved)
	if err != nil {
		return err
	}
	out = wrapped
	defer func() {
		if cerr := wrapped.Close(); err == nil {
			err = cerr
		}
	}()
	env, err := c.environment()
	if err != nil {
		return err
	}
	args, err := BuildDumpArgs(DumpOptions{CompressionLevel: resolved.Level})
	if err != nil {
		return err
	}
	return runDump(ctx, append(args, "--no-publications", "--no-subscriptions"), env, out)
}

// SQL executes SQL supplied on stdin. Callers must construct SQL exclusively
// from trusted statements and escaped identifiers or literals.
func (c Connection) SQL(ctx context.Context, sql io.Reader, out io.Writer) error {
	env, err := c.environment()
	if err != nil {
		return err
	}
	cmd := exec.CommandContext(ctx, "psql", "-XqAt", "--no-password", "--set=ON_ERROR_STOP=1", "--file=-")
	cmd.Env, cmd.Stdin, cmd.Stdout = env, sql, out
	if err := cmd.Run(); err != nil {
		return restoreProcessError(ctx, "PostgreSQL statement failed (check TLS, privileges, and database configuration)")
	}
	return nil
}

// Rows streams unaligned, single-column PostgreSQL results without retaining
// the result set in memory.
func (c Connection) Rows(ctx context.Context, sql string, row func(string) error) error {
	env, err := c.environment()
	if err != nil {
		return err
	}
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	cmd := exec.CommandContext(ctx, "psql", "-XqAt", "--no-password", "--set=ON_ERROR_STOP=1", "--file=-")
	cmd.Env, cmd.Stdin = env, strings.NewReader(sql+";\n")
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return err
	}
	defer stdout.Close()
	if err := cmd.Start(); err != nil {
		return err
	}
	scanner := bufio.NewScanner(stdout)
	scanner.Buffer(make([]byte, 4096), 4<<20)
	for scanner.Scan() {
		if err := row(scanner.Text()); err != nil {
			cancel()
			_ = cmd.Wait()
			return err
		}
	}
	if err := scanner.Err(); err != nil {
		cancel()
		_ = cmd.Wait()
		return err
	}
	if err := cmd.Wait(); err != nil {
		return restoreProcessError(ctx, "PostgreSQL inventory query failed")
	}
	return nil
}

// QuoteIdentifier quotes a PostgreSQL catalog identifier.
func QuoteIdentifier(name string) string {
	return `"` + strings.ReplaceAll(name, `"`, `""`) + `"`
}
