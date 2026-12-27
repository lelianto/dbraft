package cli

import (
	"flag"
	"os"

	"github.com/lelianto/dbraft/internal/compression"
)

type compressionFlags struct {
	set         *flag.FlagSet
	mode, level *string
}

func registerCompressionFlags(fs *flag.FlagSet) compressionFlags {
	return compressionFlags{
		fs,
		fs.String("compression", os.Getenv(compression.EnvMode), "compression: default (preserve engine format), none, or gzip"),
		fs.String("compression-level", os.Getenv(compression.EnvLevel), "gzip level 1-9 (implies -compression gzip; not with none)"),
	}
}

// apply validates the selection before a backup starts. A flag overrides both
// environment variables, so an inherited value cannot conflict with it.
func (f compressionFlags) apply() error {
	given := map[string]bool{}
	f.set.Visit(func(option *flag.Flag) { given[option.Name] = true })
	mode, level := *f.mode, *f.level
	if given["compression"] && !given["compression-level"] {
		level = ""
	}
	if given["compression-level"] && !given["compression"] {
		mode = ""
	}
	if _, err := compression.Parse(mode, level); err != nil {
		return err
	}
	if err := os.Setenv(compression.EnvMode, mode); err != nil {
		return err
	}
	return os.Setenv(compression.EnvLevel, level)
}
