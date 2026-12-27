package cli

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"os"
	"os/exec"
	"os/signal"
	"strings"
	"syscall"
	"time"

	"github.com/lelianto/dbraft/internal/backup"
	"github.com/lelianto/dbraft/internal/config"
	"github.com/lelianto/dbraft/internal/mysql"
	"github.com/lelianto/dbraft/internal/remote"
)

const usage = `DBRaft — Back up on your terms.

Usage: dbraft <command> [flags]

  postgres, supabase, mongo, sqlite, mysql, mariadb
                    Export a database to a local file
  import            Copy an existing export to a new local file
  backup            Export, encrypt, upload, and verify a database backup
  context           Capture, hand off, and back up coding-agent context
  mcp               Serve a project's context timeline over read-only MCP stdio
  check-config      Check the tools and settings for encrypted backups
  check-schedule    Validate a cron expression, backup interval, or schedule preset
  verify            Verify a remote archive using its signed manifest
  recovery-kit      Build a downloadable offline disaster recovery kit ZIP
  restore-archive   Recover a local database dump from an encrypted backup
  restore           Restore an encrypted PostgreSQL backup into an empty database
  integrity-scan    Verify every stored backup archive and signed manifest
  migrate           Migrate PostgreSQL with masking and pre-commit reconciliation
  migrate-route     Initialize the migration service file on the source
  migrate-cutover   Switch the migration service file to the reconciled target
  migrate-rollback  Switch the migration service file back to the source
  serve             Run the backup worker
  remote-postgres, remote-supabase, remote-mongo,
  remote-sqlite, remote-mysql, remote-mariadb
                    Run an encrypted backup with an explicit name
  adapters          List registered universal data resilience adapters
  scope             Print the P0/P1/P2 database object coverage matrix
  migrate-check     Run a dry-run cross-provider migration compatibility check
  iac               Render Terraform, Kubernetes CRD, or GitHub Actions policy
  odrs-spec         Print Open Data Resilience Standard (odrs/v1) metadata
  mcp-check         Verify scoped MCP JSON-RPC tool discovery
  version           Print the DBRaft version

Run dbraft <command> -h for options on export and recovery commands.
`

func runBackup(args []string) error {
	flags := flag.NewFlagSet("backup", flag.ContinueOnError)
	source := flags.String("source", "", "database engine: postgres, supabase, mongo, sqlite, mysql, or mariadb")
	timeout := flags.Duration("timeout", 30*time.Minute, "deadline for export, upload, and verification")
	metadata := flags.String("metadata", "", "include provider inventory in an encrypted ZIP: supabase, neon, or mongodb")
	dumpOptions := registerDumpFlags(flags, true)
	compression := registerCompressionFlags(flags)
	if err := flags.Parse(args); err != nil {
		return err
	}
	if flags.NArg() != 0 || *timeout <= 0 {
		return errors.New("backup accepts flags only and requires a positive -timeout")
	}

	if !validSource(*source) {
		return errors.New("-source must be postgres, supabase, mongo, sqlite, mysql, or mariadb")
	}
	src, err := databaseSourceWithDump(*source, *dumpOptions)
	if err != nil {
		return err
	}
	profile, err := parseCompression(compression.mode, compression.level)
	if err != nil {
		return err
	}
	src, manifestCompression := compressSource(src, profile)
	src, err = withProviderMetadata(src, *source, *metadata)
	if err != nil {
		return err
	}
	if err := checkBackupTools(*source); err != nil {
		return err
	}

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	ctx, cancel := context.WithTimeout(ctx, *timeout)
	defer cancel()

	var random [16]byte
	if _, err := rand.Read(random[:]); err != nil {
		return fmt.Errorf("generate backup name: %w", err)
	}
	name := *source + "-" + time.Now().UTC().Format("20060102T150405Z") + "-" + hex.EncodeToString(random[:]) + ".age"
	progress("Exporting and encrypting %s for remote backup.\n", *source)
	result, err := remote.RunWithOptions(ctx, src, config.Env("AGE_RECIPIENT"), config.Env("REMOTE"), name, remote.RunOptions{Compression: manifestCompression})
	if err != nil {
		if ctx.Err() != nil {
			return fmt.Errorf("backup interrupted (%w): %w", ctx.Err(), err)
		}
		return err
	}
	err = json.NewEncoder(os.Stdout).Encode(struct {
		backup.Result
		Manifest string
		ID       string
	}{Result: result, Manifest: result.Path + ".json", ID: strings.TrimSuffix(name, ".age")})
	if err == nil {
		progress("Backup verified. Output: %q\n", result.Path)
	}
	return err
}

func runCheckConfig(args []string) error {
	flags := flag.NewFlagSet("check-config", flag.ContinueOnError)
	source := flags.String("source", "", "database engine: postgres, supabase, mongo, sqlite, mysql, or mariadb")
	timeout := flags.Duration("timeout", 10*time.Second, "deadline for configuration checks")
	compression := registerCompressionFlags(flags)
	if err := flags.Parse(args); err != nil {
		return err
	}
	if flags.NArg() != 0 || *timeout <= 0 {
		return errors.New("check-config accepts flags only and requires a positive -timeout")
	}
	if _, err := parseCompression(compression.mode, compression.level); err != nil {
		return err
	}
	if err := checkBackupTools(*source); err != nil {
		return err
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	ctx, cancel := context.WithTimeout(ctx, *timeout)
	defer cancel()
	if err := remote.CheckConfig(ctx, config.Env("AGE_RECIPIENT"), config.Env("REMOTE")); err != nil {
		return err
	}
	_, err := fmt.Fprintln(os.Stdout, "Encrypted backup configuration checks passed.")
	return err
}

func checkBackupTools(source string) error {
	var tools []string
	switch source {
	case "postgres", "supabase":
		tools = []string{"pg_dump"}
	case "mongo":
		tools = []string{"mongodump"}
	case "sqlite":
		tools = []string{"sqlite3"}
	case "mysql", "mariadb":
		if _, err := mysql.FindDumpTool(source == "mariadb"); err != nil {
			return fmt.Errorf("backup requires mysqldump or mariadb-dump on PATH: %w", err)
		}
	default:
		return errors.New("-source must be postgres, supabase, mongo, sqlite, mysql, or mariadb")
	}
	for _, tool := range append(tools, "age", "rclone") {
		if _, err := exec.LookPath(tool); err != nil {
			return fmt.Errorf("backup requires %s on PATH: %w", tool, err)
		}
	}
	return nil
}
