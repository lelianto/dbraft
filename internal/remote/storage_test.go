package remote

import (
	"context"
	"encoding/json"
	"math"
	"os"
	"path/filepath"
	"testing"
)

func TestStorageObjectSize(t *testing.T) {
	for _, tc := range []struct {
		raw          string
		bytes, count int64
		knownSize    bool
		knownCount   bool
	}{
		{`{"bytes":0,"count":0,"sizeless":0}`, 0, 0, true, true},
		{`{"bytes":9223372036854775807,"count":3000000}`, math.MaxInt64, 3000000, true, true},
		{`{"bytes":21,"count":4,"sizeless":1}`, 0, 4, false, true},
		{`{"bytes":-1,"count":-5}`, 0, 0, false, false},
		{`{}`, 0, 0, false, false},
		{`not json`, 0, 0, false, false},
	} {
		got := parseStorageSize([]byte(tc.raw))
		if (got.Bytes != nil) != tc.knownSize || (got.Bytes != nil && *got.Bytes != tc.bytes) ||
			(got.Count != nil) != tc.knownCount || (got.Count != nil && *got.Count != tc.count) {
			t.Errorf("parseStorageSize(%s) = %+v", tc.raw, got)
		}
	}
	max := int64(math.MaxInt64)
	one := int64(1)
	if sumStorageValues(&max, &one) != nil || sumStorageValues(&one, nil) != nil || *sumStorageValues(&one, &one) != 2 {
		t.Fatal("invalid storage aggregate")
	}
}

func TestCatalogQuotaSeparatesBackupBytesFromProviderQuota(t *testing.T) {
	dir := t.TempDir()
	script := `#!/bin/sh
case "$1" in
  listremotes) [ "$2" = --long ] || exit 2; printf 'other: drive\nfixture: %s\n' "$FIXTURE_BACKEND" ;;
  size)
    case "$*" in
      'size --json --max-depth 1 --include /*.age -- fixture:backups/db') value="$FIXTURE_ARCHIVE" ;;
      'size --json --max-depth 1 --include /*.age.json -- fixture:backups/db') value="$FIXTURE_MANIFEST" ;;
      *) exit 2 ;;
    esac
    [ "$value" != unavailable ] || exit 1
    printf '%s\n' "$value" ;;
  about)
    [ "$*" = 'about fixture:backups/db --json' ] || exit 2
    [ "$FIXTURE_QUOTA" != unavailable ] || exit 1
    printf '%s\n' "$FIXTURE_QUOTA" ;;
  *) exit 2 ;;
esac
`
	if err := os.WriteFile(filepath.Join(dir, "rclone"), []byte(script), 0700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", dir+string(os.PathListSeparator)+os.Getenv("PATH"))
	t.Run("destination only", func(t *testing.T) {
		t.Setenv("FIXTURE_BACKEND", "drive")
		got, err := (Catalog{Destination: "fixture:backups/db"}).storageDestination(context.Background())
		if err != nil || got != (storageDestination{Destination: "fixture:backups/db", Backend: "drive"}) {
			t.Fatalf("destination = %+v, %v", got, err)
		}
	})
	for _, tc := range []struct{ backend, archive, manifest, quota, want string }{
		{"drive", `{"bytes":39,"count":2}`, `{"bytes":3,"count":2}`, `{"total":1000,"used":700,"free":300}`,
			`{"total":1000,"used":700,"free":300,"destination":"fixture:backups/db","backend":"drive","backupBytes":42,"archiveBytes":39,"manifestBytes":3,"objectCount":4}`},
		{"local", `{"bytes":0,"count":0}`, `{"bytes":0,"count":0}`, `{"total":1000,"free":300}`,
			`{"total":1000,"used":null,"free":300,"destination":"fixture:backups/db","backend":"local","backupBytes":0,"archiveBytes":0,"manifestBytes":0,"objectCount":0}`},
		{"s3", `{"bytes":9,"count":1}`, `{"bytes":0,"count":0}`, "unavailable",
			`{"total":null,"used":null,"free":null,"destination":"fixture:backups/db","backend":"s3","backupBytes":9,"archiveBytes":9,"manifestBytes":0,"objectCount":1}`},
		{"sftp", "unavailable", `{"bytes":3,"count":2}`, `{"used":700}`,
			`{"total":null,"used":700,"free":null,"destination":"fixture:backups/db","backend":"sftp","backupBytes":null,"archiveBytes":null,"manifestBytes":3,"objectCount":null}`},
		{"drive", `{"bytes":5,"count":3,"sizeless":1}`, `{"bytes":3,"count":2}`, "unavailable",
			`{"total":null,"used":null,"free":null,"destination":"fixture:backups/db","backend":"drive","backupBytes":null,"archiveBytes":null,"manifestBytes":3,"objectCount":5}`},
	} {
		t.Run(tc.backend+tc.archive, func(t *testing.T) {
			t.Setenv("FIXTURE_BACKEND", tc.backend)
			t.Setenv("FIXTURE_ARCHIVE", tc.archive)
			t.Setenv("FIXTURE_MANIFEST", tc.manifest)
			t.Setenv("FIXTURE_QUOTA", tc.quota)
			got, err := (Catalog{Destination: "fixture:backups/db"}).Quota(context.Background())
			if err != nil {
				t.Fatal(err)
			}
			raw, err := json.Marshal(got)
			if err != nil || string(raw) != tc.want {
				t.Fatalf("got %s (%v), want %s", raw, err, tc.want)
			}
		})
	}
}
