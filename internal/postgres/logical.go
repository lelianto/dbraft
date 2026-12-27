package postgres

import (
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"regexp"
	"strconv"
	"strings"
)

// BackupMode selects the logical scope exported by pg_dump.
type BackupMode string

const (
	ModeFull             BackupMode = "full"
	ModeDataOnly         BackupMode = "data-only"
	ModeSchemaOnly       BackupMode = "schema-only"
	ModeSelective        BackupMode = "selective"
	ModeProviderSpecific BackupMode = "provider-specific"
)

var pgIdentifierPattern = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_$]*(\.[A-Za-z_][A-Za-z0-9_$]*)?$`)

// DumpOptions configures logical PostgreSQL exports using native pg_dump.
type DumpOptions struct {
	Mode                BackupMode
	Schemas             []string
	Tables              []string
	ExcludeTables       []string
	ManagedService      bool
	IncludeBlobs        bool
	IncludeRoles        bool
	NoOwner             bool
	NoPrivileges        bool
	IncludeDependencies bool
	CompressionLevel    *int
}

// RestoreOptions configures native pg_restore execution into a clean target.
type RestoreOptions struct {
	ArchivePath         string
	TargetVerifiedEmpty bool
	ManagedService      bool
	SingleTransaction   bool
	NoOwner             bool
	NoPrivileges        bool
	Jobs                int
	Schemas             []string
	Tables              []string
}

func validateIdentifier(name string) error {
	if !pgIdentifierPattern.MatchString(name) {
		return fmt.Errorf("invalid PostgreSQL identifier %q", name)
	}
	return nil
}

// BuildDumpArgs validates options and constructs deterministic pg_dump flags.
func BuildDumpArgs(opts DumpOptions) ([]string, error) {
	if len(opts.Schemas) > 0 && len(opts.Tables) > 0 {
		return nil, errors.New("schema and table selectors cannot be combined")
	}
	if opts.IncludeDependencies {
		if len(opts.Schemas)+len(opts.Tables) == 0 || len(opts.ExcludeTables) != 0 || opts.IncludeBlobs {
			return nil, errors.New("including dependencies requires schema or table selectors without table exclusions or large objects")
		}
		for _, table := range opts.Tables {
			if !strings.Contains(table, ".") {
				return nil, fmt.Errorf("including dependencies requires a schema-qualified table name: %q", table)
			}
		}
	}
	mode := opts.Mode
	if mode == "" {
		mode = ModeFull
	}
	args := []string{"--format=custom", "--no-password"}
	if opts.CompressionLevel != nil {
		if *opts.CompressionLevel < 0 || *opts.CompressionLevel > 9 {
			return nil, errors.New("compression level must be from 0 to 9")
		}
		args = append(args, fmt.Sprintf("--compress=%d", *opts.CompressionLevel))
	}
	switch mode {
	case ModeFull, ModeProviderSpecific:
		// Full custom archive includes schemas, tables, indexes, constraints,
		// sequences, views, functions, triggers, procedures, custom types/enums, and RLS.
	case ModeDataOnly:
		args = append(args, "--data-only")
	case ModeSchemaOnly:
		args = append(args, "--schema-only")
	case ModeSelective:
		if len(opts.Schemas) == 0 && len(opts.Tables) == 0 {
			return nil, errors.New("selective mode requires at least one schema or table")
		}
	default:
		return nil, fmt.Errorf("unsupported backup mode %q", mode)
	}

	if opts.IncludeBlobs {
		args = append(args, "--blobs")
	}
	if opts.ManagedService || opts.NoOwner {
		args = append(args, "--no-owner")
	}
	if opts.ManagedService || opts.NoPrivileges {
		args = append(args, "--no-privileges")
	}

	if len(opts.Schemas) > 0 || len(opts.Tables) > 0 {
		args = append(args, "--strict-names")
	}
	for _, schema := range opts.Schemas {
		if strings.Contains(schema, ".") {
			return nil, fmt.Errorf("expected an unqualified PostgreSQL schema name, got %q", schema)
		}
		if err := validateIdentifier(schema); err != nil {
			return nil, err
		}
		args = append(args, "--schema="+dumpPattern(schema))
	}
	for _, table := range opts.Tables {
		if err := validateIdentifier(table); err != nil {
			return nil, err
		}
		schema, name, qualified := strings.Cut(table, ".")
		pattern := dumpPattern(schema)
		if qualified {
			pattern += "." + dumpPattern(name)
		}
		args = append(args, "--table="+pattern)
	}
	for _, table := range opts.ExcludeTables {
		if err := validateIdentifier(table); err != nil {
			return nil, err
		}
		args = append(args, `--exclude-table="`+strings.ReplaceAll(table, ".", `"."`)+`"`)
	}
	return args, nil
}

func dumpPattern(name string) string {
	return `"` + strings.ReplaceAll(name, `"`, `""`) + `"`
}

// BuildRestoreArgs validates options and constructs deterministic pg_restore flags.
func BuildRestoreArgs(opts RestoreOptions) ([]string, error) {
	if strings.TrimSpace(opts.ArchivePath) == "" {
		return nil, errors.New("archive path required")
	}
	if strings.HasPrefix(opts.ArchivePath, "-") {
		return nil, errors.New("invalid archive path")
	}
	if !opts.TargetVerifiedEmpty {
		return nil, errors.New("refusing to restore into a target not verified empty")
	}
	if opts.Jobs < 0 || opts.Jobs > 32 {
		return nil, errors.New("restore jobs must be between 0 and 32")
	}
	args := []string{"--no-password", "--exit-on-error"}
	if opts.ManagedService || opts.NoOwner {
		args = append(args, "--no-owner")
	}
	if opts.ManagedService || opts.NoPrivileges {
		args = append(args, "--no-privileges")
	}
	if opts.SingleTransaction {
		args = append(args, "--single-transaction")
	}
	if opts.Jobs > 1 {
		args = append(args, "--jobs="+strconv.Itoa(opts.Jobs))
	}
	for _, schema := range opts.Schemas {
		if err := validateIdentifier(schema); err != nil {
			return nil, err
		}
		args = append(args, "--schema="+schema)
	}
	for _, table := range opts.Tables {
		if err := validateIdentifier(table); err != nil {
			return nil, err
		}
		args = append(args, "--table="+table)
	}
	args = append(args, opts.ArchivePath)
	return args, nil
}

// Restore executes native pg_restore using explicit libpq TLS verification settings.
func Restore(ctx context.Context, opts RestoreOptions) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	args, err := BuildRestoreArgs(opts)
	if err != nil {
		return err
	}
	for _, key := range []string{"PGHOST", "PGUSER", "PGDATABASE", "PGPASSFILE", "PGSSLROOTCERT"} {
		if os.Getenv(key) == "" {
			return fmt.Errorf("%s required", key)
		}
	}
	if os.Getenv("PGPASSWORD") != "" || os.Getenv("PGSERVICE") != "" {
		return errors.New("use PGPASSFILE and explicit connection settings")
	}
	cmd := exec.CommandContext(ctx, "pg_restore", args...)
	env := []string{}
	for _, v := range os.Environ() {
		if !strings.HasPrefix(v, "PG") {
			env = append(env, v)
		}
	}
	for _, key := range []string{"PGHOST", "PGHOSTADDR", "PGPORT", "PGUSER", "PGDATABASE", "PGPASSFILE", "PGSSLROOTCERT", "PGCHANNELBINDING"} {
		if v := os.Getenv(key); v != "" {
			env = append(env, key+"="+v)
		}
	}
	cmd.Env = append(env, "PGSSLMODE=verify-full", "PGCONNECT_TIMEOUT=15", "PGGSSENCMODE=disable")
	cmd.Stderr = io.Discard
	if err := cmd.Run(); err != nil {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		return fmt.Errorf("pg_restore failed: %w", err)
	}
	return nil
}

// ProviderLimitations documents known managed-service restore/backup boundaries.
func ProviderLimitations(provider string) []string {
	switch strings.ToLower(strings.TrimSpace(provider)) {
	case "supabase":
		return []string{
			"Global cluster roles and superuser privileges cannot be restored on hosted Supabase.",
			"Managed schemas (auth, storage, realtime, extensions) require provider-specific APIs or owner exclusions.",
			"Direct WAL archiving and physical PITR remain provider-managed.",
		}
	case "neon":
		return []string{
			"Superuser roles and cluster-level pg_hba/postgresql.conf settings are managed by Neon.",
			"Branch hierarchy and endpoint metadata must be exported via the Neon API separately from pg_dump.",
			"Physical WAL streams are managed by Neon storage pageservers.",
		}
	case "rds", "aurora":
		return []string{
			"Superuser role (rdsadmin) and host-level filesystem configuration cannot be dumped or restored.",
			"Custom extensions require allow-listing in DB parameter groups.",
			"Physical snapshots and WAL archiving use AWS RDS APIs rather than pg_dump.",
		}
	default:
		return []string{
			"Logical pg_dump/pg_restore requires pg_dump major version >= target server major version.",
		}
	}
}
