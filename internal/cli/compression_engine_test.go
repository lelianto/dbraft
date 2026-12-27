package cli

import (
	"bytes"
	"compress/gzip"
	"context"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/lelianto/dbraft/internal/backup"
	"github.com/lelianto/dbraft/internal/mongo"
	"github.com/lelianto/dbraft/internal/remote"
)

func TestEngineCompressionSyntheticDumps(t *testing.T) {
	for _, tool := range []string{"age", "age-keygen", "rclone", "sh"} {
		if _, err := exec.LookPath(tool); err != nil {
			t.Skip("missing " + tool)
		}
	}
	dir := t.TempDir()
	privateFile := func(name, data string, mode os.FileMode) string {
		t.Helper()
		path := filepath.Join(dir, name)
		if err := os.WriteFile(path, []byte(data), mode); err != nil {
			t.Fatal(err)
		}
		return path
	}
	t.Setenv("DBRAFT_MANIFEST_KEY_FILE", privateFile("manifest.key", strings.Repeat("a", 32), 0600))
	t.Setenv("DBRAFT_MANIFEST_KEYRING_FILE", "")
	t.Setenv("RCLONE_CONFIG_FIXTURE_TYPE", "local")
	t.Setenv("RCLONE_CONFIG", filepath.Join(dir, "rclone.conf"))
	t.Setenv("DBRAFT_MYSQL_CONFIG", privateFile("mysql.cnf", "[client]\n", 0600))
	t.Setenv("DBRAFT_MYSQL_DATABASE", "fixture")
	t.Setenv("DBRAFT_MONGO_CONFIG", privateFile("mongo.yaml", "uri: synthetic\n", 0600))
	t.Setenv("PATH", dir+string(os.PathListSeparator)+os.Getenv("PATH"))
	privateFile("mysqldump", "#!/bin/sh\nprintf 'CREATE TABLE mysql_fixture (id INT);\\n'\n", 0700)
	privateFile("mariadb-dump", "#!/bin/sh\nprintf 'CREATE TABLE mariadb_fixture (id INT);\\n'\n", 0700)
	privateFile("mongodump", `#!/bin/sh
for flag in "$@"; do
	if [ "$flag" = --gzip ]; then exit 22; fi
done
printf '\155\342\231\201mongo fixture\n'
`, 0700)
	identity := filepath.Join(dir, "age.key")
	if err := exec.Command("age-keygen", "-o", identity).Run(); err != nil {
		t.Fatal(err)
	}
	pub, err := exec.Command("age-keygen", "-y", identity).Output()
	if err != nil {
		t.Fatal(err)
	}
	catalog := remote.Catalog{Destination: "fixture:" + dir}
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
	defer cancel()

	for _, engine := range []struct{ name, plain, compression string }{
		{"mysql", "CREATE TABLE mysql_fixture (id INT);\n", "gzip"},
		{"mariadb", "CREATE TABLE mariadb_fixture (id INT);\n", "gzip"},
		{"mongo", mongo.ArchiveMagic + "mongo fixture\n", "mongo-gzip"},
	} {
		t.Run(engine.name, func(t *testing.T) {
			raw, _ := compressSource(databaseSource(engine.name), backup.Compression{Method: "none"})
			var fixture bytes.Buffer
			if err := raw.Export(ctx, &fixture); err != nil || fixture.String() != engine.plain {
				t.Fatalf("option none changed native bytes: %q, %v", fixture.String(), err)
			}
			src, metadata := compressSource(databaseSource(engine.name), backup.Compression{Method: "gzip", Level: 6})
			r, err := remote.RunWithOptions(ctx, src, strings.TrimSpace(string(pub)), catalog.Destination, engine.name+".age",
				remote.RunOptions{Compression: metadata})
			if err != nil {
				t.Fatal(err)
			}
			m, err := catalog.Verify(ctx, engine.name)
			if err != nil || m.Compression == nil || m.Compression.Method != engine.compression || m.Compression.Level != 6 || m.SHA256 != r.SHA256 {
				t.Fatalf("invalid verified manifest: %+v, %v", m, err)
			}

			out := filepath.Join(dir, engine.name+".restored")
			if engine.name == "mongo" {
				manifest := filepath.Join(dir, engine.name+".age.json")
				_, err = recoverNativeArchive(ctx, "", manifest, identity, out, engine.name)
			} else {
				_, err = catalog.Restore(ctx, engine.name, identity, out)
			}
			if err != nil {
				t.Fatal(err)
			}
			got, err := os.ReadFile(out)
			if err != nil {
				t.Fatal(err)
			}
			if engine.name == "mongo" {
				z, err := gzip.NewReader(bytes.NewReader(got))
				if err != nil {
					t.Fatalf("MongoDB did not retain native GZIP: %v", err)
				}
				defer z.Close()
				got, err = io.ReadAll(z)
				if err != nil {
					t.Fatal(err)
				}
			}
			if string(got) != engine.plain {
				t.Fatalf("native bytes differ: %d bytes", len(got))
			}
		})
	}
}
