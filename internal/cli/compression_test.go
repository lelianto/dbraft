package cli

import (
	"flag"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/lelianto/dbraft/internal/compression"
)

func TestCompressionFlagsOverrideEnvironment(t *testing.T) {
	for _, test := range []struct {
		name, envMode, envLevel string
		args                    []string
		mode                    compression.Mode
		level                   int
		fail                    bool
	}{
		{name: "none over level", envLevel: "9", args: []string{"-compression", "none"}, mode: compression.ModeNone},
		{name: "level over none", envMode: "none", args: []string{"-compression-level", "3"}, mode: compression.ModeGzip, level: 3},
		{name: "environment", envMode: "gzip", envLevel: "2", mode: compression.ModeGzip, level: 2},
		{name: "conflicting flags", args: []string{"-compression", "none", "-compression-level", "3"}, fail: true},
		{name: "invalid environment", envMode: "zip", fail: true},
	} {
		t.Run(test.name, func(t *testing.T) {
			t.Setenv(compression.EnvMode, test.envMode)
			t.Setenv(compression.EnvLevel, test.envLevel)
			fs := flag.NewFlagSet("test", flag.ContinueOnError)
			fs.SetOutput(io.Discard)
			comp := registerCompressionFlags(fs)
			if err := fs.Parse(test.args); err != nil {
				t.Fatal(err)
			}
			if err := comp.apply(); (err != nil) != test.fail {
				t.Fatalf("apply: %v", err)
			}
			if test.fail {
				return
			}
			cfg, err := compression.FromEnv()
			if err != nil || cfg.Mode != test.mode || cfg.Level != test.level {
				t.Fatalf("got %+v, %v", cfg, err)
			}
		})
	}
}

func TestRecoveryKitMatchesArchiveCompression(t *testing.T) {
	resolve := func(engine, mode, level string) *compression.Resolved {
		cfg, err := compression.Parse(mode, level)
		if err != nil {
			t.Fatal(err)
		}
		resolved := cfg.Resolve(engine)
		return &resolved
	}
	for _, test := range []struct {
		name, engine string
		comp         *compression.Resolved
		gzip, pipe   bool
	}{
		{"mongo before compression records", "mongo", nil, true, false},
		{"mongo level", "mongo", resolve("mongo", "", "9"), true, false},
		{"mongo none", "mongo", resolve("mongo", "none", ""), false, false},
		{"mysql gzip", "mysql", resolve("mysql", "gzip", ""), false, true},
		{"mysql default", "mysql", resolve("mysql", "", ""), false, false},
	} {
		t.Run(test.name, func(t *testing.T) {
			readme := renderRecoveryKitReadme(recoveryKitMetadata{Engine: test.engine, BackupID: "demo"}, test.comp)
			if strings.Contains(readme, "--gzip") != test.gzip || strings.Contains(readme, "| gzip -dc >") != test.pipe || strings.Contains(readme, "%!") {
				t.Fatal(readme)
			}
		})
	}
}

func TestNativeMongoArchiveAcceptsPlainAndGzip(t *testing.T) {
	for content, valid := range map[string]bool{"\x1f\x8b\x08data": true, "\x6d\xe2\x99\x81data": true, "other data": false} {
		path := filepath.Join(t.TempDir(), "archive")
		if err := os.WriteFile(path, []byte(content), 0600); err != nil {
			t.Fatal(err)
		}
		file, err := os.Open(path)
		if err != nil {
			t.Fatal(err)
		}
		dump, err := nativeDump(file, []string{"database.archive.gz"}, "\x1f\x8b\x08", "\x6d\xe2\x99\x81")
		if (err == nil) != valid {
			t.Fatalf("%q: %v", content, err)
		}
		if valid {
			if got, err := io.ReadAll(dump); err != nil || string(got) != content {
				t.Fatalf("%q: %q, %v", content, got, err)
			}
			_ = dump.Close()
		}
		_ = file.Close()
	}
}
