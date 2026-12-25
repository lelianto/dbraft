package compression

import (
	"compress/gzip"
	"fmt"
	"io"
	"os"
	"strconv"
	"strings"
)

const (
	EnvMode      = "DBRAFT_COMPRESSION"
	EnvLevel     = "DBRAFT_COMPRESSION_LEVEL"
	DefaultLevel = 6
)

type Mode string

const (
	ModeDefault Mode = "default"
	ModeNone    Mode = "none"
	ModeGzip    Mode = "gzip"
)

type Config struct {
	Mode     Mode
	Level    int
	LevelSet bool
}
type Resolved struct {
	Algorithm string `json:"algorithm"`
	Level     *int   `json:"level,omitempty"`
	Native    bool   `json:"native,omitempty"`
	Outer     bool   `json:"outer,omitempty"`
}

func FromEnv() (Config, error) { return Parse(os.Getenv(EnvMode), os.Getenv(EnvLevel)) }
func Parse(mode, level string) (Config, error) {
	cfg := Config{Mode: Mode(strings.ToLower(strings.TrimSpace(mode)))}
	if cfg.Mode == "" {
		cfg.Mode = ModeDefault
	}
	level = strings.TrimSpace(level)
	if level != "" {
		n, err := strconv.Atoi(level)
		if err != nil {
			return Config{}, fmt.Errorf("%s must be an integer from 1 to 9", EnvLevel)
		}
		cfg.Level, cfg.LevelSet = n, true
		if cfg.Mode == ModeDefault {
			cfg.Mode = ModeGzip
		}
	}
	if err := cfg.Validate(); err != nil {
		return Config{}, err
	}
	return cfg, nil
}
func (c Config) Validate() error {
	switch c.Mode {
	case "", ModeDefault, ModeNone, ModeGzip:
	default:
		return fmt.Errorf("%s must be default, none, or gzip", EnvMode)
	}
	if c.LevelSet {
		if c.Mode == ModeNone {
			return fmt.Errorf("%s cannot be set when %s=none", EnvLevel, EnvMode)
		}
		if c.Level < 1 || c.Level > 9 {
			return fmt.Errorf("%s must be from 1 to 9 (use %s=none to disable)", EnvLevel, EnvMode)
		}
	}
	return nil
}
func lp(n int) *int { return &n }
func isPG(e string) bool {
	switch e {
	case "postgres", "postgresql", "supabase", "neon":
		return true
	}
	return false
}
func (c Config) Resolve(engine string) Resolved {
	e := strings.ToLower(strings.TrimSpace(engine))
	switch c.Mode {
	case ModeNone:
		if isPG(e) {
			return Resolved{"none", lp(0), true, false}
		}
		return Resolved{Algorithm: "none"}
	case ModeGzip:
		lvl := DefaultLevel
		if c.LevelSet {
			lvl = c.Level
		}
		if isPG(e) {
			return Resolved{"gzip", lp(lvl), true, false}
		}
		if (e == "mongo" || e == "mongodb") && !c.LevelSet {
			return Resolved{Algorithm: "gzip", Native: true}
		}
		return Resolved{"gzip", lp(lvl), false, true}
	default:
		if isPG(e) {
			return Resolved{Algorithm: "postgres-custom", Native: true}
		}
		if e == "mongo" || e == "mongodb" {
			return Resolved{Algorithm: "gzip", Native: true}
		}
		return Resolved{Algorithm: "none"}
	}
}
func ForEngine(e string) (Resolved, error) {
	cfg, err := FromEnv()
	if err != nil {
		return Resolved{}, err
	}
	return cfg.Resolve(e), nil
}

type nopWC struct{ io.Writer }

func (nopWC) Close() error { return nil }
func Wrap(w io.Writer, r Resolved) (io.WriteCloser, error) {
	if !r.Outer {
		return nopWC{w}, nil
	}
	lvl := DefaultLevel
	if r.Level != nil {
		lvl = *r.Level
	}
	gz, err := gzip.NewWriterLevel(w, lvl)
	if err != nil {
		return nil, fmt.Errorf("create gzip writer: %w", err)
	}
	return gz, nil
}
func IsGzipFile(path string) (bool, error) {
	f, err := os.Open(path)
	if err != nil {
		return false, err
	}
	defer f.Close()
	var m [2]byte
	if _, err := io.ReadFull(f, m[:]); err != nil {
		return false, nil
	}
	return m == [2]byte{0x1f, 0x8b}, nil
}
