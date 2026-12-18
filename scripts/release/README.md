# Release packaging

`pack.sh` turns a built runtime bundle (`apps/runtime/dist`) into the archive the phone deploy
script installs. The tagged release workflow (`.github/workflows/release.yml`) runs the same
script. Repacking identical build inputs with the same version, commit, timestamp and tools
produces the same bytes. The source map is an input, so compare it too when builds differ.

## Usage

```sh
pnpm build
node scripts/release/check-native.mjs
scripts/release/pack.sh v1.2.3                                   # real versions only
scripts/release/pack.sh --allow-test-version v0.0.0-test         # local dry run
(cd dist/release && sha256sum -c SHA256SUMS)
```

Use `--out <dir>` to change the output directory from `dist/release`. The `--commit <sha>` option
defaults to `GITHUB_SHA`, then `git rev-parse HEAD`. `SOURCE_DATE_EPOCH` defaults to the commit time.
Packing needs Node, GNU tar, gzip, diff and sha256sum or shasum. The native check uses the
installed dependencies and the bundle source map to inspect the packages included in the build.

`smoke.sh <unpacked-dir> [arch]` runs `--self-check`, `migrate` and `--self-check` again from an
unpacked archive against `DATABASE_URL`. Use a disposable database because the test applies
migrations. Set `KEEL_RELEASE` to check the reported version. Both reports must include every
expected check. Providers may be skipped. Only migrations, runtime flags and the vector backend
may warn before migration. The final check requires every migration to be applied.

## Release names

- A published version must match `^v[0-9]+\.[0-9]+\.[0-9]+$`, for example `v0.1.0`. The release
  workflow filters new tags with `v*.*.*` and validates the full name before checkout.
- Local dry runs can pass `--allow-test-version` to accept `vX.Y.Z-<suffix>`. The suffix starts
  with a letter or digit and allows up to 40 further letters, digits, dots or hyphens.
  Actions rejects the flag. CI tests production packaging with `v0.0.0`.
- All names are limited to 64 ASCII characters, matching the phone's deployment limit.

## Verification in CI

The Linux arm64 job packs twice and runs the archive against a fresh PostgreSQL service. A
separate best-effort step streams the same unpacked release to an unprivileged Termux container.
It checks Android arm64, uses Termux PostgreSQL with the memory vector backend, then opens a
web chat session and verifies intake accepts a synthetic message. A warning means Bionic
coverage is unconfirmed. The pre-deploy self-check on the phone remains mandatory.

For new release tags, separate jobs build, attest and publish. Only the last job can create a
release. It checks the attested digest, tag target and existing releases, including drafts.
Investigate any existing draft before retrying. The workflow never updates an existing release.

## Archive contract (consumed by `infra/termux/deploy.sh`)

Release assets for version `<v>` (for example `v0.1.0`):

| Asset                    | Content                                                                                                      |
| ------------------------ | ------------------------------------------------------------------------------------------------------------ |
| `keel-<v>.tar.gz`        | The release archive described below.                                                                         |
| `keel-<v>.tar.gz.sha256` | One line, `<sha256>  keel-<v>.tar.gz`. `deploy.sh` reads it from `<url>.sha256` when no `--sha256` is given. |
| `SHA256SUMS`             | The same line, for `sha256sum -c SHA256SUMS`.                                                                |

The archive also has a GitHub artifact attestation (SLSA build provenance) for
`keel-<v>.tar.gz`, verifiable with
`gh attestation verify keel-<v>.tar.gz --repo Fabb-Sy/keel --signer-workflow Fabb-Sy/keel/.github/workflows/release.yml`.

Layout. Entries sit at the archive root with no top-level directory, so the unpacked directory is
the release directory itself (`~/keel/releases/<v>/`):

```
RELEASE                 version=<v>, commit=<40-hex sha>, source_date_epoch=<int>, one per line
package.json            name, version (<v> without "v"), description, license, engines,
                        "type": "module", "main": "main.js"
main.js                 single-file ESM bundle, every dependency inlined, no node_modules needed
main.js.map             source map
migrations/             Drizzle migrations, identical to packages/db/drizzle
migrations/*.sql
migrations/meta/_journal.json
migrations/meta/*_snapshot.json
```

Guarantees the deploy script can rely on:

- Only regular files and directories. No symlinks, hard links, device nodes, `.node` addons or
  `binding.gyp` files.
- Entry names are relative, contain no parent directory components and match `^[0-9A-Za-z._/@+-]+$`.
- The packer caps archives at 20,000 entries, 512 MiB before compression and 256 MiB compressed.
- `ustar` format, gzip without a stored name or timestamp, entries sorted bytewise, owner and
  group `0`, modes `0644` for files and `0755` for directories, every mtime `SOURCE_DATE_EPOCH`.
  Extract with `--no-same-owner`.
- `node main.js` runs with the release directory as the working directory. The bundle finds its
  migrations at `<dir of main.js>/migrations` (`KEEL_MIGRATIONS_DIR` overrides).
- Commands: `node main.js --self-check` (JSON report on stdout, exit 0 ok, 1 failed check, 78
  config error), `node main.js migrate`, `node main.js` (start the roles in `KEEL_ROLES`).
- The release name is not baked into the bundle: the caller sets `KEEL_RELEASE`. The `RELEASE`
  file records the version and commit for audit.
