# Plan for distributing DBRaft through npm

## Goal

Developers can install DBRaft from a web project, run a first encrypted backup from the terminal or a local coding tool, and see the verification result. The initial target is five minutes from installation to a verified local backup when the native tools and database access are already in place. Measure Google Drive and S3 setup time separately because both need provider authorization.

The first version covers **local**, **Google Drive**, and **S3** destinations. IDE terminals and coding agents use one CLI for database backups, Context Timeline, and stdio MCP.

## Context Timeline in the same package

The `@dbraft/cli` package runs the same binary for `dbraft context` and `dbraft mcp`. Developers can create checkpoints, archive a timeline, and hand off to another agent from the package already installed in the project. `dbraft mcp` provides read access to local context. The operator selects the project when the server starts and can limit access to one task or worktree. See the [Context Timeline and MCP guide](context-quickstart.md#read-only-mcp).

The launcher, platform package staging, and offline installation test are in [`npm/`](../npm/). The official prerelease is available as `@dbraft/cli@next` on npm, and Context Timeline is listed in the [MCP Registry](https://registry.modelcontextprotocol.io/v0.1/servers?search=io.github.lelianto%2Fdbraft-context). Local tarballs can be tested offline.

### Staging and local testing

Run this from a Linux or macOS checkout with Go and Node available. `--host-only` prepares only the platform of that machine. Omit the option to produce the four planned platform packages. The `--out` directory must be new.

```bash
stage="$(mktemp -d)/packages"
node npm/build-packages.mjs --version 0.0.0-test --out "$stage" --host-only
npm pack --ignore-scripts "$stage/cli"
node --test npm/cli.test.mjs
```

The test creates tarballs for the launcher and platform binary, installs both in an empty project with `--offline --ignore-scripts`, then uses `node_modules/.bin/dbraft` to create a checkpoint and call MCP. The platform build produces SHA-256 checksums for release verification. The launcher package carries `llms.txt` and a candidate `server.json` with the same version. To use the published prerelease, run `npm install --save-dev --save-exact @dbraft/cli@0.7.0-rc.4`.

## Discovery for coding agents

| Path | Content |
| --- | --- |
| `/llms.txt` | Public documentation index that is also packaged with the npm CLI. The `/.well-known/llms.txt` alias points to the canonical location. |
| `/.well-known/dbraft.json` | DBRaft discovery index with distribution status and references to other documents. |
| `/.well-known/mcp.json` | MCP metadata with a local installation guide. npm staging adds the versioned package reference to `server.json` for the registration candidate. [MCP Registry format](https://github.com/modelcontextprotocol/registry/blob/main/docs/reference/server-json/generic-server-json.md) |
| `/.well-known/agent-card.json` | A2A 1.0 Agent Card for the public documentation agent. [A2A specification](https://a2a-protocol.org/latest/specification/) |
| `/.well-known/security.txt` | Private disclosure contact according to `SECURITY.md`. Review the expiry date at every release. [RFC 9116](https://www.rfc-editor.org/info/rfc9116/) |

The Agent Card points to `POST /api/a2a`. Send a JSON-RPC `SendMessage` with the `A2A-Version: 1.0` header and a text message about installation, backup, or Context Timeline. The response contains links to public documentation. The documentation agent is stateless. To read evidence from coding agent backups, use stdio MCP started on the machine with the scope chosen by the operator.

```bash
curl -sS http://localhost:3000/api/a2a \
  -H 'Content-Type: application/json' -H 'A2A-Version: 1.0' \
  -d '{"jsonrpc":"2.0","id":1,"method":"SendMessage","params":{"message":{"messageId":"docs-1","role":"ROLE_USER","parts":[{"text":"How do I set up a context handoff with MCP?"}]}}}'
```

## User flow

1. Install the npm package with a pinned version in the project. The official package uses the `@dbraft` scope with the name `@dbraft/cli`.
2. Run the proposed interactive setup command, `dbraft init`. Select a configured database profile or enter a reference to local credentials. Show missing prerequisites before asking the user to run a backup.
3. Choose a backup destination and confirm the database and the directory, folder, or prefix to use.
4. Run the first backup. Show the backup ID, archive location, and verification status after a successful read-back. Provide steps for testing a restore on a separate empty target.
5. After a successful setup, run the same command again from a project task such as `npm run backup:db`. Keep `dbraft check-config`, `dbraft backup`, and the existing recovery commands as part of the flow.

For coding agents, provide concise output that covers the stage, status, and required fix. The noninteractive path uses an existing profile. It stops with a message that explains the missing fields if the configuration is incomplete. During setup, the user confirms the first operation that writes a backup. Schedules remain a separate setting in cron or the worker.

## Storage destinations

| Destination | Setup and verification |
| --- | --- |
| Local | The initial option that needs the least configuration. Use a private directory outside the checkout. Test the local backend already available through rclone before adding an adapter. Produce an encrypted archive and signed manifest, then verify by reading the archive back. |
| Google Drive | Reuse an rclone remote that is already authorized. If there is none, guide the user through OAuth configuration and an access check for a dedicated folder. Store the token in the rclone configuration and use a dedicated folder per database profile. |
| S3 | Reuse an rclone remote or an AWS configuration that fits the backend. Ask for the bucket, region, and prefix. Test access with permissions limited to that prefix and use credentials through a mechanism that is already supported. |

Use the existing CLI archive and manifest format so that artifacts stay recoverable with the DBRaft binary. Store recovery material separately from the backup target. The project configuration contains only settings that are safe to share or names that refer to secrets. Output masking covers URLs that contain credentials, OAuth tokens, and key material. See the [remote backup guide](remote.md), [CLI reference](cli-reference.md), and [recovery guide](recovery.md).

## Packages and publication

- Package Go binaries from the same release tag as the GitHub Release. The main package provides the `dbraft` command and selects the platform package pinned to the same version. Use `os` and `cpu` metadata for platform packages. The initial targets are Linux and macOS on AMD64 and ARM64. The binary is available when npm installation completes. If the platform package is not installed, the launcher prints a diagnostic that points to the verified release archives. [npm package.json specification](https://docs.npmjs.com/files/package.json/)
- Package the binary, license, and third-party notices. Before packaging, match the binary's SHA-256 with the binary extracted from the release archive for the same platform. Test installation with `--ignore-scripts`. Run backups only when the user, or a task they configured, calls the command.
- Use npm Trusted Publishing through OIDC in the designated GitHub Actions workflow for the main and platform packages. Verify the provenance of public packages from the public repository. Enable maintainer 2FA and restrict publishing with traditional tokens after the OIDC flow is verified. Consider maintainer approval through staged publishing if it is available for the chosen release flow. [npm Trusted Publishing guide](https://docs.npmjs.com/trusted-publishers/)
- Publish candidates to the npm `next` tag and test the packages actually fetched from the registry. Make sure that all platform versions are available before moving the `latest` tag. Keep distributing GitHub archives for hosts that install the CLI directly. [DBRaft installation guide](installation.md)

## Implementation stages and completion criteria

1. **CLI package.** Start with launcher tests for platform selection, argument forwarding, exit codes, and failure when the binary is unavailable. Test `npm pack` and installation into an empty project. Make sure that `dbraft --version` shows the tag version on all four targets.
2. **Setup and local backup.** Write tests for missing prerequisites, a backup location outside the checkout, cancellation, name collisions, and verification failures. Prove that an encrypted local backup of a synthetic fixture can be restored to an empty target and matches the source. Measure the time of the first flow.
3. **Google Drive and S3.** Use automated tests with synthetic fixtures for authorization errors, write permissions, and objects that fail read-back. Run one full backup and restore per provider with a test account or resource. Use encrypted archives for all upload tests.
4. **Release candidate.** Run `go test ./...` and `go vet ./...`. Pass the cross-platform package tests, match checksums, and verify provenance on the registry. Document the first flow from the terminal and a coding tool, the native prerequisites, and how to resolve the most common errors. Promote the package to `latest` after all of these checks pass.
