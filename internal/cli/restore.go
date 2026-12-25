package cli

import (
	"archive/zip"
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"slices"
	"syscall"
	"time"

	"github.com/lelianto/dbraft/internal/backup"
	"github.com/lelianto/dbraft/internal/postgres"
)

func runRestore(args []string) error {
	flags := flag.NewFlagSet("restore", flag.ContinueOnError)
	id := flags.String("id", "", "backup ID in DBRAFT_REMOTE, without .age")
	manifest := flags.String("manifest", "", "trusted local manifest")
	identity := flags.String("identity", "", "age identity file")
	target := flags.String("target-db", "", "explicit name of an existing empty PostgreSQL database")
	timeout := flags.Duration("timeout", 30*time.Minute, "deadline for recovery and database restore")
	if err := flags.Parse(args); err != nil {
		return err
	}
	if flags.NArg() != 0 || (*id == "") == (*manifest == "") || *identity == "" || *target == "" || *timeout <= 0 {
		return errors.New("restore requires either -id or -manifest, plus -identity, -target-db, and a positive -timeout")
	}
	for _, tool := range []string{"pg_restore", "psql"} {
		if _, err := exec.LookPath(tool); err != nil {
			return fmt.Errorf("restore requires %s on PATH: %w", tool, err)
		}
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	ctx, cancel := context.WithTimeout(ctx, *timeout)
	defer cancel()

	dir, err := os.MkdirTemp("", "dbraft-restore-*")
	if err != nil {
		return err
	}
	defer os.RemoveAll(dir)
	path := filepath.Join(dir, "archive")
	if _, err := recoverArchive(ctx, *id, *manifest, *identity, path); err != nil {
		return err
	}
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
	if err := postgres.RestoreIntoEmpty(ctx, *target, dump); err != nil {
		return err
	}
	return json.NewEncoder(os.Stdout).Encode(struct {
		Database string
		Restored bool
	}{Database: *target, Restored: true})
}

func postgresDump(file *os.File) (io.ReadCloser, error) {
	return nativeDump(file, []string{"database.dump"}, "PGDMP")
}

func nativeDump(file *os.File, names []string, magics ...string) (io.ReadCloser, error) {
	const invalid = "archive does not contain the expected native database dump"
	raw := bufio.NewReader(file)
	if hasMagic(raw, magics) {
		return io.NopCloser(raw), nil
	}
	info, err := file.Stat()
	if err != nil {
		return nil, err
	}
	archive, err := zip.NewReader(file, info.Size())
	if err != nil || len(archive.File) != 2 {
		return nil, errors.New(invalid)
	}
	var dump *zip.File
	var hasMetadata bool
	for _, entry := range archive.File {
		if slices.Contains(names, entry.Name) {
			dump = entry
		} else if entry.Name == "provider-metadata.json" {
			hasMetadata = true
		}
	}
	if dump == nil || !hasMetadata {
		return nil, errors.New(invalid)
	}
	entry, err := dump.Open()
	if err != nil {
		return nil, err
	}
	reader := bufio.NewReader(entry)
	if !hasMagic(reader, magics) {
		_ = entry.Close()
		return nil, errors.New(invalid)
	}
	return struct {
		io.Reader
		io.Closer
	}{reader, entry}, nil
}

func hasMagic(r *bufio.Reader, magics []string) bool {
	for _, magic := range magics {
		if prefix, err := r.Peek(len(magic)); err == nil && string(prefix) == magic {
			return true
		}
	}
	return false
}

type nativeArchive struct {
	path          string
	names, magics []string
}

func (s nativeArchive) Export(ctx context.Context, out io.Writer) error {
	f, err := os.Open(s.path)
	if err != nil {
		return err
	}
	defer f.Close()
	dump, err := nativeDump(f, s.names, s.magics...)
	if err != nil {
		return err
	}
	defer dump.Close()
	_, err = io.Copy(out, contextReader{ctx: ctx, reader: dump})
	return err
}

type contextReader struct {
	ctx    context.Context
	reader io.Reader
}

func (r contextReader) Read(p []byte) (int, error) {
	if err := r.ctx.Err(); err != nil {
		return 0, err
	}
	return r.reader.Read(p)
}

func recoverNativeArchive(ctx context.Context, id, manifest, identity, output, engine string) (backup.Result, error) {
	dir, err := os.MkdirTemp("", "dbraft-native-*")
	if err != nil {
		return backup.Result{}, err
	}
	defer os.RemoveAll(dir)
	archive := nativeArchive{path: filepath.Join(dir, "archive"), names: []string{"database.dump"}, magics: []string{"PGDMP"}}
	if engine == "mongo" {
		// A gzip stream, or the mongodump archive magic number when compression is off.
		archive.names, archive.magics = []string{"database.archive.gz", "database.archive"}, []string{"\x1f\x8b\x08", "\x6d\xe2\x99\x81"}
	}
	if _, err := recoverArchive(ctx, id, manifest, identity, archive.path); err != nil {
		return backup.Result{}, err
	}
	return backup.Run(ctx, archive, output)
}
