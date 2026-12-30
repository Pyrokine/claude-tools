import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import {
    assertIdentity,
    checkPackage,
    executeSteps,
    loadConfig,
    makeSteps,
    matrixFor,
    nodeEnvironment,
    parseArgs,
    resolveExecutable,
    resolveNpmCli,
    resultStatus,
    runCommand,
    snapshotSource,
} from './validate.mjs'

const commit = '1234567890123456789012345678901234567890'
const config = loadConfig()
const root = fileURLToPath(new URL('../../', import.meta.url))
const fixture = (t) => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'validation-contract-'))
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }))
    return directory
}
const options = (directory, extra = {}) => ({
    profile: 'linux-current',
    phase: 'all',
    expectedCommit: commit,
    output: path.join(directory, 'result.json'),
    allowDirty: false,
    ...extra,
})
function plan(directory, extra = {}) {
    return makeSteps({
        root: directory,
        options: options(directory, extra.options),
        profile: config.profiles.find((entry) => entry.id === 'linux-current'),
        config,
        tools: {
            node: process.execPath,
            npm: '/tools/npm-cli.js',
            git: 'git',
            rustc: 'rustc',
            cargo: 'cargo',
            python: 'python',
            bash: 'bash',
            pwsh: 'pwsh',
        },
        source: { files: [], buildEnv: {} },
        actualVersions: {},
        ...extra,
    })
}

test('shared matrices retain four profiles, exact tools and native target aliases', () => {
    assert.equal(matrixFor(config, 'tests').include.length, 4)
    assert.equal(matrixFor(config, 'history').include.length, 4)
    assert.equal(config.profiles.find((entry) => entry.id === 'linux-minimum').python, '3.8.18')
    assert.equal(config.historyTargets.find((entry) => entry.target === 'x86_64-apple-darwin').os, 'macos-15-intel')
    assert.throws(() => matrixFor(config, 'other'))
})

test('npm workflow reads both fixed tools from the shared build configuration', () => {
    const workflow = fs.readFileSync(path.join(root, '.github/workflows/npm-publish.yml'), 'utf8')
    const readers = [...workflow.matchAll(/^\s+run: node -p "(.+)" >> "\$GITHUB_OUTPUT"$/gm)]
    assert.equal(readers.length, 2)
    for (const [, expression] of readers) {
        const result = spawnSync(process.execPath, ['-p', expression], { cwd: root, encoding: 'utf8' })
        assert.equal(result.status, 0, result.stderr)
        const values = Object.fromEntries(
            result.stdout
                .trim()
                .split('\n')
                .map((line) => line.split('='))
        )
        assert.deepEqual(values, config.npmBuild)
    }
    assert.equal(workflow.match(/NPM_VERSION: \$\{\{ steps\.toolchain\.outputs\.minimumNpm \}\}/g)?.length, 2)
    assert.equal(workflow.match(/npm install --global "npm@\$NPM_VERSION"/g)?.length, 2)
    const check = workflow.match(
        /const version = execFileSync\('npm',[\s\S]+?(?=\s+for \(const key of \['NPM_TOKEN')/
    )?.[0]
    assert.ok(check)
    for (const version of [config.npmBuild.minimumNpm, '11.5.1', '0.0.0', '999.0.0']) {
        const script = `import fs from 'node:fs'; import assert from 'node:assert/strict';
const execFileSync = () => ${JSON.stringify(version)};
${check}`
        const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
            cwd: root,
            encoding: 'utf8',
        })
        assert.equal(result.status, version === config.npmBuild.minimumNpm ? 0 : 1, result.stderr)
    }
})

test('native workflows and Linux images install the configured npm independently of bundled npm', () => {
    const workflow = fs.readFileSync(path.join(root, '.github/workflows/windows-tests.yml'), 'utf8')
    assert.match(workflow, /NPM_VERSION: \$\{\{ matrix\.npm \}\}/)
    assert.match(workflow, /npm install --global "npm@\$NPM_VERSION"/)
    const dockerfile = fs.readFileSync(path.join(root, '.github/scripts/Dockerfile.validation'), 'utf8')
    assert.match(dockerfile, /npm install --global "npm@\$\{NPM_VERSION\}"/)
    assert.match(dockerfile, /test "\$\(npm --version\)" = "\$\{NPM_VERSION\}"/)
    const minimum = config.profiles.find((profile) => profile.id === 'linux-minimum')
    assert.equal(minimum.node, '22.22.2')
    assert.equal(minimum.npm, '10.9.7')
})

test('config rejects duplicates, incomplete targets and nonexact tool versions', (t) => {
    const directory = fixture(t)
    const filename = path.join(directory, 'validation.json')
    for (const mutate of [
        (value) => value.profiles.push(value.profiles[0]),
        (value) => value.historyTargets.pop(),
        (value) => {
            value.profiles[0].rust = 'stable'
        },
        (value) => {
            value.npmBuild.minimumNpm = 'latest'
        },
    ]) {
        const value = JSON.parse(JSON.stringify(config))
        mutate(value)
        fs.writeFileSync(filename, JSON.stringify(value))
        assert.throws(() => loadConfig(filename))
    }
})

test('CLI accepts local phases and module mode without a profile', (t) => {
    const directory = fixture(t)
    const full = parseArgs([
        '--profile',
        'linux-current',
        '--expected-commit',
        commit,
        '--output',
        path.join(directory, 'result.json'),
        '--phase',
        'verify',
        '--allow-dirty',
    ])
    assert.equal(full.phase, 'verify')
    assert.equal(full.allowDirty, true)
    const module = parseArgs([
        '--module',
        'mcp-ssh',
        '--expected-commit',
        commit,
        '--output',
        path.join(directory, 'module.json'),
    ])
    assert.equal(module.profile, undefined)
    assert.equal(module.phase, 'all')
    assert.equal(parseArgs(['--matrix', 'history']).matrix, 'history')
})

test('CLI rejects incomplete SHA, relative output, repeated or unknown arguments', (t) => {
    const directory = fixture(t)
    const valid = [
        '--profile',
        'linux-current',
        '--expected-commit',
        commit,
        '--output',
        path.join(directory, 'result.json'),
    ]
    for (const args of [
        ['--matrix', 'tests', '--allow-dirty'],
        ['--matrix', 'invalid'],
        ['--profile'],
        [...valid, '--profile', 'linux-minimum'],
        [...valid, '--unknown', 'value'],
        [...valid, '--phase', 'invalid'],
        ['--profile', 'linux-current', '--expected-commit', '1234', '--output', '/tmp/result.json'],
        ['--profile', 'linux-current', '--expected-commit', commit, '--output', 'result.json'],
    ]) {
        assert.throws(() => parseArgs(args))
    }
})

test('CI identity is clean and exact; local CI flags retain explicit dirty permission', () => {
    const source = { baseCommit: commit, dirty: true }
    const args = { expectedCommit: commit, allowDirty: true }
    assert.doesNotThrow(() => assertIdentity(source, args, { CI: 'true' }))
    assert.throws(() => assertIdentity(source, args, { GITHUB_ACTIONS: 'true', GITHUB_SHA: commit }))
    assert.throws(() => assertIdentity(source, { ...args, allowDirty: false }, {}))
    assert.throws(() =>
        assertIdentity({ ...source, dirty: false }, args, { GITHUB_ACTIONS: 'true', GITHUB_SHA: '0'.repeat(40) })
    )
    assert.doesNotThrow(() =>
        assertIdentity(
            { ...source, dirty: false },
            { ...args, allowDirty: false },
            { GITHUB_ACTIONS: 'true', GITHUB_SHA: commit }
        )
    )
    assert.throws(() => assertIdentity(source, { ...args, expectedCommit: '0'.repeat(40) }, {}))
})

test('source snapshot includes modified/new/deleted files, modes and local project instructions', (t) => {
    const directory = fixture(t)
    fs.mkdirSync(path.join(directory, '.git'))
    fs.mkdirSync(path.join(directory, '.claude'))
    fs.writeFileSync(path.join(directory, '.claude/CLAUDE.md'), 'project policy\n')
    fs.writeFileSync(path.join(directory, 'source.mjs'), 'export const value = 1\n')
    const git = (args) => {
        if (args[0] === 'rev-parse') {
            return commit + '\n'
        }
        if (args[0] === 'status') {
            return ' M source.mjs\n D deleted.rs\n'
        }
        if (args.includes('--stage')) {
            return `100644 ${commit} 0\tsource.mjs\0`
        }
        return 'source.mjs\0deleted.rs\0'
    }
    const before = snapshotSource(directory, git)
    assert.equal(before.dirty, true)
    assert.equal(before.sourceFileCount, 3)
    assert(before.files.includes('.claude/CLAUDE.md'))
    fs.writeFileSync(path.join(directory, 'source.mjs'), 'export const value = 2\n')
    assert.notEqual(snapshotSource(directory, git).sourceSha256, before.sourceSha256)
    const modified = snapshotSource(directory, git)
    fs.writeFileSync(path.join(directory, '.claude/CLAUDE.md'), 'changed policy\n')
    assert.notEqual(snapshotSource(directory, git).sourceSha256, modified.sourceSha256)
})

test('LF checks allow deleted source and inspect ordinary source without following links', (t) => {
    const directory = fixture(t)
    fs.writeFileSync(path.join(directory, 'source.mjs'), 'export const value = 1\n')
    const source = { files: ['deleted.rs', 'source.mjs'], buildEnv: {} }
    const lf = plan(directory, { source }).steps.find((step) => step.id === 'source-lf')
    assert.doesNotThrow(() => lf.run())
    if (process.platform !== 'win32') {
        fs.symlinkSync('/outside-this-source/absent', path.join(directory, 'linked.mjs'))
        source.files.push('linked.mjs')
        assert.doesNotThrow(() => lf.run())
    }
    fs.writeFileSync(path.join(directory, 'source.mjs'), 'export const value = 1\r\n')
    assert.throws(() => lf.run(), /Non-LF/)
})

test('PATH selection preserves other native environment and canonicalizes duplicate PATH keys', () => {
    const env = { Path: 'original', PATH: 'duplicate', PSModulePath: 'native inherited modules', Other: 'value' }
    const result = nodeEnvironment(env)
    assert.equal(Object.keys(result).filter((key) => key.toLowerCase() === 'path').length, 1)
    assert.equal(result.PSModulePath, env.PSModulePath)
    assert.equal(result.Other, 'value')
    assert.deepEqual(env, {
        Path: 'original',
        PATH: 'duplicate',
        PSModulePath: 'native inherited modules',
        Other: 'value',
    })
})

test('npm resolution selects a CLI JS file rather than executing a cmd shim', (t) => {
    const directory = fixture(t)
    const npm = path.join(directory, 'node_modules/npm/bin/npm-cli.js')
    fs.mkdirSync(path.dirname(npm), { recursive: true })
    fs.writeFileSync(npm, '// synthetic npm CLI\n')
    fs.writeFileSync(path.join(directory, 'npm.cmd'), '@echo off\n')
    assert.equal(
        resolveNpmCli({
            env: {},
            nodePath: path.join(directory, 'node.exe'),
            npmPath: path.join(directory, 'npm.cmd'),
        }),
        fs.realpathSync(npm)
    )
    assert.equal(resolveNpmCli({ env: {}, nodePath: path.join(directory, 'missing/node.exe'), npmPath: null }), null)
    assert.equal(resolveExecutable('git') !== null, true)
})

test('full plan keeps original automated coverage and Windows dual shell History paths', () => {
    const { steps } = plan(root, { platformName: 'win32' })
    const ids = new Set(steps.map((step) => step.id))
    for (const id of [
        'session-repair',
        'elenchus',
        'source-lf',
        'history-fmt',
        'history-test',
        'history-clippy',
        'history-release',
        'history-package-list',
        'history-package',
        'history-pwsh-private',
        'history-pwsh-get',
        'chrome-server-test',
        'chrome-extension-build',
        'chrome-extension-test',
        'chrome-extension-css',
        'chrome-lint',
        'chrome-pack',
        'root-format',
        'root-format-test',
        'validation-test',
        'validation-lint',
        'ssh-test',
        'ssh-lint',
        'ssh-pack',
    ]) {
        assert(ids.has(id), `Missing original check: ${id}`)
    }
    assert.equal(steps.find((step) => step.id === 'history-test').command, 'bash')
    assert.equal(steps.find((step) => step.id === 'history-pwsh-private').command, 'pwsh')
    assert.equal(steps.find((step) => step.id === 'history-pwsh-get').command, 'pwsh')
    assert.equal(steps.find((step) => step.id === 'chrome-server-test').args[0], '/tools/npm-cli.js')
})

test('Chrome Server tests require both module installs while repository formatting stays independent', async () => {
    const steps = plan(root).steps
    const dependents = ['chrome-server-test', 'root-format', 'root-format-test'].map((id) =>
        steps.find((step) => step.id === id)
    )
    const prerequisites = [
        'source-start',
        'profile-platform',
        'tool-node',
        'tool-npm',
        'dependencies-root',
        'dependencies-mcp-chrome',
        'dependencies-mcp-chrome-extension',
        'dependencies-mcp-ssh',
    ]
    for (const failed of ['dependencies-mcp-chrome', 'dependencies-mcp-chrome-extension']) {
        const result = await executeSteps([...prerequisites.map((id) => ({ id, command: id })), ...dependents], {
            commandRunner: async ({ id }) => ({ status: id === failed ? 'failed' : 'passed' }),
        })
        const status = new Map(result.map(({ id, status }) => [id, status]))
        assert.equal(status.get('chrome-server-test'), 'blocked', failed)
        assert.equal(status.get('root-format'), 'passed', failed)
        assert.equal(status.get('root-format-test'), 'blocked', failed)
    }
})

test('setup omits verification; verify reuses installed dependencies and offline Cargo', () => {
    const setup = plan(root, { options: options(root, { phase: 'setup' }) }).steps
    assert(setup.some((step) => step.id === 'dependencies-history'))
    assert(!setup.some((step) => step.id === 'history-test'))
    const verify = plan(root, { options: options(root, { phase: 'verify' }) }).steps
    assert(!verify.some((step) => step.id === 'dependencies-history'))
    assert.equal(verify.find((step) => step.id === 'history-test').env.CARGO_NET_OFFLINE, 'true')
})

test('npm module plan does not acquire Rust, Python or unrelated checks', () => {
    const { steps, expectedVersions } = plan(root, {
        options: options(root, { module: 'mcp-ssh', profile: undefined }),
    })
    assert.deepEqual(expectedVersions, { node: config.npmBuild.node, minimumNpm: config.npmBuild.minimumNpm })
    assert(steps.some((step) => step.id === 'ssh-test'))
    assert(!steps.some((step) => /history|python|chrome|bash|pwsh/.test(step.id)))
})

test('failed prerequisite blocks only dependents and preserves parent environment', async () => {
    const inherited = { PSModulePath: 'native inherited modules' }
    const calls = []
    const saved = []
    const result = await executeSteps(
        [
            { id: 'setup', command: 'setup' },
            { id: 'dependent', command: 'dependent', dependsOn: ['setup'] },
            { id: 'independent', command: 'independent' },
        ],
        {
            env: inherited,
            commandRunner: async (step) => {
                calls.push(step)
                if (step.id === 'independent') {
                    assert.deepEqual(saved, ['setup', 'dependent'])
                }
                return { status: step.id === 'setup' ? 'failed' : 'passed', exitCode: step.id === 'setup' ? 1 : 0 }
            },
            onStep: async (step) => {
                await delay(0)
                saved.push(step.id)
            },
        }
    )
    assert.deepEqual(saved, ['setup', 'dependent', 'independent'])
    assert.deepEqual(
        result.map((step) => step.status),
        ['failed', 'blocked', 'passed']
    )
    assert.deepEqual(
        calls.map((step) => step.id),
        ['setup', 'independent']
    )
    assert.equal(calls[1].env.PSModulePath, inherited.PSModulePath)
})

test('check failures and pre-cancellation remain explicit', async () => {
    const failed = await executeSteps([
        {
            id: 'check',
            run() {
                throw new Error('observable failure')
            },
        },
    ])
    assert.equal(failed[0].status, 'failed')
    assert.equal(failed[0].reason, 'observable failure')
    const controller = new AbortController()
    controller.abort()
    let calls = 0
    const result = await executeSteps([{ id: 'never', command: 'never' }], {
        signal: controller.signal,
        commandRunner: async () => {
            ++calls
        },
    })
    assert.equal(calls, 0)
    assert.equal(result[0].status, 'cancelled')
})

test('real command preserves output, failure and timeout results', async (t) => {
    const directory = fixture(t)
    const logFile = path.join(directory, 'command.log')
    const passed = await runCommand({
        command: process.execPath,
        args: ['-e', 'process.stdout.write("verified output")'],
        cwd: directory,
        logFile,
    })
    assert.equal(passed.status, 'passed')
    assert.equal(fs.readFileSync(logFile, 'utf8'), 'verified output')
    const failed = await runCommand({ command: process.execPath, args: ['-e', 'process.exit(17)'], cwd: directory })
    assert.equal(failed.exitCode, 17)
    assert.equal(failed.status, 'failed')
    const timeout = await runCommand({
        command: process.execPath,
        args: ['-e', 'setInterval(() => {}, 1000)'],
        cwd: directory,
        timeoutMs: 100,
    })
    assert.equal(timeout.status, 'timed_out')
    const missing = await runCommand({ command: path.join(directory, 'absent-executable'), cwd: directory })
    assert.equal(missing.status, 'failed')
})

test('cancellation after child readiness stops the actual child', async (t) => {
    const directory = fixture(t)
    const ready = path.join(directory, 'ready')
    const controller = new AbortController()
    const running = runCommand({
        command: process.execPath,
        args: ['-e', 'require("fs").writeFileSync(process.argv[1], "ready"); setInterval(() => {}, 1000)', ready],
        cwd: directory,
        signal: controller.signal,
        timeoutMs: 10000,
    })
    try {
        const deadline = Date.now() + 8000
        while (!fs.existsSync(ready) && Date.now() < deadline) {
            await delay(10)
        }
        assert(fs.existsSync(ready), 'Child readiness must precede cancellation')
    } finally {
        controller.abort()
    }
    const result = await running
    assert.equal(result.status, 'cancelled')
})

test('package validation retains Chrome and SSH requirements across npm JSON formats', (t) => {
    const directory = fixture(t)
    for (const module of ['mcp-chrome', 'mcp-ssh']) {
        const pkg = { name: `@example/${module}`, version: '1.0.0' }
        fs.mkdirSync(path.join(directory, module))
        fs.writeFileSync(path.join(directory, module, 'package.json'), JSON.stringify(pkg))
        const files = ['dist/index.js']
        if (module === 'mcp-chrome') {
            files.push('extension/dist/manifest.json', 'scripts/start-chrome.ps1')
        }
        const pack = { ...pkg, files: files.map((entry) => ({ path: entry })) }
        for (const wrap of [
            (record) => [record],
            (record) => ({ [record.name]: record }),
            (record) => ({ 'package.tgz': record }),
        ]) {
            const output = { stdout: JSON.stringify(wrap(pack)) }
            assert.equal(checkPackage(directory, module, output).requiredFiles.length, files.length)
            for (const file of files) {
                output.stdout = JSON.stringify(
                    wrap({ ...pack, files: pack.files.filter((entry) => entry.path !== file) })
                )
                assert.throws(() => checkPackage(directory, module, output), /missing/)
            }
            for (const field of ['name', 'version']) {
                output.stdout = JSON.stringify(wrap({ ...pack, [field]: 'mismatch' }))
                assert.throws(() => checkPackage(directory, module, output), /differs from source/)
            }
        }
        for (const records of [[], {}, [pack, pack], { first: pack, second: pack }]) {
            assert.throws(
                () => checkPackage(directory, module, { stdout: JSON.stringify(records) }),
                /Expected one npm package/
            )
        }
    }
})

test('npm workflow parses the final pack record after lifecycle output', () => {
    const workflow = fs.readFileSync(path.join(root, '.github/workflows/npm-publish.yml'), 'utf8')
    const parser = workflow.match(
        /const log = fs\.readFileSync\(process\.env\.PACK_LOG, 'utf8'\);[\s\S]*?const \[pack\] = records;/
    )?.[0]
    assert.ok(parser, 'The test must execute the actual workflow pack parser')
    const script = `
        import assert from 'node:assert/strict';
        const fs = { readFileSync: () => process.env.PACK_LOG_CONTENT };
        ${parser}
        process.stdout.write(JSON.stringify(pack));
    `
    const pack = {
        name: '@example/chrome',
        version: '1.0.0',
        filename: 'package.tgz',
        files: [{ path: 'dist/index.js' }],
    }
    for (const records of [[pack], { [pack.name]: pack }, { [pack.filename]: pack }]) {
        for (const prefix of ['', '{\n  "added": 0\n}\n> synthetic prepack\n> synthetic build\n']) {
            const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
                encoding: 'utf8',
                env: { ...process.env, PACK_LOG_CONTENT: prefix + JSON.stringify(records, null, 2) + '\n' },
            })
            assert.equal(result.status, 0, result.stderr)
            assert.deepEqual(JSON.parse(result.stdout), pack)
        }
    }
    for (const records of [[], {}, [pack, pack], { first: pack, second: pack }]) {
        const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
            encoding: 'utf8',
            env: { ...process.env, PACK_LOG_CONTENT: JSON.stringify(records) },
        })
        assert.notEqual(result.status, 0, 'The workflow must reject empty and multiple packages')
    }
})

test('final status distinguishes incomplete setup, failures and cancellations', () => {
    assert.equal(resultStatus([{ status: 'passed' }], 'setup'), 'setup_complete')
    assert.equal(resultStatus([{ status: 'passed' }], 'verify'), 'passed')
    for (const status of ['failed', 'blocked', 'timed_out', 'cancelled']) {
        assert.equal(resultStatus([{ status: 'passed' }, { status }], 'all'), status)
    }
})

test('actual matrix CLI returns the shared config', () => {
    const command = spawnSync(
        process.execPath,
        [path.join(root, '.github/scripts/validate.mjs'), '--matrix', 'tests'],
        { encoding: 'utf8' }
    )
    assert.equal(command.status, 0, command.stderr)
    assert.deepEqual(JSON.parse(command.stdout), matrixFor(config, 'tests'))
})
