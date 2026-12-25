package mysql

import (
	"context"
	"errors"
	"fmt"
	"github.com/lelianto/dbraft/internal/compression"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"

	"github.com/lelianto/dbraft/internal/config"
)

// Source exports a MySQL or MariaDB database with mysqldump or mariadb-dump.
type Source struct {
	MariaDB bool
}

var databaseNamePattern = regexp.MustCompile(`^[A-Za-z0-9_]{1,64}$`)

// FindDumpTool resolves the dump binary on PATH for MySQL or MariaDB.
func FindDumpTool(mariadb bool) (string, error) {
	candidates := []string{"mysqldump", "mariadb-dump"}
	if mariadb {
		candidates = []string{"mariadb-dump", "mysqldump"}
	}
	for _, name := range candidates {
		if path, err := exec.LookPath(name); err == nil {
			return path, nil
		}
	}
	return "", fmt.Errorf("neither %s nor %s found on PATH", candidates[0], candidates[1])
}

func configFile() (string, error) {
	raw := config.Env("MYSQL_CONFIG")
	if raw == "" {
		return "", errors.New("DBRAFT_MYSQL_CONFIG required")
	}
	path, err := filepath.Abs(raw)
	if err != nil {
		return "", err
	}
	info, err := os.Stat(path)
	if err != nil {
		return "", err
	}
	if !info.Mode().IsRegular() || info.Mode().Perm()&0077 != 0 {
		return "", errors.New("MySQL config must be a private regular file")
	}
	return path, nil
}

func databaseName() (string, error) {
	name := config.Env("MYSQL_DATABASE")
	if !databaseNamePattern.MatchString(name) {
		return "", errors.New("DBRAFT_MYSQL_DATABASE must be a valid database name")
	}
	return name, nil
}

// cleanEnv removes MySQL client environment variables so connection settings
// come only from the private defaults file.
func cleanEnv() []string {
	env := []string{}
	for _, value := range os.Environ() {
		key, _, _ := strings.Cut(value, "=")
		upper := strings.ToUpper(key)
		if strings.HasPrefix(upper, "MYSQL_") || strings.HasPrefix(upper, "MARIADB_") ||
			strings.HasPrefix(upper, "DBRAFT_MYSQL_") || strings.HasPrefix(upper, "BACKUP_MYSQL_") {
			continue
		}
		env = append(env, value)
	}
	return env
}

func isMariaDB(ctx context.Context, dumpTool string, env []string) bool {
	if strings.Contains(strings.ToLower(filepath.Base(dumpTool)), "mariadb") {
		return true
	}
	cmd := exec.CommandContext(ctx, dumpTool, "--version")
	cmd.Env = env
	output, err := cmd.Output()
	return err == nil && strings.Contains(strings.ToLower(string(output)), "mariadb")
}

func (s Source) Compression() (compression.Resolved, error) { return compression.ForEngine("mysql") }

func (s Source) Export(ctx context.Context, w io.Writer) (err error) {
	resolved, err := compression.ForEngine("mysql")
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
	if err := ctx.Err(); err != nil {
		return err
	}
	configPath, err := configFile()
	if err != nil {
		return err
	}
	name, err := databaseName()
	if err != nil {
		return err
	}
	dumpTool, err := FindDumpTool(s.MariaDB)
	if err != nil {
		return err
	}
	env := cleanEnv()
	args := []string{
		"--defaults-file=" + configPath,
		"--single-transaction",
		"--routines",
		"--events",
		"--triggers",
		"--hex-blob",
		"--no-tablespaces",
		"--default-character-set=utf8mb4",
	}
	// --set-gtid-purged is available in MySQL but not in MariaDB.
	if !isMariaDB(ctx, dumpTool, env) {
		args = append(args, "--set-gtid-purged=OFF")
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	args = append(args, name)
	cmd := exec.CommandContext(ctx, dumpTool, args...)
	cmd.Env = env
	cmd.Stdout = w
	// Do not emit raw server errors, which may contain sensitive information.
	cmd.Stderr = io.Discard
	if err := cmd.Run(); err != nil {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		return fmt.Errorf("mysqldump failed: %w", err)
	}
	return nil
}
