# Contributing to DBRaft

Start with an issue for changes to supported databases, storage backends, or the backup format. In a pull request, describe the user-visible change and include the checks you ran. Use disposable databases and synthetic fixtures. Keep real dumps, credentials, OAuth tokens, and encryption keys out of Git and issue attachments.

Find newcomer tasks in [good first issues](https://github.com/lelianto/dbraft/labels/good%20first%20issue) and larger tasks in [help wanted](https://github.com/lelianto/dbraft/labels/help%20wanted). Leave a comment before starting so maintainers can help with scope and avoid duplicate work. Use [Discussions](https://github.com/lelianto/dbraft/discussions) for setup questions and the [roadmap](docs/roadmap.md) to see proposed work. The [Code of Conduct](CODE_OF_CONDUCT.md) applies to all project spaces.

## Local checks

```sh
go test ./...
go vet ./...
go build ./cmd/dbraft
```

Run `go test -race ./...`, `bash tests/restore-drill.sh`, `bash tests/install-checksum.sh`, and `bash tests/cron-wrapper.sh` when changing export, upload, recovery, installation, cron, or worker behavior. The drill's prerequisites are listed in the [recovery guide](docs/recovery.md). Format new Go code with `gofmt`. Preserve cancellation, no-overwrite behavior, and compatibility with existing backups. Cover the failure path when changing backup or restore behavior.

For dashboard changes, use Node 22.13 or later.

```sh
cd web
npm ci
npm audit --audit-level=high
npm run build
npm run typecheck
npm test
```

## Maintainer release checklist

- Rename `Unreleased` in `CHANGELOG.md` to `vX.Y.Z (YYYY-MM-DD)`. The dashboard build renders this file at `/changelog` and fails on headings it cannot parse.
- Keep pull requests and the Go and dashboard status checks required on the default branch.
- Enable private vulnerability reporting, Dependabot alerts, and available secret protection in the repository settings.
- Review the license and scan the full Git history before changing repository visibility.
- Exercise the quickstart and a full restore with a disposable database and a test Drive account for the first release. Include supported sources and any deployment limitations in the release notes.
- Build release packages from `./cmd/dbraft` with the exact release version, for example `go build -ldflags "-X github.com/lelianto/dbraft/internal/cli.version=$tag" -o dbraft ./cmd/dbraft`. Include checksums and the relevant software notices.

## GitHub metadata

Use **A self-hosted CLI for local database backups.** as the repository description. Suggested topics are `database-backup`, `postgresql`, `supabase`, `mongodb`, `self-hosted`, `cli`, `google-drive`, and `rclone`. Use the [brand assets](BRAND.md) for repository artwork.
