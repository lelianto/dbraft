# Install DBRaft

DBRaft publishes prebuilt binaries for macOS and Linux on AMD64 and ARM64. Choose a [verified release archive](#install-a-release-archive) if you want the CLI without installing Go, or [install with Go](#install-with-go) if Go is already on your machine.

For offline recovery on Windows, use the PowerShell helper and checksum included in a Recovery Kit. See [Windows offline recovery](recovery.md#windows-offline-recovery) for verification and native tool setup.

## Install a release archive

Copy the block into a terminal from any directory. Use the tag shown on the [latest release page](https://github.com/lelianto/dbraft/releases/latest) to install a newer version. The script checks the SHA-256 of the archive before extracting it and installs the CLI into `~/.local/bin` by default.

```sh
(
  set -eu
  version=v0.5.0
  install_dir=${DBRAFT_INSTALL_DIR:-"$HOME/.local/bin"}
  mkdir -p "$install_dir"
  install_dir=$(cd "$install_dir" && pwd)
  case "$(uname -s)" in
    Darwin) os=darwin ;;
    Linux) os=linux ;;
    *) echo "Use macOS or Linux to install this release." >&2; exit 1 ;;
  esac
  case "$(uname -m)" in
    arm64|aarch64) arch=arm64 ;;
    x86_64|amd64) arch=amd64 ;;
    *) echo "Use an AMD64 or ARM64 machine to install this release." >&2; exit 1 ;;
  esac
  package="dbraft-$version-$os-$arch"
  archive="$package.tar.gz"
  release="https://github.com/lelianto/dbraft/releases/download/$version"
  work=$(mktemp -d)
  trap 'rm -rf "$work"' EXIT
  cd "$work"
  curl -fsSL "$release/$archive" -o "$archive"
  curl -fsSL "$release/SHA256SUMS.txt" -o SHA256SUMS.txt
  awk -v file="$archive" '$2 == file { print }' SHA256SUMS.txt > checksum.txt
  test -s checksum.txt
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum -c checksum.txt
  else
    shasum -a 256 -c checksum.txt
  fi
  tar -xzf "$archive"
  install -m 755 "$package/dbraft" "$install_dir/dbraft"
  "$install_dir/dbraft" --version
)
```

If the shell cannot find `dbraft`, add the install directory to your shell profile and open a new terminal. Use `DBRAFT_INSTALL_DIR` to select a custom directory.

```sh
export PATH="$HOME/.local/bin:$PATH"
dbraft --version
```

## Install with Go

With Go 1.23 or later, install the latest tagged version on Linux or macOS.

```sh
go install github.com/lelianto/dbraft/cmd/dbraft@latest
dbraft --version
```

Go installs binaries into `GOBIN` when set or the Go workspace's `bin` directory. Add that directory to `PATH` to run `dbraft` from any terminal.

## Build from a checkout

Build from the repository root with Go 1.23 or later on Linux or macOS.

```sh
go build -o dbraft ./cmd/dbraft
./dbraft --version
```

## Tools for database backups

- Install a compatible `pg_dump` and `pg_restore` for [PostgreSQL or Supabase](postgresql.md).
- Install MongoDB Database Tools for [MongoDB](mongodb.md).
- Install age, age-keygen, and rclone for [encrypted remote backups](remote.md). Use the native database tools for the final restore.

[Release v0.1.0](https://github.com/lelianto/dbraft/releases/tag/v0.1.0) was published under the original Backup Center name and contains an executable called `backup-center`. Its commands and `BACKUP_*` settings are covered by the compatibility notes in the [configuration guide](configuration.md).
