package cli

import (
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"os"
	"os/signal"
	"syscall"
	"time"

	"github.com/lelianto/dbraft/internal/audit"
	"github.com/lelianto/dbraft/internal/config"
	"github.com/lelianto/dbraft/internal/remote"
)

func runIntegrityScan(args []string) error {
	fs := flag.NewFlagSet("integrity-scan", flag.ContinueOnError)
	limit := fs.Int("limit", remote.DefaultScanLimit, "maximum number of backups to verify")
	timeout := fs.Duration("timeout", 30*time.Minute, "deadline for the full destination scan")
	if err := fs.Parse(args); err != nil {
		return err
	}
	if fs.NArg() != 0 || *limit < 1 || *limit > remote.MaxScanLimit || *timeout <= 0 {
		return fmt.Errorf("integrity-scan accepts -limit between 1 and %d and a positive -timeout", remote.MaxScanLimit)
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	ctx, cancel := context.WithTimeout(ctx, *timeout)
	defer cancel()

	report, err := (remote.Catalog{Destination: config.Env("REMOTE")}).Scan(ctx, remote.ScanOptions{Limit: *limit})
	if err != nil {
		audit.Record("cli", "integrity.scan", "remote", audit.OutcomeError, "integrity scan failed")
		return err
	}
	if err := json.NewEncoder(os.Stdout).Encode(report); err != nil {
		return err
	}
	if !report.OK() {
		audit.Record("cli", "integrity.scan", "remote", audit.OutcomeError,
			fmt.Sprintf("verified=%d issues=%d", len(report.Healthy), len(report.Issues)))
		return fmt.Errorf("integrity scan found %d issue(s)", len(report.Issues))
	}
	audit.Record("cli", "integrity.scan", "remote", audit.OutcomeSuccess,
		fmt.Sprintf("verified=%d", len(report.Healthy)))
	return nil
}
