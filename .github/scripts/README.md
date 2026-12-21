# Shared validation and release candidates

[中文](./README_zh.md)

Run the same checks locally and on GitHub Actions before publishing. The entry point is `validate.mjs`; exact toolchain
versions and both matrices live in [`../validation.json`](../validation.json).

## Follow the release preparation sequence

Release preparation ends with local candidate commits and their full SHA. Pushes, remote validation and publication then follow the authorization for that candidate.

1. Record the actual release baseline, complete changes and module versions. Prepare independent source, HOME, dependencies and build directories, and check the identities loaded by the MCP server and Extension.
2. Use the shared entry point below for current Linux, minimum-toolchain Linux and native Windows checks. Keep separate setup and verify results.
3. Follow each module guide's case IDs for agent acceptance. Check public responses, independent native observations, file or page effects and final resources. Reuse valid evidence when its inputs and conditions remain unchanged.
4. Establish the stated prerequisites for conditional cases using available isolated environments. Record the specific missing prerequisite when a case remains unverified. Register long-term limits in the module appendix. Failures and unexplained skips block publication.
5. Complete the applicable review, versions, bilingual guidance, actual package-content and privacy checks, then freeze the candidate. After repairs, repeat affected checks and retain valid unaffected evidence.
6. Create local candidate commits by complete feature. Check final content and file modes against the accepted input, then deliver the actual SHA, commit list, versions, acceptance summary, unverified conditions and proposed remote operations. Stop here for external-operation approval.

| Category                            | Scope                                                                                                                                                              | Entry point and decision                                                                                                                              |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| Applicable checks for every release | Shared automated checks, required cases for changed modules, loaded identities, package contents and final resources                                               | This guide and the module guides below, with evidence bound to the actual candidate                                                                   |
| Checks with stated prerequisites    | Networked official test mode, GUI/clipboard, particular Windows agents or rsync profiles, native debugger refusal, and the stated performance-measurement triggers | Follow each case's environment, actions and expectations; execute when the condition is available and record the specific unverified branch otherwise |
| Failure investigation               | Upstream-source review, strace/handle tracing, isolated environment or launcher comparisons                                                                        | Triggered by an observed failure; retain the regression and reusable method after repair, with individual investigation runs in task records          |

| Module                  | Reusable guide                                                       | Agent acceptance chain                                                                                                                                                                                                                                                                  |
| ----------------------- | -------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Chrome server/Extension | [mcp-chrome/TESTING.md](../../mcp-chrome/TESTING.md)                 | Isolated candidate Extension and CDP, public tools, native state and screenshots. Follow the guide for official CF script and cross-origin widget success, failure, reset, phase-confirmed cancellation and recovery; record production-site and official-test-mode results separately. |
| SSH                     | [mcp-ssh/TESTING.md](../../mcp-ssh/TESTING.md)                       | Non-root loopback OpenSSH and native Windows, public synchronization, permissions and agents. Establish actual data dispatch before checking deadlines, cancellation, source/destination state, process exit and zero replay.                                                           |
| History                 | [mcp-claude-history/TESTING.md](../../mcp-claude-history/TESTING.md) | Reproducible synthetic data, binary identity, queries and pagination, budgets, cancellation and resource release. Follow the guide's triggers for same-condition read-cost and memory measurements; private history needs its own data authorization.                                   |

Record automated coverage, agent-driven public-interface acceptance and conditional native observations separately. Check the actual consumer's loaded version after finding installed or built files. Keep run-specific results outside the checkout and repeatable procedures in the module guides.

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

## Create and deliver local candidate commits

After applicable acceptance, review, actual package and documentation checks, group the corresponding source, tests and documentation into complete local feature commits. Use public author/committer identities and check sensitive information and the actual staged changes before committing.

Retain the baseline and recovery information before reorganizing commits. Compare final content and file modes with the accepted input afterward. Keep the primary worktree on `main` under the maintenance convention, integrate independent candidate-branch commits locally, and preserve existing user content and staged state.

Record the full candidate SHA and baseline, then inspect the commits and final worktree state:

```bash
git log --oneline "$BASE_SHA"..HEAD
git rev-parse HEAD
git diff --stat "$BASE_SHA"..HEAD
git status --short
```

Set `BASE_SHA` to the actual release baseline recorded for this preparation. Deliver both full SHAs, module versions, valid acceptance and unverified conditions, and the proposed destination branch and publishing operations. Reuse functional checks when final content and modes match. CI, package `gitHead` and publishing inputs must bind to the actual resulting commit. Preparation stops after delivering the local candidate commits.

## Validate the same-SHA remote candidate after push approval

After push and remote-validation approval for this candidate SHA, push that commit to `origin/main`, then run the non-publishing Release workflow:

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
