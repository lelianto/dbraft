package worker

import (
	"context"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/lelianto/dbraft/internal/audit"
	"github.com/lelianto/dbraft/internal/remote"
)

type Record struct {
	ID          string
	Status      string
	Started     time.Time
	Finished    time.Time
	UploadState string     `json:",omitempty"`
	Deadline    *time.Time `json:",omitempty"`
	Trigger     string     `json:",omitempty"`
	// Destinations holds one result per storage destination when the runner reports them.
	Destinations []remote.DestinationResult `json:",omitempty"`
	UploadPlan   *UploadPlan                `json:",omitempty"`
}

// UploadPlan ties an upload to its staged ciphertext and original destinations.
type UploadPlan struct {
	Destinations []string
	SHA256       string
}

type destinationSink struct {
	results []remote.DestinationResult
	plan    *UploadPlan
}
type destinationSinkKey struct{}

// ReportDestinations records per-destination results for the execution that
// owns ctx. It does nothing outside a worker execution.
func ReportDestinations(ctx context.Context, results []remote.DestinationResult) {
	if sink, ok := ctx.Value(destinationSinkKey{}).(*destinationSink); ok {
		sink.results = slices.Clone(results)
	}
}

// PlanUpload supplies the upload boundary with the staged archive's provenance.
func PlanUpload(ctx context.Context, plan UploadPlan) {
	if sink, ok := ctx.Value(destinationSinkKey{}).(*destinationSink); ok {
		plan.Destinations = slices.Clone(plan.Destinations)
		sink.plan = &plan
	}
}

type backupRunner func(context.Context, string, func() error) error

type Worker struct {
	token    string
	dir      string
	run      backupRunner
	mu       sync.Mutex
	drillMu  sync.Mutex
	delivery atomic.Pointer[Record]
	drained  atomic.Bool
	context  context.Context
	schedule atomic.Pointer[activeSchedule]
}

const (
	executionTimeout = 30 * time.Minute
	maxManualTimeout = 2 * time.Hour
	uploadPending    = "pending"
	uploadStarted    = "started"
)

var idPattern = regexp.MustCompile("^[a-zA-Z0-9_-]{1,100}$")
var deliveryIDPattern = regexp.MustCompile("^smq-[a-f0-9]{64}$")

func New(token, dir string, run backupRunner) (*Worker, error) {
	return NewWithContext(context.Background(), token, dir, run)
}

func NewWithContext(ctx context.Context, token, dir string, run backupRunner) (*Worker, error) {
	if len(token) < 32 || dir == "" || run == nil {
		return nil, errors.New("token, state directory and runner required")
	}
	if e := os.MkdirAll(dir, 0700); e != nil {
		return nil, e
	}
	return &Worker{token: token, dir: dir, run: run, context: ctx}, nil
}

func (w *Worker) Wait() {
	w.mu.Lock()
	w.mu.Unlock()
}
func (w *Worker) ServeHTTP(rw http.ResponseWriter, r *http.Request) {
	if subtle.ConstantTimeCompare([]byte(r.Header.Get("Authorization")), []byte("Bearer "+w.token)) != 1 {
		audit.Record("worker", "worker.auth_denied", r.URL.Path, audit.OutcomeDenied, "invalid worker bearer token")
		http.Error(rw, "unauthorized", 401)
		return
	}
	if r.URL.Path != "/backup" {
		http.NotFound(rw, r)
		return
	}
	if r.Method != http.MethodGet && r.Method != http.MethodPost {
		http.Error(rw, "method not allowed", 405)
		return
	}
	timeout := executionTimeout
	if value := r.Header.Get("X-DBRaft-Timeout-Seconds"); value != "" {
		seconds, err := strconv.Atoi(value)
		if r.Method != http.MethodPost || r.Header.Get("X-SendMQ-Delivery-Id") != "" || err != nil || seconds < 1 || seconds > int(maxManualTimeout/time.Second) {
			http.Error(rw, "invalid backup timeout", http.StatusBadRequest)
			return
		}
		timeout = time.Duration(seconds) * time.Second
	}
	keys := r.Header.Values("Idempotency-Key")
	deliveries := r.Header.Values("X-SendMQ-Delivery-Id")
	if len(keys) > 1 || len(deliveries) > 1 || (len(deliveries) > 0 && (len(keys) > 0 || r.Method != http.MethodPost || deliveries[0] == "")) {
		http.Error(rw, "ambiguous delivery identity", 400)
		return
	}
	id := r.Header.Get("Idempotency-Key")
	if delivery := r.Header.Get("X-SendMQ-Delivery-Id"); delivery != "" && r.Method == http.MethodPost {
		if len(delivery) > 255 || strings.ContainsAny(delivery, ", 	") {
			http.Error(rw, "ambiguous delivery identity", 400)
			return
		}
		sum := sha256.Sum256([]byte(delivery))
		id = "smq-" + hex.EncodeToString(sum[:])
	}
	if r.Method == http.MethodPost && len(deliveries) == 0 && (deliveryIDPattern.MatchString(id) || scheduledIDPattern.MatchString(id)) {
		http.Error(rw, "reserved execution ID", 400)
		return
	}
	if !idPattern.MatchString(id) {
		http.Error(rw, "invalid idempotency key", 400)
		return
	}
	path := filepath.Join(w.dir, id+".json")
	rw.Header().Set("Content-Type", "application/json")
	if r.Method == http.MethodGet {
		// #nosec G703 -- id is strictly validated by idPattern (^[A-Za-z0-9_-]{1,100}$) and joined under w.dir.
		b, e := os.ReadFile(path)
		if e != nil {
			http.Error(rw, "record unavailable", 404)
			return
		}
		rw.Write(b)
		return
	}
	if len(deliveries) > 0 {
		if running := w.delivery.Load(); running != nil && running.ID == id {
			rw.WriteHeader(http.StatusAccepted)
			_ = json.NewEncoder(rw).Encode(running)
			return
		}
	}
	if !w.mu.TryLock() {
		rw.Header().Set("Retry-After", "30")
		http.Error(rw, "worker busy", 503)
		return
	}
	if w.drained.Load() || w.context.Err() != nil {
		w.mu.Unlock()
		http.Error(rw, "worker configuration changing", http.StatusServiceUnavailable)
		return
	}
	background := false
	defer func() {
		if !background {
			w.mu.Unlock()
		}
	}()
	// #nosec G703 -- id is strictly validated by idPattern (^[A-Za-z0-9_-]{1,100}$) and joined under w.dir.
	if b, e := os.ReadFile(path); e == nil {
		var old Record
		if json.Unmarshal(b, &old) != nil || old.ID != id || old.Status != "succeeded" {
			http.Error(rw, "previous execution unresolved or failed; reconcile before new key", 409)
			return
		}
		rw.Write(b)
		return
	} else if !os.IsNotExist(e) {
		http.Error(rw, "state unavailable", 500)
		return
	}
	rec := Record{ID: id, Status: "running", Started: time.Now().UTC()}
	if timeout != executionTimeout {
		deadline := rec.Started.Add(timeout)
		rec.Deadline = &deadline
	}
	if len(deliveries) > 0 {
		rec.UploadState = uploadPending
	}
	if err := saveRecord(w.dir, path, rec, true); err != nil {
		http.Error(rw, "cannot persist execution reservation", 503)
		return
	}
	if len(deliveries) > 0 {
		// An accepted delivery owns the worker slot even if the HTTP client disconnects.
		copy := rec
		w.delivery.Store(&copy)
		background = true
		go func() {
			defer w.mu.Unlock()
			defer w.delivery.Store(nil)
			if _, err := w.finish(w.context, rec, path, w.run); err != nil && w.context.Err() == nil {
				slog.Error("Could not persist backup result", "execution", rec.ID)
			}
		}()
		rw.WriteHeader(http.StatusAccepted)
		_ = json.NewEncoder(rw).Encode(rec)
		return
	}
	rec, err := w.finish(r.Context(), rec, path, w.run)
	if err != nil {
		http.Error(rw, "state write failed", 500)
		return
	}
	if rec.Status != "succeeded" {
		rw.WriteHeader(500)
	}
	_ = json.NewEncoder(rw).Encode(rec)
}

func (w *Worker) finish(ctx context.Context, rec Record, path string, run backupRunner) (Record, error) {
	var cancel context.CancelFunc
	if rec.Deadline == nil {
		ctx, cancel = context.WithTimeout(ctx, executionTimeout)
	} else {
		ctx, cancel = context.WithDeadline(ctx, *rec.Deadline)
	}
	defer cancel()
	sink := &destinationSink{}
	beforeUpload := func() error {
		if rec.UploadState != uploadPending {
			return nil
		}
		rec.UploadState = uploadStarted
		rec.UploadPlan = sink.plan
		return saveRecord(w.dir, path, rec, false)
	}
	err := run(context.WithValue(ctx, destinationSinkKey{}, sink), rec.ID, beforeUpload)
	if sink.results != nil {
		rec.Destinations = sink.results
	}
	if err != nil {
		if w.context.Err() != nil && recoverableExecution(rec) {
			return rec, w.context.Err()
		}
		rec.Status = "failed"
		slog.Error("Backup execution failed", "event", "backup_failed", "execution", rec.ID)
		audit.Record("worker", "worker.backup", rec.ID, audit.OutcomeError, "backup execution failed")
	} else {
		rec.Status = "succeeded"
		audit.Record("worker", "worker.backup", rec.ID, audit.OutcomeSuccess, "backup execution succeeded")
	}
	rec.Finished = time.Now().UTC()
	return rec, saveRecord(w.dir, path, rec, false)
}

func saveRecord(dir, path string, rec Record, create bool) error {
	return saveState(dir, path, rec, create)
}

func saveState(dir, path string, record any, create bool) error {
	tmp, err := os.CreateTemp(dir, ".record-*")
	if err != nil {
		return err
	}
	defer os.Remove(tmp.Name())
	err = json.NewEncoder(tmp).Encode(record)
	if err == nil {
		err = tmp.Sync()
	}
	closeErr := tmp.Close()
	if err = errors.Join(err, closeErr); err != nil {
		return err
	}
	if create {
		err = os.Link(tmp.Name(), path)
	} else {
		// #nosec G703 -- tmp is created inside dir and path is a validated record filename inside dir.
		err = os.Rename(tmp.Name(), path)
	}
	if err != nil {
		return err
	}
	return syncStateDir(dir)
}

func syncStateDir(path string) error {
	dir, err := os.Open(path)
	if err != nil {
		return err
	}
	defer dir.Close()
	return dir.Sync()
}
