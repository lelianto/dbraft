package compression

import (
	"bytes"
	"compress/gzip"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestParseValidation(t *testing.T) {
	for _, c := range []struct {
		m, l string
		ok   bool
	}{{"", "", true}, {"gzip", "1", true}, {"gzip", "9", true}, {"", "6", true}, {"none", "", true}, {"none", "6", false}, {"gzip", "0", false}, {"gzip", "10", false}, {"gzip", "x", false}, {"zip", "", false}} {
		_, err := Parse(c.m, c.l)
		if (err == nil) != c.ok {
			t.Errorf("Parse(%q,%q) err=%v ok=%v", c.m, c.l, err, c.ok)
		}
	}
}
func TestResolveDefaultsPreserveFormats(t *testing.T) {
	cfg, _ := Parse("", "")
	cases := map[string]string{"mongo": "gzip", "postgres": "postgres-custom", "supabase": "postgres-custom", "mysql": "none", "sqlite": "none", "files": "none"}
	for e, want := range cases {
		if got := cfg.Resolve(e); got.Algorithm != want || got.Outer {
			t.Errorf("%s: %+v want %s non-outer", e, got, want)
		}
	}
}
func TestResolveGzipAndNone(t *testing.T) {
	cfg, _ := Parse("gzip", "9")
	if r := cfg.Resolve("mongo"); !r.Outer || !r.Native || NeedsUnwrap(&r) || *r.Level != 9 {
		t.Errorf("mongo level: %+v", r)
	}
	cfg, _ = Parse("gzip", "")
	if r := cfg.Resolve("mongo"); !r.Native || r.Outer {
		t.Errorf("mongo native: %+v", r)
	}
	if r := cfg.Resolve("postgres"); !r.Native || *r.Level != DefaultLevel {
		t.Errorf("pg: %+v", r)
	}
	cfg, _ = Parse("none", "")
	if r := cfg.Resolve("postgres"); r.Algorithm != "none" || *r.Level != 0 {
		t.Errorf("pg none: %+v", r)
	}
	if r := cfg.Resolve("mongo"); r.Algorithm != "none" || r.Native {
		t.Errorf("mongo none: %+v", r)
	}
}
func TestEmptyAndCorruptStreamsFail(t *testing.T) {
	level := 6
	var buf bytes.Buffer
	w, err := Wrap(&buf, Resolved{Algorithm: "gzip", Level: &level, Outer: true})
	if err != nil {
		t.Fatal(err)
	}
	if err := w.Close(); err == nil || buf.Len() != 0 {
		t.Fatalf("empty export accepted: %v, %d bytes", err, buf.Len())
	}
	w, _ = Wrap(&buf, Resolved{Algorithm: "gzip", Level: &level, Outer: true})
	io.WriteString(w, strings.Repeat("dbraft-", 1000))
	if err := w.Close(); err != nil {
		t.Fatal(err)
	}
	if err := Unwrap(io.Discard, bytes.NewReader(buf.Bytes()[:buf.Len()-4])); err == nil {
		t.Fatal("truncated archive accepted")
	}
	if err := Unwrap(io.Discard, strings.NewReader("plain data")); err == nil {
		t.Fatal("plain archive accepted as gzip")
	}
	if NeedsUnwrap(nil) {
		t.Fatal("archive without a compression record must stay unchanged")
	}
}
func TestWrapRoundTripAndSniff(t *testing.T) {
	for _, lvl := range []int{1, 6, 9} {
		var buf bytes.Buffer
		w, err := Wrap(&buf, Resolved{Algorithm: "gzip", Level: &lvl, Outer: true})
		if err != nil {
			t.Fatal(err)
		}
		payload := strings.Repeat("dbraft-", 1000)
		io.WriteString(w, payload)
		if err := w.Close(); err != nil {
			t.Fatal(err)
		}
		if buf.Len() >= len(payload) {
			t.Errorf("level %d did not compress", lvl)
		}
		zr, _ := gzip.NewReader(&buf)
		out, _ := io.ReadAll(zr)
		if string(out) != payload {
			t.Errorf("level %d roundtrip mismatch", lvl)
		}
	}
	p := filepath.Join(t.TempDir(), "a.gz")
	os.WriteFile(p, []byte{0x1f, 0x8b, 1}, 0600)
	if ok, _ := IsGzipFile(p); !ok {
		t.Error("sniff gzip")
	}
	os.WriteFile(p, []byte("plain"), 0600)
	if ok, _ := IsGzipFile(p); ok {
		t.Error("sniff plain")
	}
}
func BenchmarkWrapLevels(b *testing.B) {
	payload := bytes.Repeat([]byte("dbraft backup payload "), 4096)
	for _, lvl := range []int{1, 6, 9} {
		b.Run(string(rune('0'+lvl)), func(b *testing.B) {
			b.SetBytes(int64(len(payload)))
			for i := 0; i < b.N; i++ {
				var buf bytes.Buffer
				w, _ := Wrap(&buf, Resolved{Algorithm: "gzip", Level: &lvl, Outer: true})
				w.Write(payload)
				w.Close()
			}
		})
	}
}
