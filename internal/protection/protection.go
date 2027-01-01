// Package protection implements Plan Utama 3: Database Protection, covering
// immutable object-lock vaults, multi-destination encrypted replication,
// isolated DR drills with RPO/RTO tracking, and compliance evidence reports.
package protection

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"sync"
	"time"

	"github.com/lelianto/dbraft/internal/storage"
)

var (
	ErrObjectLocked      = errors.New("object is protected by an active immutability retention lock")
	ErrSharedCredentials = errors.New("multi-destination replication requires independent credentials per destination")
)

type LockMode string

const (
	LockGovernance LockMode = "governance"
	LockCompliance LockMode = "compliance"
)

type LockPolicy struct {
	Mode        LockMode
	RetainUntil time.Time
	LegalHold   bool
}

// ImmutableVault wraps a storage.Backend with fail-closed retention lock checks.
type ImmutableVault struct {
	mu      sync.RWMutex
	backend storage.Backend
	locks   map[string]LockPolicy
}

func NewImmutableVault(backend storage.Backend) *ImmutableVault {
	return &ImmutableVault{
		backend: backend,
		locks:   make(map[string]LockPolicy),
	}
}

func (v *ImmutableVault) PutLocked(ctx context.Context, spec storage.ObjectSpec, r io.Reader, policy LockPolicy) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	if policy.Mode != LockGovernance && policy.Mode != LockCompliance {
		return fmt.Errorf("invalid lock mode %q", policy.Mode)
	}
	if policy.RetainUntil.IsZero() {
		return errors.New("retention expiry timestamp required")
	}
	if err := v.backend.PutEncrypted(ctx, spec, r); err != nil {
		return err
	}
	v.mu.Lock()
	v.locks[spec.Key] = policy
	v.mu.Unlock()
	return nil
}

// DeleteAt deletes an object only if its retention lock permits deletion at the given timestamp.
func (v *ImmutableVault) DeleteAt(ctx context.Context, key string, now time.Time, governanceBypass bool) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	v.mu.Lock()
	defer v.mu.Unlock()
	if policy, locked := v.locks[key]; locked {
		if policy.LegalHold {
			return fmt.Errorf("%w: legal hold active", ErrObjectLocked)
		}
		if now.Before(policy.RetainUntil) {
			if policy.Mode == LockCompliance || !governanceBypass {
				return fmt.Errorf("%w: locked in %s mode until %s", ErrObjectLocked, policy.Mode, policy.RetainUntil.Format(time.RFC3339))
			}
		}
	}
	if err := v.backend.Delete(ctx, key); err != nil {
		return err
	}
	delete(v.locks, key)
	return nil
}

type Destination struct {
	Name         string
	CredentialID string
	Backend      storage.Backend
}

type ReplicationResult struct {
	Succeeded []string          `json:"succeeded"`
	Failed    map[string]string `json:"failed,omitempty"`
}

// ReplicateEncrypted fans out an encrypted backup artifact across multiple
// destinations in memory. Real backups use remote.RunWithReplicas, which also
// verifies and signs each copy.
func ReplicateEncrypted(ctx context.Context, spec storage.ObjectSpec, ciphertext []byte, destinations []Destination, requireIndependentCreds bool) (ReplicationResult, error) {
	if err := ctx.Err(); err != nil {
		return ReplicationResult{}, err
	}
	if !spec.Encrypted || spec.Encryption == "" {
		return ReplicationResult{}, storage.ErrUnencryptedUpload
	}
	if len(destinations) == 0 {
		return ReplicationResult{}, errors.New("at least one destination required")
	}
	if requireIndependentCreds {
		seenCreds := make(map[string]string, len(destinations))
		for _, d := range destinations {
			if d.CredentialID == "" {
				return ReplicationResult{}, fmt.Errorf("%w: destination %q missing credential ID", ErrSharedCredentials, d.Name)
			}
			if prev, dup := seenCreds[d.CredentialID]; dup {
				return ReplicationResult{}, fmt.Errorf("%w: %q and %q share credential %q", ErrSharedCredentials, prev, d.Name, d.CredentialID)
			}
			seenCreds[d.CredentialID] = d.Name
		}
	}

	res := ReplicationResult{Failed: make(map[string]string)}
	for _, d := range destinations {
		if err := ctx.Err(); err != nil {
			return res, err
		}
		if d.Backend == nil {
			res.Failed[d.Name] = "nil backend"
			continue
		}
		if err := d.Backend.PutEncrypted(ctx, spec, bytes.NewReader(ciphertext)); err != nil {
			res.Failed[d.Name] = err.Error()
			continue
		}
		res.Succeeded = append(res.Succeeded, d.Name)
	}
	if len(res.Failed) > 0 {
		return res, fmt.Errorf("replication failed on %d destination(s)", len(res.Failed))
	}
	return res, nil
}

type DrillSpec struct {
	BackupID     string
	BackupTime   time.Time
	TargetRPO    time.Duration
	TargetRTO    time.Duration
	SimulatedRTO time.Duration // optional deterministic override for unit tests
}

type DrillReport struct {
	BackupID     string        `json:"backupId"`
	ExecutedAt   time.Time     `json:"executedAt"`
	Passed       bool          `json:"passed"`
	MeasuredRPO  time.Duration `json:"measuredRpo"`
	MeasuredRTO  time.Duration `json:"measuredRto"`
	RPOMet       bool          `json:"rpoMet"`
	RTOMet       bool          `json:"rtoMet"`
	ErrorMessage string        `json:"errorMessage,omitempty"`
	Alerts       []string      `json:"alerts,omitempty"`
}

type DrillRunner struct {
	Now         func() time.Time
	RestoreFunc func(ctx context.Context, backupID string) error
}

func (r DrillRunner) RunDrill(ctx context.Context, spec DrillSpec) (DrillReport, error) {
	if err := ctx.Err(); err != nil {
		return DrillReport{}, err
	}
	if r.RestoreFunc == nil {
		return DrillReport{}, errors.New("restore function required")
	}
	nowFn := r.Now
	if nowFn == nil {
		nowFn = func() time.Time { return time.Now().UTC() }
	}
	start := nowFn()
	err := r.RestoreFunc(ctx, spec.BackupID)
	elapsed := time.Since(start)
	if spec.SimulatedRTO > 0 {
		elapsed = spec.SimulatedRTO
	} else if r.Now != nil {
		elapsed = nowFn().Sub(start)
		if elapsed < 0 {
			elapsed = 0
		}
	}
	measuredRPO := start.Sub(spec.BackupTime)
	if measuredRPO < 0 {
		measuredRPO = 0
	}
	report := DrillReport{
		BackupID:    spec.BackupID,
		ExecutedAt:  start,
		Passed:      err == nil,
		MeasuredRPO: measuredRPO,
		MeasuredRTO: elapsed,
		RPOMet:      spec.TargetRPO <= 0 || measuredRPO <= spec.TargetRPO,
		RTOMet:      spec.TargetRTO <= 0 || elapsed <= spec.TargetRTO,
	}
	if err != nil {
		report.ErrorMessage = err.Error()
		report.Alerts = append(report.Alerts, "isolated restore drill failed: "+err.Error())
	}
	if !report.RPOMet {
		report.Alerts = append(report.Alerts, fmt.Sprintf("RPO breached: %s > %s", measuredRPO, spec.TargetRPO))
	}
	if !report.RTOMet {
		report.Alerts = append(report.Alerts, fmt.Sprintf("RTO breached: %s > %s", elapsed, spec.TargetRTO))
	}
	return report, nil
}

type EvidenceSummary struct {
	TotalDrills       int  `json:"totalDrills"`
	PassedDrills      int  `json:"passedDrills"`
	EncryptionEnabled bool `json:"encryptionEnabled"`
}

type ComplianceEvidence struct {
	Workload    string          `json:"workload"`
	GeneratedAt time.Time       `json:"generatedAt"`
	Disclaimer  string          `json:"disclaimer"`
	Summary     EvidenceSummary `json:"summary"`
	Drills      []DrillReport   `json:"drills"`
}

func BuildComplianceEvidence(workload string, drills []DrillReport, encryptionEnabled bool) ComplianceEvidence {
	passed := 0
	for _, d := range drills {
		if d.Passed {
			passed++
		}
	}
	return ComplianceEvidence{
		Workload:    workload,
		GeneratedAt: time.Now().UTC(),
		Disclaimer:  "Operational evidence report generated by DBRaft; this document is not a certification or formal audit attestation.",
		Summary: EvidenceSummary{
			TotalDrills:       len(drills),
			PassedDrills:      passed,
			EncryptionEnabled: encryptionEnabled,
		},
		Drills: drills,
	}
}
