import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'

export const repository = 'Pyrokine/claude-tools'
export const workflowPath = '.github/workflows/release.yml'
const root = fileURLToPath(new URL('../../', import.meta.url))
const nativeTargets = {
    'x86_64-unknown-linux-musl': ['linux', 'x64'],
    'x86_64-apple-darwin': ['darwin', 'x64'],
    'aarch64-apple-darwin': ['darwin', 'arm64'],
    'x86_64-pc-windows-msvc': ['win32', 'x64'],
}
const commandOptions = { timeout: 120000, maxBuffer: 256 * 1024 * 1024 }

export const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex')
const positiveInteger = (value) => Number.isSafeInteger(value) && value > 0
/** @param {import('node:buffer').Buffer} bytes */
const json = (bytes) => JSON.parse(bytes.toString('utf8'))
const writeJson = (filename, value) => fs.writeFileSync(filename, `${JSON.stringify(value, null, 2)}\n`, { flag: 'wx' })
const git = (...args) => execFileSync('git', args, { ...commandOptions, cwd: root, encoding: 'utf8' }).trim()
const receiptName = (run) => `history-candidate-${run.id}-${run.run_attempt}`
export const artifactName = (target, run) => `mcp-claude-history-${target}-${run.id}-${run.run_attempt}`

export function archiveNames(target) {
    assert.match(target.platform, /^[a-z0-9_-]+$/, 'Invalid History archive platform label')
    const extension = target.artifact.endsWith('.exe') ? 'zip' : 'tar.gz'
    return [target.target, target.platform].map((name) => `mcp-claude-history-${name}.${extension}`)
}

function sourceIdentity(commit) {
    assert.match(commit ?? '', /^[0-9a-f]{40}$/, 'Expected a complete commit SHA')
    assert.ok(fs.statSync(path.join(root, '.git')).isDirectory(), 'Checkout must contain a real .git directory')
    assert.equal(git('rev-parse', 'HEAD'), commit, 'Checkout differs from expected commit')
    assert.equal(git('status', '--porcelain', '--untracked-files=all'), '', 'Candidate source must be clean')
    const configBytes = fs.readFileSync(path.join(root, '.github/validation.json'))
    const config = json(configBytes)
    assert.equal(config.schemaVersion, 1)
    assert.deepEqual(config.historyTargets.map((entry) => entry.target).sort(), Object.keys(nativeTargets).sort())
    const names = config.historyTargets.flatMap(archiveNames)
    assert.equal(new Set(names).size, 8, 'Expected eight distinct archive names')
    for (const target of config.historyTargets) {
        assert.equal(
            target.artifact,
            target.target.includes('windows') ? 'mcp-claude-history.exe' : 'mcp-claude-history'
        )
        assert.match(target.rust, /^\d+\.\d+\.\d+$/)
    }
    const cargo = fs.readFileSync(path.join(root, 'mcp-claude-history/Cargo.toml'), 'utf8')
    const version = cargo
        .split(/^\[/m)
        .find((section) => section.startsWith('package]'))
        ?.match(/^version = "(?<version>[^"]+)"$/m)?.groups?.version
    assert.ok(version, 'History package version is missing')
    const epoch = Number(git('show', '-s', '--format=%ct', commit))
    assert.ok(positiveInteger(epoch), 'Commit timestamp is invalid')
    return {
        commit,
        version,
        timestamp: new Date(epoch * 1000).toISOString().replace('.000Z', 'Z'),
        configSha256: sha256(configBytes),
        targets: config.historyTargets,
    }
}

function tagEvent(env = process.env, runGit = git) {
    assert.equal(env.GITHUB_REPOSITORY, repository)
    assert.equal(env.GITHUB_EVENT_NAME, 'push')
    const ref = env.GITHUB_REF ?? ''
    assert.match(ref, /^refs\/tags\/v\S+$/)
    const sha = env.GITHUB_SHA ?? ''
    assert.match(sha, /^[0-9a-f]{40}$/, 'Expected a complete GitHub event SHA')
    return { ref, commit: runGit('rev-parse', '--verify', `${sha}^{commit}`) }
}

export function verifyReleaseTag(expectedCommit, { env = process.env, runGit = git } = {}) {
    const { ref, commit } = tagEvent(env, runGit)
    assert.equal(runGit('rev-parse', 'HEAD'), commit, 'Checkout differs from GitHub tag event')
    if (expectedCommit !== undefined) {
        assert.equal(commit, expectedCommit, 'GitHub tag event differs from verified candidate')
    }
    const peeled = `${ref}^{}`
    const refs = new Map(
        runGit('ls-remote', '--exit-code', 'origin', ref, peeled)
            .split('\n')
            .map((line) => {
                const [oid, name] = line.split('\t')
                return [name, oid]
            })
    )
    assert.ok(refs.has(ref), 'Release tag is missing from origin')
    assert.equal(refs.get(peeled) ?? refs.get(ref), commit, 'Release tag differs from GitHub tag event')
    return commit
}

function assertGitHubSource(commit) {
    if (process.env.GITHUB_EVENT_NAME === 'workflow_dispatch') {
        assert.equal(process.env.GITHUB_REPOSITORY, repository)
        assert.equal(process.env.GITHUB_REF, 'refs/heads/main')
        assert.equal(process.env.GITHUB_SHA, commit, 'Dispatch SHA differs from approved commit')
    } else {
        assert.equal(tagEvent().commit, commit, 'GitHub tag event differs from verified candidate')
    }
}

export function validateBuildInfo(info, target, identity) {
    assert.match(
        info?.source_fingerprint ?? '',
        /^fnv1a64:[0-9a-f]{16}$/,
        `Invalid source fingerprint for ${target.target}`
    )
    assert.deepEqual(
        info,
        {
            package_version: identity.version,
            commit: identity.commit,
            target: target.target,
            profile: 'release',
            build_timestamp_utc: identity.timestamp,
            dirty: false,
            reproducible: true,
            source_fingerprint: info.source_fingerprint,
        },
        `Invalid build-info for ${target.target}`
    )
}

export function validateRun(run, workflow, commit, { completed = true } = {}) {
    assert.ok(positiveInteger(workflow.id), 'Invalid workflow ID')
    assert.equal(workflow.path, workflowPath, 'Unexpected workflow path')
    assert.ok(positiveInteger(run.id) && positiveInteger(run.run_attempt), 'Invalid run ID/attempt')
    assert.ok(positiveInteger(run.run_number), 'Invalid run number')
    assert.equal(run.repository?.full_name, repository, 'Candidate repository differs')
    assert.equal(run.head_repository?.full_name, repository, 'Candidate comes from a fork')
    assert.ok(positiveInteger(run.repository.id), 'Invalid repository ID')
    assert.equal(run.head_repository.id, run.repository.id, 'Candidate head repository differs')
    assert.equal(run.repository.fork, false, 'Candidate repository is a fork')
    assert.equal(run.head_repository.fork, false, 'Candidate head is a fork')
    assert.equal(run.workflow_id, workflow.id, 'Unexpected workflow ID')
    assert.equal(run.path, workflowPath, 'Unexpected run workflow path')
    assert.equal(run.event, 'workflow_dispatch', 'Candidate must be a manual non-publishing run')
    assert.equal(run.head_branch, 'main', 'Candidate must come from main')
    assert.equal(run.head_sha, commit, 'Candidate commit differs from expected SHA')
    for (const repo of [run.repository, run.head_repository]) {
        assert.equal(repo?.full_name, repository, 'Candidate belongs to another repository')
        assert.equal(repo.fork, false, 'Fork candidates are not accepted')
        assert.ok(positiveInteger(repo.id), 'Invalid repository ID')
    }
    assert.equal(run.repository.id, run.head_repository.id, 'Head repository differs from source repository')
    assert.equal(run.status, completed ? 'completed' : 'in_progress', 'Candidate has not reached the required state')
    assert.equal(run.conclusion, completed ? 'success' : null, 'Candidate run did not succeed')
}

export function validateArtifact(artifact, run, name, now = Date.now()) {
    assert.ok(positiveInteger(artifact?.id), `Missing immutable artifact: ${name}`)
    assert.equal(artifact.name, name, 'Artifact belongs to another run attempt')
    assert.equal(artifact.expired, false, `Artifact expired: ${name}`)
    assert.ok(Date.parse(artifact.expires_at) > now, `Artifact expiry is invalid or elapsed: ${name}`)
    assert.match(artifact.digest ?? '', /^sha256:[0-9a-f]{64}$/, 'Artifact SHA-256 digest is missing')
    assert.equal(artifact.workflow_run?.id, run.id, 'Artifact belongs to another run')
    assert.equal(artifact.workflow_run.repository_id, run.repository.id, 'Artifact source repository differs')
    assert.equal(artifact.workflow_run.head_repository_id, run.repository.id, 'Artifact head repository differs')
    assert.equal(artifact.workflow_run.head_branch, 'main', 'Artifact branch differs')
    assert.equal(artifact.workflow_run.head_sha, run.head_sha, 'Artifact commit differs')
}

export function validateFiles(files, target) {
    assert.ok(Array.isArray(files), 'Asset manifest is missing')
    assert.deepEqual(files.map((file) => file.name).sort(), archiveNames(target).sort(), 'Asset set is incomplete')
    for (const file of files) {
        assert.match(file.sha256 ?? '', /^[0-9a-f]{64}$/, 'Invalid asset SHA-256')
    }
    assert.equal(files[0].sha256, files[1].sha256, 'Stable and target archives must have identical bytes')
}

function validateTarget(manifest, target, identity, run) {
    assert.equal(manifest.schemaVersion, 1)
    assert.equal(manifest.target, target.target)
    assert.equal(manifest.runId, run.id, 'Target manifest belongs to another run')
    assert.equal(manifest.runAttempt, run.run_attempt, 'Target manifest belongs to another attempt')
    validateBuildInfo(manifest.buildInfo, target, identity)
    validateFiles(manifest.files, target)
}

function validateReceiptIdentity(receipt, identity) {
    assert.equal(receipt.schemaVersion, 1)
    assert.equal(receipt.repository, repository)
    assert.equal(receipt.workflow.path, workflowPath)
    assert.ok(positiveInteger(receipt.workflow.id), 'Invalid receipt workflow ID')
    assert.equal(receipt.commit, identity.commit)
    assert.ok(positiveInteger(receipt.runId) && positiveInteger(receipt.runAttempt), 'Invalid receipt run ID/attempt')
    assert.equal(receipt.configSha256, identity.configSha256, 'Candidate validation configuration differs')
    assert.equal(receipt.version, identity.version)
    assert.equal(receipt.buildTimestampUtc, identity.timestamp)
    assert.deepEqual(
        receipt.targets.map((entry) => entry.target).sort(),
        identity.targets.map((entry) => entry.target).sort()
    )
    const run = { id: receipt.runId, run_attempt: receipt.runAttempt }
    const ids = new Set()
    for (const target of identity.targets) {
        const entry = receipt.targets.find((value) => value.target === target.target)
        validateTarget(entry, target, identity, run)
        assert.ok(positiveInteger(entry.artifact.id) && !ids.has(entry.artifact.id), 'Invalid or repeated artifact ID')
        ids.add(entry.artifact.id)
        assert.equal(entry.artifact.name, artifactName(target.target, run))
        assert.match(entry.artifact.digest ?? '', /^sha256:[0-9a-f]{64}$/)
    }
}

export function validateReceipt(receipt, identity, run, workflow, artifacts) {
    validateReceiptIdentity(receipt, identity)
    assert.deepEqual(receipt.workflow, { id: workflow.id, path: workflowPath })
    assert.equal(receipt.runId, run.id, 'Receipt belongs to another run')
    assert.equal(receipt.runAttempt, run.run_attempt, 'Receipt belongs to another attempt')
    for (const target of receipt.targets) {
        const artifact = artifacts.find((value) => value.id === target.artifact.id)
        validateArtifact(artifact, run, artifactName(target.target, run))
        assert.deepEqual(target.artifact, { id: artifact.id, name: artifact.name, digest: artifact.digest })
    }
}

function githubApi(route, { binary = false } = {}) {
    const bytes = execFileSync('gh', ['api', '--hostname', 'github.com', route], commandOptions)
    return binary ? bytes : json(bytes)
}

function listPages(api, route, key) {
    const values = []
    for (let page = 1; ; ++page) {
        const result = api(`${route}${route.includes('?') ? '&' : '?'}per_page=100&page=${page}`)[key]
        assert.ok(Array.isArray(result), `GitHub did not return ${key}`)
        values.push(...result)
        if (result.length < 100) {
            return values
        }
    }
}

export function readArtifact(artifact, names, api = githubApi) {
    const bytes = api(`repos/${repository}/actions/artifacts/${artifact.id}/zip`, { binary: true })
    assert.equal(`sha256:${sha256(bytes)}`, artifact.digest, 'Downloaded artifact ZIP digest differs')
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'history-artifact-'))
    try {
        const archive = path.join(directory, 'artifact.zip')
        fs.writeFileSync(archive, bytes, { flag: 'wx' })
        const entries = execFileSync('unzip', ['-Z1', archive], { ...commandOptions, encoding: 'utf8' })
            .trimEnd()
            .split('\n')
        assert.deepEqual(entries.sort(), [...names].sort(), 'Artifact ZIP contains an unexpected or missing file')
        return new Map(names.map((name) => [name, execFileSync('unzip', ['-p', archive, name], commandOptions)]))
    } finally {
        fs.rmSync(directory, { recursive: true, force: true })
    }
}

function uniqueArtifact(artifacts, name) {
    const matches = artifacts.filter((artifact) => artifact.name === name)
    assert.equal(matches.length, 1, `Expected one immutable artifact: ${name}`)
    return matches[0]
}

export function createReceipt(identity, run, workflow, artifacts, read = readArtifact) {
    const targets = identity.targets.map((target) => {
        const artifact = uniqueArtifact(artifacts, artifactName(target.target, run))
        validateArtifact(artifact, run, artifact.name)
        const contents = read(artifact, ['target.json', ...archiveNames(target)])
        const manifest = json(contents.get('target.json'))
        validateTarget(manifest, target, identity, run)
        for (const file of manifest.files) {
            assert.equal(sha256(contents.get(file.name)), file.sha256, `Asset digest differs: ${file.name}`)
        }
        return { ...manifest, artifact: { id: artifact.id, name: artifact.name, digest: artifact.digest } }
    })
    const receipt = {
        schemaVersion: 1,
        repository,
        workflow: { id: workflow.id, path: workflowPath },
        commit: identity.commit,
        runId: run.id,
        runAttempt: run.run_attempt,
        configSha256: identity.configSha256,
        version: identity.version,
        buildTimestampUtc: identity.timestamp,
        targets,
    }
    validateReceipt(receipt, identity, run, workflow, artifacts)
    return receipt
}

export function selectCandidate(runs, workflow, commit) {
    const qualified = runs.filter((run) => {
        try {
            validateRun(run, workflow, commit)
            return true
        } catch {
            return false
        }
    })
    qualified.sort((a, b) => b.run_number - a.run_number || b.id - a.id)
    assert.ok(qualified.length, `No successful main ${workflowPath} workflow_dispatch candidate for ${commit}`)
    return qualified[0]
}

export function inspectCandidate(
    identity,
    api = githubApi,
    read = (artifact, names) => readArtifact(artifact, names, api)
) {
    const base = `repos/${repository}/actions`
    const workflow = api(`${base}/workflows/release.yml`)
    assert.equal(workflow.path, workflowPath)
    const runs = listPages(
        api,
        `${base}/workflows/${workflow.id}/runs?event=workflow_dispatch&branch=main&head_sha=${identity.commit}&status=success`,
        'workflow_runs'
    )
    const selected = selectCandidate(runs, workflow, identity.commit)
    // Bind the precise successful attempt before resolving any artifact IDs.
    const run = api(`${base}/runs/${selected.id}/attempts/${selected.run_attempt}`)
    validateRun(run, workflow, identity.commit)
    assert.equal(run.id, selected.id, 'Resolved run differs from pinned selection')
    assert.equal(run.run_attempt, selected.run_attempt, 'Resolved attempt differs from pinned selection')
    assert.equal(run.id, selected.id)
    assert.equal(run.run_attempt, selected.run_attempt)
    const artifacts = listPages(api, `${base}/runs/${run.id}/artifacts`, 'artifacts')
    const receiptArtifact = uniqueArtifact(artifacts, receiptName(run))
    validateArtifact(receiptArtifact, run, receiptName(run))
    const receiptBytes = read(receiptArtifact, ['receipt.json']).get('receipt.json')
    const receipt = json(receiptBytes)
    validateReceipt(receipt, identity, run, workflow, artifacts)
    assert.ok(
        !receipt.targets.some((target) => target.artifact.id === receiptArtifact.id),
        'Receipt reused a target ID'
    )
    const files = new Map([['receipt.json', receiptBytes]])
    for (const target of receipt.targets) {
        const artifact = artifacts.find((entry) => entry.id === target.artifact.id)
        const contents = read(artifact, ['target.json', ...target.files.map((file) => file.name)])
        const manifest = json(contents.get('target.json'))
        const { artifact: metadata, ...expected } = target
        assert.deepEqual(manifest, expected, 'Target manifest differs from successful receipt')
        assert.equal(metadata.id, artifact.id)
        for (const file of target.files) {
            const bytes = contents.get(file.name)
            assert.equal(sha256(bytes), file.sha256, `Asset digest differs: ${file.name}`)
            files.set(file.name, bytes)
        }
    }
    return { run, receipt, receiptArtifact, files }
}

function prepare(identity, targetName) {
    assertGitHubSource(identity.commit)
    assert.equal(process.env.GITHUB_EVENT_NAME, 'workflow_dispatch')
    if (targetName) {
        const target = identity.targets.find((entry) => entry.target === targetName)
        assert.ok(target, 'Unsupported History target')
        assert.deepEqual(
            [process.platform, process.arch],
            nativeTargets[targetName],
            'Build must use the native runner'
        )
        for (const tool of ['rustc', 'cargo']) {
            const version = execFileSync(tool, ['--version'], { ...commandOptions, encoding: 'utf8' })
            assert.ok(version.startsWith(`${tool} ${target.rust} `), `Unexpected ${tool} version: ${version.trim()}`)
        }
    }
    fs.appendFileSync(
        process.env.GITHUB_ENV,
        `MCP_HISTORY_BUILD_COMMIT=${identity.commit}\nMCP_HISTORY_BUILD_TIMESTAMP=${identity.timestamp}\nMCP_HISTORY_BUILD_DIRTY=false\n`
    )
}

function packageTarget(identity, targetName, output) {
    prepare(identity, targetName)
    const target = identity.targets.find((entry) => entry.target === targetName)
    const binaryDirectory = path.join(root, 'mcp-claude-history/target', targetName, 'release')
    const buildInfo = json(execFileSync(path.join(binaryDirectory, target.artifact), ['build-info'], commandOptions))
    validateBuildInfo(buildInfo, target, identity)
    fs.mkdirSync(output)
    const names = archiveNames(target)
    const archive = path.join(output, names[0])
    if (target.artifact.endsWith('.exe')) {
        execFileSync('7z', ['a', archive, target.artifact], {
            ...commandOptions,
            cwd: binaryDirectory,
            stdio: 'inherit',
        })
    } else {
        execFileSync('tar', ['czf', archive, '-C', binaryDirectory, target.artifact], commandOptions)
    }
    fs.copyFileSync(archive, path.join(output, names[1]), fs.constants.COPYFILE_EXCL)
    const manifest = {
        schemaVersion: 1,
        target: targetName,
        runId: Number(process.env.GITHUB_RUN_ID),
        runAttempt: Number(process.env.GITHUB_RUN_ATTEMPT),
        buildInfo,
        files: names.map((name) => ({ name, sha256: sha256(fs.readFileSync(path.join(output, name))) })),
    }
    assert.ok(positiveInteger(manifest.runId) && positiveInteger(manifest.runAttempt), 'Invalid current run identity')
    validateTarget(manifest, target, identity, { id: manifest.runId, run_attempt: manifest.runAttempt })
    sourceIdentity(identity.commit)
    writeJson(path.join(output, 'target.json'), manifest)
}

export function verifyAssets(identity, directory, expectedReceiptHash) {
    assert.match(expectedReceiptHash ?? '', /^[0-9a-f]{64}$/, 'Expected receipt SHA-256 is required')
    assert.ok(fs.lstatSync(path.join(directory, 'receipt.json')).isFile(), 'Receipt must be a regular file')
    const receiptBytes = fs.readFileSync(path.join(directory, 'receipt.json'))
    assert.equal(sha256(receiptBytes), expectedReceiptHash, 'Receipt changed during transfer')
    const receipt = json(receiptBytes)
    // Provenance was checked by the read-only resolver; this job checks the immutable transfer and asset bytes.
    validateReceiptIdentity(receipt, identity)
    const names = ['receipt.json']
    for (const target of receipt.targets) {
        for (const file of target.files) {
            const filename = path.join(directory, file.name)
            assert.ok(fs.lstatSync(filename).isFile(), 'Release input must be a regular file')
            assert.equal(sha256(fs.readFileSync(filename)), file.sha256, `Release asset digest differs: ${file.name}`)
            names.push(file.name)
        }
    }
    assert.deepEqual(fs.readdirSync(directory).sort(), names.sort(), 'Unexpected release upload inputs')
}

function output(values) {
    if (process.env.GITHUB_OUTPUT) {
        fs.appendFileSync(
            process.env.GITHUB_OUTPUT,
            Object.entries(values)
                .map(([key, value]) => `${key}=${value}\n`)
                .join('')
        )
    }
    console.log(JSON.stringify(values))
}

function main() {
    const { positionals, values } = parseArgs({
        allowPositionals: true,
        options: {
            'expected-commit': { type: 'string' },
            target: { type: 'string' },
            output: { type: 'string' },
            directory: { type: 'string' },
            'receipt-sha256': { type: 'string' },
        },
    })
    assert.equal(positionals.length, 1, 'Choose prepare, package, collect, candidate, tag or verify-assets')
    const [command] = positionals
    if (command === 'tag') {
        output({ commit: verifyReleaseTag(values['expected-commit']) })
        return
    }
    const identity = sourceIdentity(values['expected-commit'])
    if (command === 'prepare') {
        prepare(identity, values.target)
    } else if (command === 'package') {
        assert.ok(
            values.target && path.isAbsolute(values.output ?? ''),
            'Package requires a target and absolute output'
        )
        packageTarget(identity, values.target, values.output)
    } else if (command === 'collect') {
        assertGitHubSource(identity.commit)
        assert.equal(process.env.GITHUB_EVENT_NAME, 'workflow_dispatch')
        assert.ok(path.isAbsolute(values.output ?? ''), 'Receipt output must be absolute')
        const base = `repos/${repository}/actions`
        const workflow = githubApi(`${base}/workflows/release.yml`)
        const run = githubApi(`${base}/runs/${process.env.GITHUB_RUN_ID}/attempts/${process.env.GITHUB_RUN_ATTEMPT}`)
        validateRun(run, workflow, identity.commit, { completed: false })
        assert.equal(run.id, Number(process.env.GITHUB_RUN_ID))
        assert.equal(run.run_attempt, Number(process.env.GITHUB_RUN_ATTEMPT))
        const artifacts = listPages(githubApi, `${base}/runs/${run.id}/artifacts`, 'artifacts')
        const receipt = createReceipt(identity, run, workflow, artifacts)
        sourceIdentity(identity.commit)
        writeJson(values.output, receipt)
    } else if (command === 'candidate') {
        assertGitHubSource(identity.commit)
        const { run, receiptArtifact, files } = inspectCandidate(identity)
        sourceIdentity(identity.commit)
        const receiptHash = sha256(files.get('receipt.json'))
        if (values.output) {
            assert.ok(path.isAbsolute(values.output), 'Download output must be absolute')
            fs.mkdirSync(values.output)
            for (const [name, bytes] of files) {
                fs.writeFileSync(path.join(values.output, name), bytes, { flag: 'wx' })
            }
            verifyAssets(identity, values.output, receiptHash)
        }
        output({
            run_id: run.id,
            run_attempt: run.run_attempt,
            receipt_artifact_id: receiptArtifact.id,
            receipt_sha256: receiptHash,
        })
    } else if (command === 'verify-assets') {
        assert.ok(path.isAbsolute(values.directory ?? ''), 'Asset directory must be absolute')
        verifyAssets(identity, values.directory, values['receipt-sha256'])
    } else {
        throw new Error(`Unknown command: ${command}`)
    }
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
    try {
        main()
    } catch (error) {
        console.error(error.message)
        process.exitCode = 1
    }
}
