package cli

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"

	"github.com/lelianto/dbraft/internal/config"
	"github.com/lelianto/dbraft/internal/postgres"
	"github.com/lelianto/dbraft/internal/remote"
	"github.com/lelianto/dbraft/internal/scheduler"
)

const drillPGPrefix = "DBRAFT_RESTORE_DRILL_"

type restoreDrill struct {
	schedule *scheduler.Schedule
	source   string
	admin    postgres.Connection
	identity string
	query    string
	catalog  remote.Catalog
}

func configureRestoreDrill(source string, catalog remote.Catalog) (*restoreDrill, error) {
	schedule, err := scheduler.Parse(config.Env("RESTORE_DRILL_CRON"), config.Env("RESTORE_DRILL_INTERVAL"), config.Env("RESTORE_DRILL_TIMEZONE"))
	if err != nil {
		return nil, fmt.Errorf("restore drill schedule: %w", err)
	}
	if schedule == nil {
		return nil, nil
	}
	if (source != "postgres" && source != "sqlite") || config.Env("SUPERVISED") == "1" || config.Env("MANAGEMENT_TOKEN") == "" {
		return nil, errors.New("restore drills require a standalone PostgreSQL or SQLite worker with a management token")
	}
	identity := config.Env("RESTORE_DRILL_IDENTITY")
	query := strings.TrimSpace(config.Env("RESTORE_DRILL_CHECK"))
	if identity == "" || query == "" || len(query) > 8192 || !strings.HasPrefix(strings.ToUpper(query), "SELECT ") {
		return nil, errors.New("restore drills require an age identity and a scalar boolean SELECT check")
	}
	drill := &restoreDrill{
		schedule: schedule,
		source:   source,
		identity: identity,
		query:    query,
		catalog:  catalog,
	}
	if source == "postgres" {
		for _, key := range []string{"PGHOST", "PGPORT", "PGUSER", "PGPASSFILE", "PGSSLROOTCERT", "PGDATABASE"} {
			if os.Getenv(drillPGPrefix+key) == "" {
				return nil, fmt.Errorf("%s%s is required for scheduled restore drills", drillPGPrefix, key)
			}
		}
		drill.admin = postgres.Connection{Prefix: drillPGPrefix, Database: os.Getenv(drillPGPrefix + "PGDATABASE")}
	}
	return drill, nil
}

func (d *restoreDrill) run(ctx context.Context, id string) (err error) {
	dir, err := os.MkdirTemp("", "dbraft-drill-*")
	if err != nil {
		return err
	}
	defer func() { err = errors.Join(err, os.RemoveAll(dir)) }()
	path := filepath.Join(dir, "archive")
	const maxArchiveBytes = 10 << 30
	if _, err := d.catalog.RestoreBounded(ctx, id, d.identity, path, maxArchiveBytes); err != nil {
		return err
	}
	if d.source == "sqlite" {
		// The recovered archive is a directly usable database. Check integrity
		// and the application's invariant without opening the source database.
		sql := "PRAGMA integrity_check(1); WITH result(value) AS (" + d.query +
			") SELECT count(*) = 1 AND sum(typeof(value) = 'integer' AND value = 1) = 1 FROM result;"
		cmd := exec.CommandContext(ctx, "sqlite3", "-batch", "-bail", "-readonly", "-noheader",
			"-init", os.DevNull, path, sql)
		output, err := cmd.Output()
		if err != nil || strings.ReplaceAll(strings.TrimSpace(string(output)), "\r\n", "\n") != "ok\n1" {
			return errors.New("SQLite restore integrity or validation check failed")
		}
		return ctx.Err()
	}
	return d.runPostgres(ctx, path)
}

func (d *restoreDrill) runPostgres(ctx context.Context, path string) (err error) {
	file, err := os.Open(path)
	if err != nil {
		return err
	}
	defer file.Close()
	dump, err := postgresDump(file)
	if err != nil {
		return err
	}
	defer dump.Close()

	var nonce [16]byte
	if _, err := rand.Read(nonce[:]); err != nil {
		return err
	}
	name := "dbraft_drill_" + hex.EncodeToString(nonce[:])
	identifier := postgres.QuoteIdentifier(name)
	if err := d.admin.SQL(ctx, strings.NewReader("CREATE DATABASE "+identifier+" TEMPLATE template0;\n"), io.Discard); err != nil {
		slog.Warn("Could not confirm creation of temporary restore database", "database", name)
		return err
	}
	slog.Info("Created temporary restore database", "database", name)
	defer func() {
		// Cleanup also runs when the restore deadline or worker context expires.
		cleanup, cancel := context.WithTimeout(context.WithoutCancel(ctx), 15*time.Second)
		defer cancel()
		dropErr := d.admin.SQL(cleanup, strings.NewReader("DROP DATABASE "+identifier+";\n"), io.Discard)
		if dropErr != nil {
			slog.Error("Could not remove temporary restore database", "database", name)
		}
		err = errors.Join(err, dropErr)
	}()
	target := postgres.Connection{Prefix: d.admin.Prefix, Database: name}
	if err := target.Restore(ctx, dump, nil); err != nil {
		return err
	}
	// The operator supplies trusted SQL. Require exactly one true boolean
	// after the restore commits, with the validation transaction read-only.
	rows := 0
	err = target.Rows(ctx, "BEGIN READ ONLY;\nSELECT ("+d.query+") IS TRUE", func(value string) error {
		rows++
		if rows != 1 || value != "t" {
			return errors.New("restore validation did not return true")
		}
		return nil
	})
	if err == nil && rows != 1 {
		err = errors.New("restore validation did not return one result")
	}
	return err
}
