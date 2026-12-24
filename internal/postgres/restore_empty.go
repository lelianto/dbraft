package postgres

import (
	"bufio"
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"strings"
)

// The advisory lock serializes DBRaft restores into a database. Check emptiness
// after taking the lock and retain it until the restore transaction finishes.
const emptyTargetSQL = `
BEGIN ISOLATION LEVEL READ COMMITTED READ WRITE;
SET LOCAL search_path TO pg_catalog;
DO $guard$ BEGIN PERFORM pg_catalog.pg_advisory_xact_lock(1463890273, 1146241364); END $guard$;
SELECT NOT (
    EXISTS (SELECT FROM pg_catalog.pg_namespace
            WHERE nspname NOT IN ('public', 'pg_catalog', 'information_schema', 'pg_toast')
              AND nspname !~ '^pg_(toast_)?temp_[0-9]+$')
    OR EXISTS (SELECT FROM pg_catalog.pg_depend d JOIN pg_catalog.pg_namespace n
                 ON d.refclassid = 'pg_catalog.pg_namespace'::pg_catalog.regclass AND d.refobjid = n.oid
               LEFT JOIN pg_catalog.pg_default_acl acl
                 ON d.classid = 'pg_catalog.pg_default_acl'::pg_catalog.regclass AND acl.oid = d.objid
               LEFT JOIN pg_catalog.pg_roles owner ON owner.oid = acl.defaclrole
               WHERE n.nspname = 'public'
                 AND NOT COALESCE((
                   -- Neon provisions public defaults for its protected service role.
                   pg_catalog.current_setting('neon.tenant_id', true) <> ''
                   AND acl.defaclnamespace = n.oid
                   AND acl.defaclobjtype IN ('r', 'S')
                   AND owner.rolname = 'cloud_admin' AND owner.rolsuper
                   AND NOT pg_catalog.pg_has_role(current_user, owner.oid, 'MEMBER')
                   AND pg_catalog.cardinality(acl.defaclacl) > 0
                   AND NOT EXISTS (SELECT FROM pg_catalog.aclexplode(acl.defaclacl) item
                     LEFT JOIN pg_catalog.pg_roles grantee ON grantee.oid = item.grantee
                     WHERE grantee.rolname IS DISTINCT FROM 'neon_superuser'
                       OR item.grantor <> owner.oid OR NOT item.is_grantable)
                 ), false))
    OR EXISTS (SELECT FROM pg_catalog.pg_extension WHERE extname <> 'plpgsql')
    OR EXISTS (SELECT FROM pg_catalog.pg_largeobject_metadata)
    OR EXISTS (SELECT FROM pg_catalog.pg_event_trigger)
    OR EXISTS (SELECT FROM pg_catalog.pg_publication)
    OR EXISTS (SELECT FROM pg_catalog.pg_foreign_server)
    OR EXISTS (SELECT FROM pg_catalog.pg_foreign_data_wrapper)
    OR EXISTS (SELECT FROM pg_catalog.pg_cast WHERE oid >= 16384)
    OR EXISTS (SELECT FROM pg_catalog.pg_transform)
    OR EXISTS (SELECT FROM pg_catalog.pg_shdepend
               WHERE classid = 'pg_catalog.pg_subscription'::pg_catalog.regclass
                 AND dbid = (SELECT oid FROM pg_catalog.pg_database WHERE datname = pg_catalog.current_database()))
);
`

// RestoreIntoEmpty renders a trusted custom-format archive with pg_restore and
// applies it in the same PostgreSQL session and transaction as the target check.
func RestoreIntoEmpty(ctx context.Context, target string, archive io.Reader) error {
	return (Connection{Database: target}).Restore(ctx, archive, nil)
}

// RestoreSession permits reconciliation inside the restore transaction.
type RestoreSession struct {
	input  io.Writer
	output *bufio.Reader
}

// Rows streams rows from trusted SQL whose result cannot contain the control
// line emitted by psql. SQL supplied here must not change transaction state.
func (s *RestoreSession) Rows(sql string, row func(string) error) error {
	if _, err := io.WriteString(s.input, sql+";\n\\echo DBRAFT_QUERY_DONE\n"); err != nil {
		return errors.New("could not send PostgreSQL reconciliation query")
	}
	for {
		line, err := s.output.ReadString('\n')
		if err != nil {
			return errors.New("PostgreSQL reconciliation query failed")
		}
		line = strings.TrimSuffix(line, "\n")
		if line == "DBRAFT_QUERY_DONE" {
			return nil
		}
		if err := row(line); err != nil {
			return err
		}
	}
}

// Restore checks the target, applies the archive, and optionally reconciles
// the result before committing the transaction.
func (c Connection) Restore(ctx context.Context, archive io.Reader, check func(*RestoreSession) error) error {
	env, err := c.environment()
	if err != nil {
		return err
	}
	processCtx, cancel := context.WithCancel(ctx)
	defer cancel()
	client := exec.CommandContext(processCtx, "psql", "-XqAt", "--no-password", "--set=ON_ERROR_STOP=1", "--file=-")
	client.Env = env
	input, err := client.StdinPipe()
	if err != nil {
		return err
	}
	defer input.Close()
	output, err := client.StdoutPipe()
	if err != nil {
		return err
	}
	defer output.Close()
	if err := client.Start(); err != nil {
		return fmt.Errorf("start PostgreSQL target check: %w", err)
	}
	waited := false
	defer func() {
		if !waited {
			cancel()
			_ = input.Close()
			_ = client.Wait()
		}
	}()

	if _, err := io.WriteString(input, emptyTargetSQL); err != nil {
		return restoreProcessError(ctx, "could not check PostgreSQL target")
	}
	results := bufio.NewReader(output)
	answer, err := results.ReadString('\n')
	if err != nil {
		return restoreProcessError(ctx, "could not check PostgreSQL target (check TLS, credentials, and catalog access)")
	}
	switch answer {
	case "f\n":
		return errors.New("PostgreSQL target is not empty")
	case "t\n":
	default:
		return errors.New("unexpected PostgreSQL target check result")
	}
	// PostgreSQL can emit rows for statements such as setval in the dump.
	// Keep them separate from the results of the reconciliation queries.
	if _, err := io.WriteString(input, "\\o "+os.DevNull+"\n"); err != nil {
		return restoreProcessError(ctx, "could not prepare PostgreSQL restore")
	}

	render := exec.CommandContext(processCtx, "pg_restore", "--format=custom", "--file=-",
		"--no-owner", "--no-privileges", "--exit-on-error")
	render.Stdin = archive
	script := &restoreScript{out: input}
	render.Stdout = script
	if err := errors.Join(render.Run(), script.flush()); err != nil {
		return restoreProcessError(ctx, "could not apply PostgreSQL archive; transaction rolled back")
	}
	if check != nil {
		if _, err := io.WriteString(input, "\n\\o\n"); err != nil {
			return restoreProcessError(ctx, "could not prepare PostgreSQL reconciliation")
		}
		if err := check(&RestoreSession{input: input, output: results}); err != nil {
			if ctx.Err() != nil {
				return ctx.Err()
			}
			return err
		}
	}
	// End-of-input or a failed renderer must never commit the SQL sent so far.
	if _, err := io.WriteString(input, "\nCOMMIT;\n"); err != nil {
		return restoreProcessError(ctx, "could not finish PostgreSQL restore")
	}
	if err := input.Close(); err != nil {
		return restoreProcessError(ctx, "could not finish PostgreSQL restore")
	}
	_, _ = io.Copy(io.Discard, results)
	err = client.Wait()
	waited = true
	if err != nil {
		return restoreProcessError(ctx, "PostgreSQL restore failed or commit could not be confirmed")
	}
	return nil
}

const (
	transactionTimeoutSetting = "SET transaction_timeout = 0;\n"
	// Servers before PostgreSQL 17 have no such setting and return no rows.
	portableTransactionTimeout = "SELECT pg_catalog.set_config(name, '0', false) FROM pg_catalog.pg_settings WHERE name = 'transaction_timeout';\n"
)

// restoreScript makes the preamble rendered by pg_restore 17 and newer valid on
// older servers. pg_restore always sets transaction_timeout in script output,
// which otherwise aborts the restore. It copies everything after the preamble
// unchanged, so archived rows and function bodies are never rewritten.
type restoreScript struct {
	out  io.Writer
	line []byte
	done bool
}

func (s *restoreScript) Write(p []byte) (int, error) {
	total := len(p)
	for !s.done && len(p) > 0 {
		end := bytes.IndexByte(p, '\n')
		if end < 0 {
			s.line = append(s.line, p...)
			return total, nil
		}
		s.line = append(s.line, p[:end+1]...)
		p = p[end+1:]
		line := string(s.line)
		switch {
		case line == transactionTimeoutSetting:
			s.line = append(s.line[:0], portableTransactionTimeout...)
			s.done = true
		case line != "\n" && !strings.HasPrefix(line, "--") && !strings.HasPrefix(line, "SET ") && !strings.HasPrefix(line, "\\restrict "):
			s.done = true
		}
		if err := s.flush(); err != nil {
			return 0, err
		}
	}
	if len(p) > 0 {
		if _, err := s.out.Write(p); err != nil {
			return 0, err
		}
	}
	return total, nil
}

func (s *restoreScript) flush() error {
	if len(s.line) == 0 {
		return nil
	}
	_, err := s.out.Write(s.line)
	s.line = s.line[:0]
	return err
}

func restoreProcessError(ctx context.Context, message string) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	return errors.New(message)
}
