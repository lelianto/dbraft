package cli

import (
	"archive/zip"
	"bytes"
	"crypto/sha256"
	_ "embed"
	"encoding/hex"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"strings"
	"time"

	"github.com/lelianto/dbraft/internal/compression"
	"github.com/lelianto/dbraft/internal/config"
	"github.com/lelianto/dbraft/internal/remote"
)

var (
	kitBackupIDPattern = regexp.MustCompile(`^[A-Za-z0-9_-]{1,100}$`)
	kitSHA256Pattern   = regexp.MustCompile(`^[0-9a-fA-F]{64}$`)
	kitSecretLeak      = regexp.MustCompile(`AGE-SECRET-KEY-`)
)

//go:embed recovery_ps/Restore-DBRaft.ps1
var windowsRecoveryHelper []byte

type recoveryKitMetadata struct {
	BackupID            string                `json:"backupId"`
	Engine              string                `json:"engine"`
	ArchivePath         string                `json:"archivePath"`
	SHA256              string                `json:"sha256"`
	Bytes               int64                 `json:"bytes"`
	ManifestVersion     int                   `json:"manifestVersion"`
	KeyID               string                `json:"keyId,omitempty"`
	Compression         *compression.Resolved `json:"compression,omitempty"`
	VerifiedAt          string                `json:"verifiedAt,omitempty"`
	GeneratedAt         string                `json:"generatedAt"`
	DBRaftVersion       string                `json:"dbraftVersion"`
	PrivateKeysIncluded bool                  `json:"privateKeysIncluded"`
}

func runRecoveryKit(args []string) error {
	fs := flag.NewFlagSet("recovery-kit", flag.ContinueOnError)
	manifestPath := fs.String("manifest", "", "verified local manifest (.age.json)")
	outputPath := fs.String("output", "", "new output path for recovery kit ZIP")
	engine := fs.String("engine", "postgres", "database engine (postgres, mongo, mysql, mariadb, sqlite)")
	backupID := fs.String("id", "", "optional backup ID (inferred from manifest path if omitted)")
	verifySig := fs.Bool("verify-signature", false, "require HMAC signature verification using configured manifest key/keyring")
	if err := fs.Parse(args); err != nil {
		return err
	}
	if fs.NArg() != 0 || *manifestPath == "" || *outputPath == "" {
		return errors.New("recovery-kit requires -manifest and -output")
	}
	normEngine, err := normalizeKitEngine(*engine)
	if err != nil {
		return err
	}

	cleanManifest := filepath.Clean(*manifestPath)
	// #nosec G703 -- CLI operator explicitly passes the local verified manifest path via -manifest.
	rawManifest, err := os.ReadFile(cleanManifest)
	if err != nil {
		return fmt.Errorf("read manifest: %w", err)
	}
	if len(rawManifest) == 0 || len(rawManifest) > 64*1024 {
		return errors.New("manifest file is empty or exceeds size limit")
	}
	if kitSecretLeak.Match(rawManifest) {
		return errors.New("refusing to embed age private identity material in recovery kit")
	}

	var manifest remote.Manifest
	if err := json.Unmarshal(rawManifest, &manifest); err != nil {
		return fmt.Errorf("parse manifest: %w", err)
	}
	if manifest.Path == "" || !strings.HasSuffix(manifest.Path, ".age") || manifest.Bytes <= 0 ||
		!kitSHA256Pattern.MatchString(manifest.SHA256) || strings.TrimSpace(manifest.Signature) == "" ||
		(manifest.Version != 1 && manifest.Version != 2) {
		return errors.New("manifest is missing required verified fields")
	}

	hasKeyConfig := config.Env("MANIFEST_KEY_FILE") != "" || config.Env("MANIFEST_KEYRING_FILE") != ""
	if *verifySig || hasKeyConfig {
		if err := remote.VerifyManifestSignature(manifest); err != nil {
			return fmt.Errorf("manifest signature verification failed: %w", err)
		}
	}

	resolvedID := strings.TrimSpace(*backupID)
	if resolvedID == "" {
		base := path.Base(strings.ReplaceAll(manifest.Path, ":", "/"))
		resolvedID = strings.TrimSuffix(base, ".age")
	}
	if !kitBackupIDPattern.MatchString(resolvedID) {
		return errors.New("invalid backup ID")
	}

	generatedAt := time.Now().UTC().Format(time.RFC3339)
	meta := recoveryKitMetadata{
		BackupID:            resolvedID,
		Engine:              normEngine,
		ArchivePath:         manifest.Path,
		SHA256:              strings.ToLower(manifest.SHA256),
		Bytes:               manifest.Bytes,
		ManifestVersion:     manifest.Version,
		KeyID:               manifest.KeyID,
		Compression:         manifest.Compression,
		GeneratedAt:         generatedAt,
		DBRaftVersion:       version,
		PrivateKeysIncluded: false,
	}
	if !manifest.VerifiedAt.IsZero() {
		meta.VerifiedAt = manifest.VerifiedAt.UTC().Format(time.RFC3339)
	}
	metaBytes, err := json.MarshalIndent(meta, "", "  ")
	if err != nil {
		return err
	}
	metaBytes = append(metaBytes, '\n')

	prettyManifest, err := json.MarshalIndent(manifest, "", "  ")
	if err != nil {
		return err
	}
	prettyManifest = append(prettyManifest, '\n')

	readmeBytes := []byte(renderRecoveryKitReadme(meta, manifest.Compression))

	type kitEntry struct {
		name string
		data []byte
	}
	entries := []kitEntry{
		{"README-RECOVERY.md", readmeBytes},
		{"manifest.age.json", prettyManifest},
		{"recovery-metadata.json", metaBytes},
		{"Restore-DBRaft.ps1", windowsRecoveryHelper},
	}
	var sums strings.Builder
	for _, entry := range entries {
		h := sha256.Sum256(entry.data)
		fmt.Fprintf(&sums, "%s  %s\n", hex.EncodeToString(h[:]), entry.name)
	}

	var buf bytes.Buffer
	zw := zip.NewWriter(&buf)
	entries = append(entries, kitEntry{"SHA256SUMS.txt", []byte(sums.String())})
	for _, entry := range entries {
		hdr := &zip.FileHeader{Name: entry.name, Method: zip.Deflate}
		hdr.Modified = time.Now().UTC()
		w, err := zw.CreateHeader(hdr)
		if err != nil {
			return err
		}
		if _, err := io.Copy(w, bytes.NewReader(entry.data)); err != nil {
			return err
		}
	}
	if err := zw.Close(); err != nil {
		return err
	}

	cleanOut := filepath.Clean(*outputPath)
	// Never overwrite an existing output file (fail closed).
	// #nosec G703 -- CLI operator explicitly passes the local output path via -output.
	outFile, err := os.OpenFile(cleanOut, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o600)
	if err != nil {
		return fmt.Errorf("create recovery kit output: %w", err)
	}
	if _, err := outFile.Write(buf.Bytes()); err != nil {
		_ = outFile.Close()
		_ = os.Remove(cleanOut)
		return err
	}
	if err := outFile.Close(); err != nil {
		_ = os.Remove(cleanOut)
		return err
	}
	return json.NewEncoder(os.Stdout).Encode(meta)
}

func normalizeKitEngine(raw string) (string, error) {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "", "postgres", "postgresql", "neon", "supabase":
		return "postgres", nil
	case "mongo", "mongodb":
		return "mongo", nil
	case "mysql":
		return "mysql", nil
	case "mariadb":
		return "mariadb", nil
	case "sqlite":
		return "sqlite", nil
	default:
		return "", fmt.Errorf("unsupported engine %q", raw)
	}
}

func renderRecoveryKitReadme(meta recoveryKitMetadata, comp *compression.Resolved) string {
	var restoreStep string
	recovered := "recovered.archive"
	switch meta.Engine {
	case "postgres":
		recovered = "recovered.dump"
		restoreStep = "pg_restore --exit-on-error --single-transaction --no-owner --no-privileges -d \"$TARGET_DATABASE_URL\" recovered.dump"
	case "mongo":
		restoreStep = "mongorestore --uri=\"$TARGET_MONGO_URI\" --archive=recovered.archive"
		// Backups without a compression record predate the setting and use gzip.
		if comp == nil || comp.Algorithm == "gzip" {
			restoreStep += " --gzip"
		}
	case "mysql":
		recovered = "recovered.sql"
		restoreStep = "mysql --defaults-extra-file=target.cnf --local-infile=0 --binary-mode \"$TARGET_DATABASE\" < recovered.sql"
	case "mariadb":
		recovered = "recovered.sql"
		restoreStep = "mariadb --defaults-extra-file=target.cnf --local-infile=0 --binary-mode \"$TARGET_DATABASE\" < recovered.sql"
	case "sqlite":
		recovered = "recovered.sqlite"
		restoreStep = "sqlite3 recovered.sqlite 'PRAGMA integrity_check;' && cp recovered.sqlite /path/to/target.sqlite"
	}

	// restore-archive removes an outer gzip stream itself. age alone does not.
	decrypt := fmt.Sprintf("age --decrypt --identity /path/to/age-identity.txt --output %s \"%s.age\"", recovered, meta.BackupID)
	if compression.NeedsUnwrap(comp) {
		decrypt = fmt.Sprintf("set -o pipefail\nage --decrypt --identity /path/to/age-identity.txt \"%s.age\" | gzip -dc > %s", meta.BackupID, recovered)
	}

	return fmt.Sprintf(`# DBRaft Offline Recovery Kit

- **Backup ID**: %s
- **Engine**: %s
- **Encrypted archive path**: %s
- **Expected SHA-256 (ciphertext)**: %s
- **Archive bytes**: %d
- **Manifest version**: %d
- **Generated at (UTC)**: %s
- **DBRaft version**: %s
- **Private keys included**: NO (supply your age private identity from your separate offline vault)

## 1. Verify Recovery Kit integrity

`+"```sh"+`
sha256sum -c SHA256SUMS.txt
`+"```"+`

## 2. Download the encrypted archive from your storage

Retrieve the ciphertext object listed in `+"`manifest.age.json`"+` using `+"`rclone`"+`, the AWS CLI, or your cloud storage console, then confirm its SHA-256 matches `+"`%s`"+`:

`+"```sh"+`
rclone copyto "%s" "%s.age"
printf '%s  %s.age\n' | sha256sum -c -
`+"```"+`

## 3. Verify and decrypt offline

With DBRaft installed (recommended, verifies HMAC manifest + SHA-256 before decryption):

`+"```sh"+`
dbraft restore-archive -manifest manifest.age.json -identity /path/to/age-identity.txt -output %s
`+"```"+`

Or directly with `+"`age`"+` when DBRaft is unavailable:

`+"```sh"+`
%s
`+"```"+`

## 4. Restore into a separate empty database

Always restore into a fresh, empty target database first and verify rows before switching application traffic:

`+"```sh"+`
%s
`+"```"+`
On Windows, use the included PowerShell helper. Verify its SHA-256 and the exact
manifest SHA-256 using digests retained separately on a trusted host. See the
[Windows offline recovery guide](https://github.com/lelianto/dbraft/blob/main/docs/recovery.md#windows-offline-recovery).
`,
		meta.BackupID, meta.Engine, meta.ArchivePath, meta.SHA256, meta.Bytes,
		meta.ManifestVersion, meta.GeneratedAt, meta.DBRaftVersion,
		meta.SHA256, meta.ArchivePath, meta.BackupID, meta.SHA256, meta.BackupID,
		recovered, decrypt, restoreStep,
	)
}
