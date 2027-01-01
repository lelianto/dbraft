package cli

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"github.com/lelianto/dbraft/internal/backup"
	"github.com/lelianto/dbraft/internal/compression"
	"github.com/lelianto/dbraft/internal/config"
	"github.com/lelianto/dbraft/internal/mongo"
	"github.com/lelianto/dbraft/internal/mysql"
	"github.com/lelianto/dbraft/internal/postgres"
	"github.com/lelianto/dbraft/internal/remote"
	"github.com/lelianto/dbraft/internal/scheduler"
	"github.com/lelianto/dbraft/internal/sqlite"
	"github.com/lelianto/dbraft/internal/worker"
	"io"
	"log/slog"
	"net"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"runtime/debug"
	"strconv"
	"strings"
	"syscall"
	"time"
)

type input struct{ path string }

func (s input) Compression() (compression.Resolved, error) { return compression.ForEngine("files") }

func (s input) Export(ctx context.Context, w io.Writer) (err error) {
	resolved, err := compression.ForEngine("files")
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
	f, err := os.Open(s.path)
	if err != nil {
		return err
	}
	defer f.Close()
	buf := make([]byte, 64*1024)
	for {
		if err := ctx.Err(); err != nil {
			return err
		}
		n, err := f.Read(buf)
		if n > 0 {
			if _, e := w.Write(buf[:n]); e != nil {
				return e
			}
		}
		if err == io.EOF {
			return nil
		}
		if err != nil {
			return err
		}
	}
}
func run() error {
	if len(os.Args) < 2 {
		fmt.Fprint(os.Stderr, usage)
		return fmt.Errorf("command required")
	}
	mode := os.Args[1]
	if mode == "-h" || mode == "--help" || mode == "help" {
		fmt.Print(usage)
		return nil
	}
	if mode == "version" || mode == "--version" {
		return printVersion()
	}
	if mode == "backup" {
		return runBackup(os.Args[2:])
	}
	if mode == "context" {
		return runContext(os.Args[2:])
	}
	if mode == "mcp" {
		return runContextMCP(os.Args[2:])
	}
	if mode == "check-config" {
		return runCheckConfig(os.Args[2:])
	}
	if mode == "serve" {
		return serve()
	}
	if mode == "check-schedule" {
		return checkSchedule(os.Args[2:], os.Stdout)
	}
	if mode == "verify" || mode == "restore-archive" {
		return runRecovery(mode)
	}
	if mode == "recovery-kit" {
		return runRecoveryKit(os.Args[2:])
	}
	if mode == "restore" {
		return runRestore(os.Args[2:])
	}
	if mode == "integrity-scan" {
		return runIntegrityScan(os.Args[2:])
	}
	if mode == "migrate" {
		return runMigrate(os.Args[2:])
	}
	if mode == "migrate-route" || mode == "migrate-cutover" || mode == "migrate-rollback" {
		return runMigrationRoute(mode, os.Args[2:])
	}
	if isRoadmapCommand(mode) {
		return runRoadmapCommand(mode, os.Args[2:], os.Stdout)
	}
	if strings.HasPrefix(mode, "remote-") && validSource(strings.TrimPrefix(mode, "remote-")) {
		return runRemote(mode)
	}
	if mode != "import" && !validSource(mode) {
		return fmt.Errorf("unknown command %q; run dbraft --help", mode)
	}
	fs := flag.NewFlagSet(mode, flag.ContinueOnError)
	in := fs.String("input", "", "existing local export")
	out := fs.String("output", "", "new local backup file")
	dumpOptions := registerDumpFlags(fs, isPostgresSource(mode))
	comp := registerCompressionFlags(fs)
	if err := fs.Parse(os.Args[2:]); err != nil {
		return err
	}
	if err := comp.apply(); err != nil {
		return err
	}
	if *out == "" || fs.NArg() != 0 || (mode == "import" && *in == "") || (mode != "import" && *in != "") {
		return fmt.Errorf("invalid input/output flags; run dbraft %s -h", mode)
	}
	var src backup.Source = input{*in}
	if mode != "import" {
		var err error
		src, err = databaseSourceWithDump(mode, *dumpOptions)
		if err != nil {
			return err
		}
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	progress("Writing local %s backup to %q.\n", mode, *out)
	result, err := backup.Run(ctx, src, *out)
	if err != nil {
		return err
	}
	return printBackup(result)
}
func Main() {
	if err := run(); err != nil && !errors.Is(err, flag.ErrHelp) {
		var childStatus contextRunExit
		if errors.As(err, &childStatus) {
			os.Exit(int(childStatus))
		}
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}

// Version can be set by release builds using -ldflags -X.
var version string

func printVersion() error {
	_, err := fmt.Fprintf(os.Stdout, "DBRaft %s\n", buildVersion())
	return err
}

func buildVersion() string {
	selected := version
	if selected == "" {
		selected = "devel"
		if info, ok := debug.ReadBuildInfo(); ok && info.Main.Version != "" && info.Main.Version != "(devel)" {
			selected = info.Main.Version
		}
	}
	return selected
}

func progress(format string, args ...any) {
	info, err := os.Stderr.Stat()
	if err == nil && info.Mode()&os.ModeCharDevice != 0 {
		fmt.Fprintf(os.Stderr, format, args...)
	}
}

func printBackup(result backup.Result) error {
	if err := json.NewEncoder(os.Stdout).Encode(result); err != nil {
		return err
	}
	progress("Backup completed. Output: %q\n", result.Path)
	return nil
}

func runRemote(mode string) error {
	fs := flag.NewFlagSet(mode, flag.ContinueOnError)
	name := fs.String("name", "", "unique encrypted backup name ending in .age")
	metadata := fs.String("metadata", "", "include provider inventory in an encrypted ZIP: supabase, neon, or mongodb")
	dumpOptions := registerDumpFlags(fs, isPostgresSource(mode))
	comp := registerCompressionFlags(fs)
	if err := fs.Parse(os.Args[2:]); err != nil {
		return err
	}
	if err := comp.apply(); err != nil {
		return err
	}
	if *name == "" || fs.NArg() != 0 {
		return fmt.Errorf("use -name with a unique .age filename; run dbraft %s -h", mode)
	}
	if err := checkBackupTools(strings.TrimPrefix(mode, "remote-")); err != nil {
		return err
	}
	src, err := databaseSourceWithDump(mode, *dumpOptions)
	if err != nil {
		return err
	}
	src, err = withProviderMetadata(src, mode, *metadata)
	if err != nil {
		return err
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	progress("Exporting and encrypting %s.\n", mode)
	result, _, err := runRemoteBackup(ctx, src, *name, nil)
	if err != nil {
		return err
	}
	return printBackup(result)
}

func runRecovery(mode string) error {
	fs := flag.NewFlagSet(mode, flag.ContinueOnError)
	manifest := fs.String("manifest", "", "trusted local manifest")
	identity := fs.String("identity", "", "age identity file")
	output := fs.String("output", "", "new local dump")
	var id string
	var native string
	if mode == "restore-archive" {
		fs.StringVar(&id, "id", "", "backup ID in DBRAFT_REMOTE, without .age")
		fs.StringVar(&native, "native", "", "recover only the database archive: postgres or mongo")
	}
	if err := fs.Parse(os.Args[2:]); err != nil {
		return err
	}
	if mode == "verify" && (fs.NArg() != 0 || *manifest == "") {
		return fmt.Errorf("use -manifest with a signed manifest; run dbraft %s -h", mode)
	}
	if mode == "restore-archive" && (fs.NArg() != 0 || (*manifest == "") == (id == "") || *identity == "" || *output == "") {
		return errors.New("use either -id or -manifest with -identity and -output; run dbraft restore-archive -h")
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	if mode == "verify" {
		m, err := remote.LoadManifest(*manifest)
		if err != nil {
			return err
		}
		return remote.Verify(ctx, m)
	}
	if native != "" && native != "postgres" && native != "mongo" {
		return errors.New("-native must be postgres or mongo")
	}
	var r backup.Result
	var err error
	if native == "" {
		r, err = recoverArchive(ctx, id, *manifest, *identity, *output)
	} else {
		r, err = recoverNativeArchive(ctx, id, *manifest, *identity, *output, native)
	}
	if err != nil {
		return err
	}
	return json.NewEncoder(os.Stdout).Encode(r)
}

func recoverArchive(ctx context.Context, id, manifest, identity, output string) (backup.Result, error) {
	if id != "" {
		catalog := remote.Catalog{Destination: config.Env("REMOTE")}
		return catalog.Restore(ctx, id, identity, output)
	}
	m, err := remote.LoadManifest(manifest)
	if err != nil {
		return backup.Result{}, err
	}
	return remote.RestoreArchive(ctx, m, identity, output)
}

func serve() error {
	source := config.Env("SOURCE")
	if !validSource(source) {
		return fmt.Errorf("DBRAFT_SOURCE must be postgres, supabase, mongo, sqlite, mysql, or mariadb")
	}
	// A worker that cannot back up must not start and report itself healthy.
	if err := checkBackupTools(source); err != nil {
		return err
	}
	schedule, err := workerSchedule()
	if err != nil {
		return err
	}
	stateDir := config.Env("STATE_DIR")
	lock, err := worker.LockStateDirectory(stateDir)
	if err != nil {
		return fmt.Errorf("cannot acquire worker state lock: %w", err)
	}
	defer lock.Close()
	catalog := remote.Catalog{Destination: config.Env("REMOTE")}
	replicas, err := replicaDestinations()
	if err != nil {
		return err
	}
	drill, err := configureRestoreDrill(source, catalog)
	if err != nil {
		return err
	}
	scanSchedule, err := scheduler.Parse(config.Env("INTEGRITY_SCAN_CRON"), config.Env("INTEGRITY_SCAN_INTERVAL"), config.Env("INTEGRITY_SCAN_TIMEZONE"))
	if err != nil {
		return fmt.Errorf("integrity scan schedule: %w", err)
	}
	scanLimit := remote.DefaultScanLimit
	if raw := config.Env("INTEGRITY_SCAN_LIMIT"); raw != "" {
		parsed, convErr := strconv.Atoi(raw)
		if convErr != nil || parsed < 1 || parsed > remote.MaxScanLimit {
			return fmt.Errorf("DBRAFT_INTEGRITY_SCAN_LIMIT must be between 1 and %d", remote.MaxScanLimit)
		}
		scanLimit = parsed
	}
	if scanSchedule != nil && config.Env("MANAGEMENT_TOKEN") == "" {
		return errors.New("scheduled integrity scans require DBRAFT_MANAGEMENT_TOKEN")
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	w, err := worker.NewWithContext(ctx, config.Env("WORKER_TOKEN"), stateDir, func(ctx context.Context, id string, beforeUpload func() error) error {
		_, results, e := runRemoteBackup(ctx, databaseSource(config.Env("SOURCE")), id+".age", beforeUpload)
		worker.ReportDestinations(ctx, results)
		return e
	})
	if err != nil {
		return err
	}
	mux := http.NewServeMux()
	mux.Handle("/backup", w)
	if token := config.Env("MANAGEMENT_TOKEN"); token != "" {
		if len(token) < 32 || token == config.Env("WORKER_TOKEN") {
			return fmt.Errorf("DBRAFT_MANAGEMENT_TOKEN must contain at least 32 characters and differ from DBRAFT_WORKER_TOKEN")
		}
		mux.Handle("/manage/", w.Management(token, catalog))
	}
	addr := config.Env("LISTEN_ADDR")
	if addr == "" {
		addr = "127.0.0.1:8080"
	}
	supervised := config.Env("SUPERVISED") == "1"
	if supervised && addr != "127.0.0.1:0" {
		return errors.New("supervised workers require a dynamic loopback address")
	}
	if dir := config.Env("EPHEMERAL_DIR"); supervised && dir != "" {
		parent, err := filepath.EvalSymlinks(filepath.Dir(dir))
		temp, tempErr := filepath.EvalSymlinks(os.TempDir())
		info, statErr := os.Lstat(dir)
		if err != nil || tempErr != nil || statErr != nil || parent != temp || !strings.HasPrefix(filepath.Base(dir), "dbraft-worker-") ||
			!info.IsDir() || info.Mode().Perm()&0077 != 0 {
			return errors.New("invalid supervised worker credential directory")
		}
		defer os.RemoveAll(dir)
	}
	srv := &http.Server{Addr: addr, Handler: mux, ReadHeaderTimeout: 5 * time.Second, ReadTimeout: 10 * time.Second, WriteTimeout: 121 * time.Minute, IdleTimeout: 30 * time.Second}
	listener, err := net.Listen("tcp", addr)
	if err != nil {
		return err
	}
	defer listener.Close()
	verify := func(ctx context.Context, destination, id string) (string, error) {
		return (remote.Catalog{Destination: destination}).Reconcile(ctx, id)
	}
	done, err := w.StartRecovery(ctx, reconcileDestinations(append([]string{catalog.Destination}, replicas...), verify))
	if err != nil {
		stop()
		return err
	}
	scheduledDone := make(chan struct{})
	go func() {
		defer close(scheduledDone)
		if schedule == nil {
			return
		}
		select {
		case <-ctx.Done():
			return
		case <-done:
			w.RunSchedule(schedule)
		}
	}()
	scanDone := make(chan struct{})
	go func() {
		defer close(scanDone)
		if scanSchedule == nil {
			return
		}
		select {
		case <-ctx.Done():
			return
		case <-done:
			scanSchedule.Run(ctx, func(at time.Time) {
				w.RunScheduledIntegrityScan(at, catalog, scanLimit)
			})
		}
	}()
	drillDone := make(chan struct{})
	go func() {
		defer close(drillDone)
		if drill == nil {
			return
		}
		select {
		case <-ctx.Done():
		case <-done:
			// Backup and drill intervals start together. Anchor drills slightly
			// later so a backup due at the same moment takes the worker first.
			drill.schedule.RunFrom(ctx, time.Now().Add(time.Second), func(at time.Time) {
				if err := w.RunRestoreDrill(at, drill.objectives, drill.run); err != nil {
					slog.Error("Could not record scheduled restore drill", "slot", at.UTC())
				}
			})
		}
	}()
	defer func() {
		stop()
		<-scheduledDone
		<-scanDone
		<-drillDone
		<-done
		w.Wait()
	}()
	go func() {
		<-ctx.Done()
		_ = srv.Close()
	}()
	if supervised {
		go func() {
			_, _ = io.Copy(io.Discard, os.Stdin)
			stop()
		}()
		if _, err := fmt.Fprintln(os.Stdout, listener.Addr()); err != nil {
			return err
		}
	}
	err = srv.Serve(listener)
	if ctx.Err() != nil && errors.Is(err, http.ErrServerClosed) {
		return nil
	}
	return err
}

func validSource(source string) bool {
	switch source {
	case "postgres", "supabase", "mongo", "sqlite", "mysql", "mariadb":
		return true
	}
	return false
}

func databaseSource(mode string) backup.Source {
	source := strings.TrimPrefix(mode, "remote-")
	switch source {
	case "mongo":
		return mongo.Source{}
	case "sqlite":
		return sqlite.Source{}
	case "mysql", "mariadb":
		return mysql.Source{MariaDB: source == "mariadb"}
	}
	return postgres.Source{Supabase: source == "supabase"}
}
