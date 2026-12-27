package cli

import (
	"context"
	"fmt"
	"os/exec"
	"strings"

	"github.com/lelianto/dbraft/internal/backup"
	"github.com/lelianto/dbraft/internal/config"
	"github.com/lelianto/dbraft/internal/mongo"
	"github.com/lelianto/dbraft/internal/plan1"
)

func withProviderMetadata(src backup.Source, mode, provider string) (backup.Source, error) {
	if provider == "" {
		return src, nil
	}
	mode = strings.TrimPrefix(mode, "remote-")
	wrapped := plan1.MetadataSource{Source: src, DumpName: "database.dump"}
	switch {
	case provider == "supabase" && mode == "supabase":
		wrapped.Collect = func(ctx context.Context) (plan1.ProviderBundle, error) {
			return plan1.ExportSupabaseInventory(ctx, config.Env("SUPABASE_PROJECT_REF"), config.Env("SUPABASE_API_TOKEN"))
		}
	case provider == "neon" && mode == "postgres":
		wrapped.Collect = func(ctx context.Context) (plan1.ProviderBundle, error) {
			return plan1.ExportNeonInventory(ctx, config.Env("NEON_PROJECT_ID"), config.Env("NEON_API_KEY"))
		}
	case provider == "mongodb" && mode == "mongo":
		if _, err := exec.LookPath("mongosh"); err != nil {
			return nil, fmt.Errorf("MongoDB metadata requires mongosh on PATH: %w", err)
		}
		wrapped.DumpName = "database.archive.gz"
		if raw, ok := src.(mongo.Source); ok && raw.Uncompressed {
			wrapped.DumpName = "database.archive"
		}
		wrapped.Collect = func(ctx context.Context) (plan1.ProviderBundle, error) {
			return plan1.ExportMongoMetadata(ctx, mongo.Inspector{})
		}
	default:
		return nil, fmt.Errorf("metadata provider %q is incompatible with backup source %q", provider, mode)
	}
	return wrapped, nil
}
