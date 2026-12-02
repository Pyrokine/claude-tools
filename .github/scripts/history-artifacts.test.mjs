import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { test } from 'node:test'
import {
    archiveNames,
    artifactName,
    createReceipt,
    inspectCandidate,
    readArtifact,
    repository,
    selectCandidate,
    sha256,
    validateArtifact,
    validateBuildInfo,
    validateReceipt,
    validateRun,
    verifyAssets,
    verifyReleaseTag,
    workflowPath,
} from './history-artifacts.mjs'

test('History archive labels preserve configured download names and reject invalid names', () => {
    const { historyTargets } = JSON.parse(fs.readFileSync(new URL('../validation.json', import.meta.url), 'utf8'))
    assert.deepEqual(historyTargets.map((target) => archiveNames(target)[1]).sort(), [
        'mcp-claude-history-linux-x86_64.tar.gz',
        'mcp-claude-history-macos-aarch64.tar.gz',
        'mcp-claude-history-macos-x86_64.tar.gz',
        'mcp-claude-history-windows-x86_64.zip',
    ])
    for (const platform of ['linux/x86_64', 'linux.x86_64', 'linux x86_64']) {
        assert.throws(() => archiveNames({ ...historyTargets[0], platform }), /Invalid History archive platform label/)
    }
})

test('release checks the event checkout and current lightweight or annotated tag against the candidate', () => {
    const commit = 'a'.repeat(40)
    const annotation = 'b'.repeat(40)
    const otherCommit = 'c'.repeat(40)
    const ref = 'refs/tags/v1.0.0'
    for (const [eventSha, remoteRefs] of [
        [commit, `${commit}\t${ref}`],
        [annotation, `${annotation}\t${ref}\n${commit}\t${ref}^{}`],
    ]) {
        const env = { GITHUB_REPOSITORY: repository, GITHUB_EVENT_NAME: 'push', GITHUB_REF: ref, GITHUB_SHA: eventSha }
        let checkout = commit
        let current = remoteRefs
        const runGit = (...args) => {
            if (args[0] === 'rev-parse' && args[1] === 'HEAD') {
                return checkout
            }
            if (args[0] === 'rev-parse') {
                assert.deepEqual(args, ['rev-parse', '--verify', `${eventSha}^{commit}`])
                return commit
            }
            assert.deepEqual(args, ['ls-remote', '--exit-code', 'origin', ref, `${ref}^{}`])
            return current
        }
        assert.equal(verifyReleaseTag(undefined, { env, runGit }), commit)
        assert.equal(verifyReleaseTag(commit, { env, runGit }), commit)
        assert.throws(() => verifyReleaseTag(otherCommit, { env, runGit }), /differs from verified candidate/)
        current = `${otherCommit}\t${ref}`
        assert.throws(() => verifyReleaseTag(commit, { env, runGit }), /Release tag differs/)
        checkout = otherCommit
        assert.throws(() => verifyReleaseTag(commit, { env, runGit }), /Checkout differs/)
    }
})

function fixture() {
    const identity = {
        commit: 'a'.repeat(40),
        version: '2.2.2',
        timestamp: '2026-11-21T12:00:00Z',
        configSha256: 'b'.repeat(64),
        targets: [
            ['x86_64-unknown-linux-musl', 'linux-x86_64'],
            ['x86_64-apple-darwin', 'macos-x86_64'],
            ['aarch64-apple-darwin', 'macos-aarch64'],
            ['x86_64-pc-windows-msvc', 'windows-x86_64'],
        ].map(([target, platform]) => ({
            target,
            platform,
            artifact: target.includes('windows') ? 'mcp-claude-history.exe' : 'mcp-claude-history',
        })),
    }
    const workflow = { id: 100, path: workflowPath }
    const run = {
        id: 200,
        run_number: 12,
        run_attempt: 2,
        workflow_id: workflow.id,
        path: workflowPath,
        event: 'workflow_dispatch',
        head_branch: 'main',
        head_sha: identity.commit,
        repository: { id: 300, full_name: repository, fork: false },
        head_repository: { id: 300, full_name: repository, fork: false },
        status: 'completed',
        conclusion: 'success',
    }
    const contents = new Map()
    const artifacts = identity.targets.map((target, index) => {
        const bytes = Buffer.from(`archive for ${target.target}`)
        const manifest = {
            schemaVersion: 1,
            target: target.target,
            runId: run.id,
            runAttempt: run.run_attempt,
            buildInfo: {
                package_version: identity.version,
                commit: identity.commit,
                target: target.target,
                profile: 'release',
                build_timestamp_utc: identity.timestamp,
                dirty: false,
                reproducible: true,
                source_fingerprint: 'fnv1a64:0123456789abcdef',
            },
            files: archiveNames(target).map((name) => ({ name, sha256: sha256(bytes) })),
        }
        const id = index + 1
        contents.set(
            id,
            new Map([
                ['target.json', Buffer.from(JSON.stringify(manifest))],
                ...manifest.files.map((file) => [file.name, bytes]),
            ])
        )
        return {
            id,
            name: artifactName(target.target, run),
            expired: false,
            expires_at: '2099-01-01T00:00:00Z',
            digest: `sha256:${sha256(Buffer.from(`zip-${id}`))}`,
            workflow_run: {
                id: run.id,
                repository_id: run.repository.id,
                head_repository_id: run.repository.id,
                head_branch: 'main',
                head_sha: identity.commit,
            },
        }
    })
    const read = (artifact, names) => {
        const files = contents.get(artifact.id)
        assert.deepEqual([...files.keys()].sort(), [...names].sort())
        return files
    }
    const receipt = createReceipt(identity, run, workflow, artifacts, read)
    const receiptArtifact = {
        ...structuredClone(artifacts[0]),
        id: 10,
        name: `history-candidate-${run.id}-${run.run_attempt}`,
    }
    artifacts.push(receiptArtifact)
    const syncReceipt = () =>
        contents.set(receiptArtifact.id, new Map([['receipt.json', Buffer.from(JSON.stringify(receipt))]]))
    syncReceipt()
    const runs = [run]
    const calls = []
    const api = (route) => {
        calls.push(route)
        const base = `repos/${repository}/actions`
        if (route === `${base}/workflows/release.yml`) {
            return workflow
        }
        if (route.startsWith(`${base}/workflows/${workflow.id}/runs?`)) {
            return { workflow_runs: runs }
        }
        if (route === `${base}/runs/${run.id}/attempts/${run.run_attempt}`) {
            return run
        }
        if (route.startsWith(`${base}/runs/${run.id}/artifacts?`)) {
            return { artifacts }
        }
        throw new Error(`Unexpected API call: ${route}`)
    }
    return {
        identity,
        workflow,
        run,
        artifacts,
        receipt,
        receiptArtifact,
        contents,
        read,
        api,
        calls,
        runs,
        syncReceipt,
    }
}

function verify(value) {
    validateReceipt(value.receipt, value.identity, value.run, value.workflow, value.artifacts)
}

test('candidate contains all four native targets and exactly eight byte-identical archive aliases', () => {
    const value = fixture()
    validateRun(value.run, value.workflow, value.identity.commit)
    verify(value)
    const { run, receipt, files } = inspectCandidate(value.identity, value.api, value.read)
    assert.equal(run.id, value.run.id)
    assert.deepEqual(receipt, value.receipt)
    assert.equal(files.size, 9)
    assert.ok(value.calls.includes(`repos/${repository}/actions/runs/${run.id}/attempts/2`))
    assert.deepEqual(
        value.identity.targets.flatMap(archiveNames).sort(),
        [
            'mcp-claude-history-x86_64-unknown-linux-musl.tar.gz',
            'mcp-claude-history-linux-x86_64.tar.gz',
            'mcp-claude-history-x86_64-apple-darwin.tar.gz',
            'mcp-claude-history-macos-x86_64.tar.gz',
            'mcp-claude-history-aarch64-apple-darwin.tar.gz',
            'mcp-claude-history-macos-aarch64.tar.gz',
            'mcp-claude-history-x86_64-pc-windows-msvc.zip',
            'mcp-claude-history-windows-x86_64.zip',
        ].sort()
    )
})

for (const [name, mutate] of [
    ['wrong SHA', (run) => (run.head_sha = 'c'.repeat(40))],
    ['fork name', (run) => (run.head_repository.full_name = 'someone/claude-tools')],
    ['fork ID', (run) => ++run.head_repository.id],
    ['fork flag', (run) => (run.head_repository.fork = true)],
    ['wrong repository', (run) => (run.repository.full_name = 'someone/claude-tools')],
    ['wrong workflow ID', (run) => ++run.workflow_id],
    ['wrong workflow path', (run) => (run.path = '.github/workflows/other.yml')],
    ['pull request event', (run) => (run.event = 'pull_request')],
    ['wrong branch', (run) => (run.head_branch = 'feature')],
    ['unfinished run', (run) => (run.status = 'in_progress')],
    ['failed run', (run) => (run.conclusion = 'failure')],
    ['cancelled run', (run) => (run.conclusion = 'cancelled')],
    ['missing attempt', (run) => delete run.run_attempt],
]) {
    test(`reject candidate run: ${name}`, () => {
        const value = fixture()
        mutate(value.run)
        assert.throws(() => validateRun(value.run, value.workflow, value.identity.commit))
        assert.throws(() => inspectCandidate(value.identity, value.api, value.read), /No successful/)
    })
}

test('receipt collection accepts only its in-progress producer while consumption requires success', () => {
    const value = fixture()
    value.run.status = 'in_progress'
    value.run.conclusion = null
    assert.doesNotThrow(() => validateRun(value.run, value.workflow, value.identity.commit, { completed: false }))
    assert.throws(() => validateRun(value.run, value.workflow, value.identity.commit))
    value.run.conclusion = 'cancelled'
    assert.throws(() => validateRun(value.run, value.workflow, value.identity.commit, { completed: false }))
})

test('select newest successful qualifying run deterministically, without accepting a newer fork', () => {
    const value = fixture()
    const newer = { ...value.run, id: 201, run_number: 13 }
    const fork = { ...newer, id: 202, run_number: 14, head_repository: { ...newer.head_repository, fork: true } }
    assert.equal(selectCandidate([fork, value.run, newer], value.workflow, value.identity.commit), newer)
    value.workflow.path = '.github/workflows/other.yml'
    assert.throws(() => selectCandidate([value.run], value.workflow, value.identity.commit), /No successful/)
})

for (const [name, mutate] of [
    ['expired flag', (artifact) => (artifact.expired = true)],
    ['elapsed expiry', (artifact) => (artifact.expires_at = '2000-01-01T00:00:00Z')],
    ['invalid expiry', (artifact) => (artifact.expires_at = 'invalid')],
    ['other attempt name', (artifact) => (artifact.name = artifact.name.replace(/-2$/, '-1'))],
    ['missing digest', (artifact) => delete artifact.digest],
    ['other source run', (artifact) => ++artifact.workflow_run.id],
    ['other source repository', (artifact) => ++artifact.workflow_run.repository_id],
    ['fork artifact', (artifact) => ++artifact.workflow_run.head_repository_id],
    ['other source SHA', (artifact) => (artifact.workflow_run.head_sha = 'd'.repeat(40))],
    ['other source branch', (artifact) => (artifact.workflow_run.head_branch = 'feature')],
]) {
    test(`reject artifact: ${name}`, () => {
        const value = fixture()
        mutate(value.artifacts[0])
        assert.throws(() =>
            validateArtifact(value.artifacts[0], value.run, artifactName(value.identity.targets[0].target, value.run))
        )
        assert.throws(() => inspectCandidate(value.identity, value.api, value.read))
    })
}

for (const [name, mutate] of [
    ['receipt SHA', (receipt) => (receipt.commit = 'd'.repeat(40))],
    ['receipt run', (receipt) => ++receipt.runId],
    ['receipt attempt', (receipt) => ++receipt.runAttempt],
    ['validation configuration', (receipt) => (receipt.configSha256 = 'd'.repeat(64))],
    ['receipt workflow', (receipt) => ++receipt.workflow.id],
    ['missing target', (receipt) => receipt.targets.pop()],
    ['duplicate target', (receipt) => (receipt.targets[1] = structuredClone(receipt.targets[0]))],
    ['missing archive', (receipt) => receipt.targets[0].files.pop()],
    ['duplicate archive', (receipt) => (receipt.targets[0].files[1] = structuredClone(receipt.targets[0].files[0]))],
    ['unsafe asset name', (receipt) => (receipt.targets[0].files[0].name = '../outside')],
    ['nonidentical aliases', (receipt) => (receipt.targets[0].files[0].sha256 = 'd'.repeat(64))],
    ['replaced artifact ID', (receipt) => (receipt.targets[0].artifact.id = 500)],
    ['replaced artifact digest', (receipt) => (receipt.targets[0].artifact.digest = `sha256:${'d'.repeat(64)}`)],
    ['build version', (receipt) => (receipt.targets[0].buildInfo.package_version = '0.0.0')],
    ['build commit', (receipt) => (receipt.targets[0].buildInfo.commit = 'd'.repeat(40))],
    ['build target', (receipt) => (receipt.targets[0].buildInfo.target = 'unknown')],
    ['build profile', (receipt) => (receipt.targets[0].buildInfo.profile = 'debug')],
    ['build timestamp', (receipt) => (receipt.targets[0].buildInfo.build_timestamp_utc = 'unknown')],
    ['dirty build', (receipt) => (receipt.targets[0].buildInfo.dirty = true)],
    ['unreproducible build', (receipt) => (receipt.targets[0].buildInfo.reproducible = false)],
]) {
    test(`reject receipt: ${name}`, () => {
        const value = fixture()
        mutate(value.receipt)
        value.syncReceipt()
        assert.throws(() => verify(value))
        assert.throws(() => inspectCandidate(value.identity, value.api, value.read))
    })
}

test('expired or missing receipt and missing target artifact fail before any release files are returned', () => {
    for (const change of [
        (value) => (value.receiptArtifact.expired = true),
        (value) => value.artifacts.pop(),
        (value) => value.artifacts.shift(),
        (value) => (value.receiptArtifact.name = 'history-candidate-200-1'),
    ]) {
        const value = fixture()
        change(value)
        assert.throws(() => inspectCandidate(value.identity, value.api, value.read))
    }
})

test('a pinned latest attempt changing state is rejected without falling back to an earlier run', () => {
    const value = fixture()
    const api = (route) => {
        const result = value.api(route)
        return route.includes('/attempts/') ? { ...result, conclusion: 'failure' } : result
    }
    assert.throws(() => inspectCandidate(value.identity, api, value.read), /did not succeed/)
})

test('a specific run ID and attempt remain pinned after listing candidates', () => {
    for (const key of ['id', 'run_attempt']) {
        const value = fixture()
        const api = (route) => {
            const result = value.api(route)
            return route.includes('/attempts/') ? { ...result, [key]: result[key] + 1 } : result
        }
        assert.throws(() => inspectCandidate(value.identity, api, value.read), /differs from pinned selection/)
    }
})

test('candidate lookup reads subsequent API pages instead of treating the first page as complete', () => {
    const value = fixture()
    const api = (route) => {
        if (route.includes('/runs?')) {
            return route.endsWith('page=1')
                ? { workflow_runs: Array.from({ length: 100 }, () => ({ ...value.run, conclusion: 'failure' })) }
                : { workflow_runs: [value.run] }
        }
        if (route.includes('/artifacts?')) {
            return route.endsWith('page=1')
                ? {
                      artifacts: Array.from({ length: 100 }, (_, index) => ({
                          id: 1000 + index,
                          name: `unrelated-${index}`,
                      })),
                  }
                : { artifacts: value.artifacts }
        }
        return value.api(route)
    }
    assert.equal(inspectCandidate(value.identity, api, value.read).files.size, 9)
})

test('changed target manifest, archive bytes and target attempt are rejected during collection and consumption', () => {
    for (const kind of ['manifest', 'archive', 'attempt']) {
        const value = fixture()
        const contents = value.contents.get(value.artifacts[0].id)
        if (kind === 'archive') {
            contents.set(value.receipt.targets[0].files[0].name, Buffer.from('corrupted'))
        } else {
            const manifest = JSON.parse(contents.get('target.json'))
            if (kind === 'attempt') {
                ++manifest.runAttempt
            } else {
                manifest.buildInfo.commit = 'f'.repeat(40)
            }
            contents.set('target.json', Buffer.from(JSON.stringify(manifest)))
        }
        assert.throws(() => createReceipt(value.identity, value.run, value.workflow, value.artifacts, value.read))
        assert.throws(() => inspectCandidate(value.identity, value.api, value.read))
    }
})

test('actual artifact ZIP bytes are verified before extraction, and only exact filenames are read', (context) => {
    if (spawnSync('unzip', ['-v']).status !== 0) {
        context.skip('unzip is required by the Ubuntu-only artifact resolver')
        return
    }
    const valid = Buffer.from(
        'UEsDBBQAAAAAAKMEdl2cb3wwDwAAAA8AAAAMAAAAcmVjZWlwdC5qc29ueyJ2YWxpZCI6dHJ1ZX0KUEsBAhQDFAAAAAAAowR2XZxvfDAPAAAADwAAAAwAAAAAAAAAAAAAAIABAAAAAHJlY2VpcHQuanNvblBLBQYAAAAAAQABADoAAAA5AAAAAAA=',
        'base64'
    )
    const unsafe = Buffer.from(
        'UEsDBBQAAAAAAKMEdl2cb3wwDwAAAA8AAAAMAAAAcmVjZWlwdC5qc29ueyJ2YWxpZCI6dHJ1ZX0KUEsDBBQAAAAAAKMEdl0xGwlSCgAAAAoAAAAKAAAALi4vb3V0c2lkZXVuZXhwZWN0ZWRQSwECFAMUAAAAAACjBHZdnG98MA8AAAAPAAAADAAAAAAAAAAAAAAAgAEAAAAAcmVjZWlwdC5qc29uUEsBAhQDFAAAAAAAowR2XTEbCVIKAAAACgAAAAoAAAAAAAAAAAAAAIABOQAAAC4uL291dHNpZGVQSwUGAAAAAAIAAgByAAAAawAAAAAA',
        'base64'
    )
    const artifact = { id: 42, digest: `sha256:${sha256(valid)}` }
    const api = (route, options) => {
        assert.equal(route, `repos/${repository}/actions/artifacts/42/zip`)
        assert.equal(options.binary, true)
        return valid
    }
    assert.equal(readArtifact(artifact, ['receipt.json'], api).get('receipt.json').toString(), '{"valid":true}\n')
    assert.throws(
        () => readArtifact({ ...artifact, digest: `sha256:${'0'.repeat(64)}` }, ['receipt.json'], api),
        /ZIP digest differs/
    )
    assert.throws(() => readArtifact(artifact, ['missing.json'], api), /unexpected or missing file/)
    assert.throws(
        () => readArtifact({ ...artifact, digest: `sha256:${sha256(unsafe)}` }, ['receipt.json'], () => unsafe),
        /unexpected or missing file/
    )
})

test('write-permission upload job rechecks immutable receipt, all eight hashes, and exact regular-file inputs', () => {
    const value = fixture()
    const result = inspectCandidate(value.identity, value.api, value.read)
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'history-release-test-'))
    try {
        for (const [name, bytes] of result.files) {
            fs.writeFileSync(path.join(directory, name), bytes)
        }
        const receiptHash = sha256(result.files.get('receipt.json'))
        assert.doesNotThrow(() => verifyAssets(value.identity, directory, receiptHash))
        assert.throws(() => verifyAssets(value.identity, directory, '0'.repeat(64)), /Receipt changed/)
        fs.writeFileSync(path.join(directory, 'unexpected.txt'), 'extra')
        assert.throws(() => verifyAssets(value.identity, directory, receiptHash), /Unexpected release upload inputs/)
        fs.unlinkSync(path.join(directory, 'unexpected.txt'))
        const name = value.receipt.targets[0].files[0].name
        fs.writeFileSync(path.join(directory, name), 'corrupted')
        assert.throws(() => verifyAssets(value.identity, directory, receiptHash), /asset digest differs/)
        fs.unlinkSync(path.join(directory, name))
        assert.throws(() => verifyAssets(value.identity, directory, receiptHash), /ENOENT/)
    } finally {
        fs.rmSync(directory, { recursive: true, force: true })
    }
})

test('native build-info validator requires every identity field from the actual executable', () => {
    const value = fixture()
    const target = value.identity.targets[0]
    const info = value.receipt.targets[0].buildInfo
    assert.doesNotThrow(() => validateBuildInfo(info, target, value.identity))
    assert.throws(
        () => validateBuildInfo({ ...info, source_fingerprint: undefined }, target, value.identity),
        /source fingerprint/
    )
    assert.throws(
        () => validateBuildInfo({ ...info, source_fingerprint: 'fnv1a64:0' }, target, value.identity),
        /source fingerprint/
    )
    assert.throws(() => validateBuildInfo({ ...info, dirty: 'false' }, target, value.identity))
    assert.throws(() => validateBuildInfo({ ...info, extra: true }, target, value.identity))
})
