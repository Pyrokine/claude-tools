# Shared validation and release candidates

[中文](./README_zh.md)

Run the same checks locally and on GitHub Actions before publishing. The entry point is `validate.mjs`; exact toolchain
versions and both matrices live in [`../validation.json`](../validation.json).

## Validate a local candidate

Use a checkout inside an environment matching the selected profile. Each environment needs its own source copy,
HOME, dependencies, build output and result directory.

| Profile          | Environment                              | Coverage                                                      |
| ---------------- | ---------------------------------------- | ------------------------------------------------------------- |
| `linux-current`  | Current Ubuntu with the pinned toolchain | POSIX, native OpenSSH and current-toolchain checks            |
| `linux-minimum`  | Ubuntu 22.04 with the minimum toolchain  | Supported Node, Rust and Python minimums                      |
| `windows-native` | Windows Server 2025                      | Git Bash, native PowerShell, permissions and DACL concurrency |
| `macos-native`   | Native ARM64 macOS runner                | macOS runtime and filesystem behavior                         |

From the repository root, prepare dependencies, then validate the same source. This example includes uncommitted edits:

```bash
SHA=$(git rev-parse HEAD)
RESULT_DIR=$(mktemp -d)
npm run validate -- --profile linux-current --expected-commit "$SHA" \
  --allow-dirty --phase setup --output "$RESULT_DIR/setup.json"
CARGO_NET_OFFLINE=true npm run validate -- --profile linux-current --expected-commit "$SHA" \
  --allow-dirty --phase verify --output "$RESULT_DIR/verify.json"
```

Preparation needs access to the package sources. Run verification with networking disabled in the prepared Linux
container to check offline behavior. `--phase all`, the default, performs both stages. A setup result covers preparation;
the verify or all result covers the executed automated checks.

For a clean committed candidate, omit `--allow-dirty`. CI requires the full expected SHA to match the checked-out source.
Keep result files outside the checkout. Results record the base commit, dirty state, source identity, expected and actual
tools, individual steps and final state. A changed source snapshot needs its affected checks repeated.
On Windows, a brief sharing conflict delays report replacement. Persistent write errors stop validation and leave the
last complete JSON document in place.

The automated suite includes session-repair fixtures, Elenchus contracts, LF checks, History tests/lint/build/package,
Chrome server and extension checks, repository formatting, and SSH tests/lint/package checks. Failed prerequisites
block their dependent steps; independent checks continue. Any required failure makes the command fail.

### Native environment requirements

Linux OpenSSH tests need a dedicated non-root account with a usable passwd home, `sshd`, `rsync` and `strace`. Isolate the
account's actual home as well as the test processes' `HOME`. The tests create their own loopback server and trust files.
The [`Dockerfile.validation`](./Dockerfile.validation) prepares these dependencies and an independent Chrome installation.
Set `CHROME_PATH` for the native CDP cases; those cases use temporary browser profiles and local pages. The Linux CI
jobs prepare the OpenSSH tools and require a Chrome executable before running the suite.

On Windows, start validation from PowerShell 7 with Git Bash and the pinned tools available on `PATH`. The Windows CI
job starts Git Bash from PowerShell 7 and sets `CHROME_PATH` to the runner's Chrome installation. Preserve the
parent `PSModulePath`. The suite exercises production isolation of Windows PowerShell 5.1, controlled module-path
conflicts, and native History permission/export tests. Match the selected Node and Python versions to the Windows
profile; Unix profiles can use different Python patch versions.

Linux containers share their host kernel. Record the actual OS, compiler and installed tools with each run. Native macOS
coverage runs on the configured cloud hosts. Agent-driven MCP and browser acceptance remains defined in each module's
`TESTING.md` and includes the actual loaded build identity and end-to-end result.

## Produce a candidate before publishing

After local acceptance and authorization for the candidate commit, push and remote validation, run the non-publishing
Release workflow on that approved `main` commit:

```bash
gh workflow run release.yml \
  --repo Pyrokine/claude-tools \
  --ref main \
  -f expected_commit=APPROVED_FULL_SHA
```

This path runs the shared cross-platform suite and builds four History targets. Linux musl, macOS Intel, macOS ARM64
and Windows MSVC each execute the produced binary's `build-info` on a matching native host. The recorded version,
commit, target, profile, timestamp and dirty state must match the candidate inputs.

Each target retains its target-triple archive and stable platform alias with identical bytes. A successful candidate
receipt binds the repository, workflow, SHA, run and attempt, target identities, immutable artifact IDs and asset digests.
The candidate path has read permissions and stores Actions artifacts without creating a tag or Release.

After the applicable publishing and tag authorization, the tag path checks out the push event's SHA and verifies that
`origin` still points to the same commit. It selects a successful candidate for that commit, verifies the eight archives,
and checks the tag again before uploading. A missing, expired or mismatched candidate stops publication. Restore a
complete successful candidate for the required SHA before retrying.

The npm workflow retains its own checked tarball build and OIDC publishing jobs. Enabling either publishing switch
requires the successful Release candidate for the approved SHA. With both switches false, its existing package and real
OIDC validation can run independently. Follow the [maintainer publishing guide](../../README.md#npm-publishing-for-maintainers)
for authorization, registry verification and tag ordering.

## Maintain the shared entry points

```bash
node .github/scripts/validate.mjs --matrix tests
node .github/scripts/validate.mjs --matrix history
npm run test:validation
```

The matrix commands provide JSON to CI and local wrappers. `--module mcp-chrome` or `--module mcp-ssh` reuses the module
checks for the npm build job and consumes `npmBuild` tool versions; its prerequisites cover the tools used by that module.
Keep command changes in the shared runner and toolchain changes in `validation.json`.

Reusable guidance belongs in README and module TESTING files. Put run-specific logs, failures, skips, timestamps and
cleanup records in the task or environment's result directory. See [DESIGN.md](./DESIGN.md) for trust and failure handling.
