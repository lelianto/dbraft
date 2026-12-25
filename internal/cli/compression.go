package cli

import (
	"flag"
	"github.com/lelianto/dbraft/internal/compression"
	"os"
)

type compressionFlags struct{ mode, level *string }

func registerCompressionFlags(fs *flag.FlagSet) compressionFlags {
	return compressionFlags{
		fs.String("compression", os.Getenv(compression.EnvMode), "compression: default (preserve engine format), none, or gzip"),
		fs.String("compression-level", os.Getenv(compression.EnvLevel), "gzip level 1-9 (implies -compression gzip; not with none)"),
	}
}
func (f compressionFlags) apply() error {
	if _, err := compression.Parse(*f.mode, *f.level); err != nil {
		return err
	}
	if err := os.Setenv(compression.EnvMode, *f.mode); err != nil {
		return err
	}
	return os.Setenv(compression.EnvLevel, *f.level)
}
