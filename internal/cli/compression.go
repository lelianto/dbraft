package cli

import (
	"errors"
	"flag"

	"github.com/lelianto/dbraft/internal/backup"
	"github.com/lelianto/dbraft/internal/config"
	"github.com/lelianto/dbraft/internal/mongo"
	"github.com/lelianto/dbraft/internal/postgres"
)

type compressionFlags struct {
	mode  string
	level string
}

func registerCompressionFlags(flags *flag.FlagSet) *compressionFlags {
	var cfg compressionFlags
	flags.StringVar(&cfg.mode, "compression", config.Env("COMPRESSION"), "export compression: default (engine default), none, or gzip")
	flags.StringVar(&cfg.level, "compression-level", config.Env("COMPRESSION_LEVEL"), "GZIP level 1 through 9 (defaults to 6; requires -compression gzip)")
	return &cfg
}

func parseCompression(mode, level string) (backup.Compression, error) {
	switch mode {
	case "", "default", "none":
		if level != "" {
			return backup.Compression{}, errors.New("compression level requires gzip mode")
		}
		if mode == "none" {
			return backup.Compression{Method: mode}, nil
		}
		return backup.Compression{}, nil
	case "gzip":
		n := 6
		if level != "" {
			if len(level) != 1 || level[0] < '1' || level[0] > '9' {
				return backup.Compression{}, errors.New("GZIP compression level must be between 1 and 9")
			}
			n = int(level[0] - '0')
		}
		return backup.Compression{Method: mode, Level: n}, nil
	default:
		return backup.Compression{}, errors.New("compression must be default, none, or gzip")
	}
}

func compressSource(src backup.Source, option backup.Compression) (backup.Source, *backup.Compression) {
	if option.Method == "" {
		return src, nil
	}
	switch s := src.(type) {
	case postgres.Source:
		s.DumpOptions.CompressionLevel = &option.Level
		if option.Method == "gzip" {
			option.Method = "postgres-custom"
		}
		return s, &option
	case mongo.Source:
		s.Uncompressed = true
		if option.Method == "gzip" {
			option.Method = "mongo-gzip"
			return backup.GzipSource{Source: s, Level: option.Level}, &option
		}
		return s, &option
	default:
		if option.Method == "gzip" {
			src = backup.GzipSource{Source: src, Level: option.Level}
		}
		return src, &option
	}
}
