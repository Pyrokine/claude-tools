import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
    accessSync,
    closeSync,
    constants,
    existsSync,
    lstatSync,
    mkdirSync,
    mkdtempSync,
    openSync,
    readFileSync,
    readlinkSync,
    realpathSync,
    rmSync,
    statSync,
    writeFileSync,
    writeSync,
} from 'node:fs'
import { rename } from 'node:fs/promises'
import { arch, platform, release, tmpdir } from 'node:os'
import path from 'node:path'
import process from 'node:process'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = fileURLToPath(new URL('../..', import.meta.url))
const CONFIG = path.join(ROOT, '.github/validation.json')
const SEMVER = /^\d+\.\d+\.\d+$/
const FULL_SHA = /^[0-9a-f]{40}$/
const PROFILE_IDS = ['linux-current', 'linux-minimum', 'windows-native', 'macos-native']
const TARGETS = ['x86_64-unknown-linux-musl', 'x86_64-apple-darwin', 'aarch64-apple-darwin', 'x86_64-pc-windows-msvc']
const SOURCE_EXTENSIONS = /\.(?:sh|bash|ps1|psm1|rs|ts|tsx|js|mjs|cjs|yml|yaml)$/
const STEP_TIMEOUT_MS = 30 * 60 * 1000

export function loadConfig(filename = CONFIG) {
    const config = JSON.parse(readFileSync(filename, 'utf8'))
    assert.equal(config.schemaVersion, 1, 'Unsupported validation schema')
    assert.deepEqual(config.profiles.map((entry) => entry.id).sort(), [...PROFILE_IDS].sort())
    for (const profile of config.profiles) {
        assert.ok(['linux', 'win32', 'darwin'].includes(profile.platform), `Invalid platform: ${profile.id}`)
        assert.ok(profile.os && typeof profile.os === 'string', `Missing runner: ${profile.id}`)
        for (const name of ['node', 'npm', 'rust', 'python']) {
            assert.match(profile[name], SEMVER, `Invalid ${name} version: ${profile.id}`)
        }
    }
    assert.deepEqual(config.historyTargets.map((entry) => entry.target).sort(), [...TARGETS].sort())
    assert.equal(new Set(config.historyTargets.map((entry) => entry.platform)).size, TARGETS.length)
    for (const target of config.historyTargets) {
        assert.ok(target.os && target.platform, `Missing target runner or alias: ${target.target}`)
        assert.equal(target.artifact, `mcp-claude-history${target.target.includes('windows') ? '.exe' : ''}`)
        assert.match(target.rust, SEMVER)
    }
    assert.match(config.npmBuild.node, SEMVER)
    assert.match(config.npmBuild.minimumNpm, SEMVER)
    return config
}

export function parseArgs(args) {
    const options = { phase: 'all', allowDirty: false }
    const flags = new Map([
        ['--matrix', 'matrix'],
        ['--profile', 'profile'],
        ['--module', 'module'],
        ['--expected-commit', 'expectedCommit'],
        ['--output', 'output'],
        ['--phase', 'phase'],
    ])
    const seen = new Set()
    for (let index = 0; index < args.length; ++index) {
        const flag = args[index]
        assert.ok(!seen.has(flag), `Repeated argument: ${flag}`)
        seen.add(flag)
        if (flag === '--allow-dirty') {
            options.allowDirty = true
            continue
        }
        assert.ok(flags.has(flag), `Unknown argument: ${flag}`)
        const value = args[++index]
        assert.ok(value && !value.startsWith('--'), `Missing value: ${flag}`)
        options[flags.get(flag)] = value
    }
    if (options.matrix) {
        assert.ok(['tests', 'history'].includes(options.matrix), 'Matrix must be tests or history')
        assert.equal(seen.size, 1, '--matrix cannot be combined with validation arguments')
        return options
    }
    assert.ok(['setup', 'verify', 'all'].includes(options.phase), 'Phase must be setup, verify or all')
    assert.ok(!options.module || ['mcp-chrome', 'mcp-ssh'].includes(options.module), 'Unsupported npm module')
    assert.ok(options.profile || options.module, 'A full validation requires --profile')
    assert.match(options.expectedCommit ?? '', FULL_SHA, '--expected-commit requires a full lowercase SHA')
    assert.ok(options.output && path.isAbsolute(options.output), '--output requires an absolute JSON path')
    return options
}

export function matrixFor(config, kind) {
    assert.ok(['tests', 'history'].includes(kind), 'Matrix must be tests or history')
    return { include: kind === 'tests' ? config.profiles : config.historyTargets }
}

function environmentValue(env, name) {
    return env[Object.keys(env).find((key) => key.toLowerCase() === name.toLowerCase())]
}

export function nodeEnvironment(env, nodePath = process.execPath, npmDirectory) {
    const result = { ...env }
    const keys = Object.keys(result).filter((key) => key.toLowerCase() === 'path')
    const key = keys[0] ?? 'PATH'
    const value = result[key] ?? ''
    for (const duplicate of keys.slice(1)) {
        delete result[duplicate]
    }
    result[key] = [npmDirectory, path.dirname(nodePath), value]
        .filter((entry) => entry !== undefined)
        .join(path.delimiter)
    return result
}

export function resolveExecutable(name, env = process.env) {
    const extensions =
        process.platform === 'win32' ? (environmentValue(env, 'PATHEXT') ?? '.EXE;.CMD;.BAT').split(';') : ['']
    for (const directory of (environmentValue(env, 'PATH') ?? '').split(path.delimiter).filter(Boolean)) {
        for (const extension of extensions) {
            const candidate = path.join(directory.replace(/^"|"$/g, ''), `${name}${extension}`)
            try {
                accessSync(candidate, process.platform === 'win32' ? constants.F_OK : constants.X_OK)
                if (statSync(candidate).isFile()) {
                    return path.resolve(candidate)
                }
            } catch (error) {
                if (!['ENOENT', 'EACCES', 'ENOTDIR'].includes(error.code)) {
                    throw error
                }
            }
        }
    }
    return null
}

export function resolveNpmCli({
    env = process.env,
    nodePath = process.execPath,
    npmPath = resolveExecutable('npm', env),
} = {}) {
    const candidates = [env.npm_execpath]
    if (npmPath) {
        candidates.push(
            npmPath,
            path.join(path.dirname(npmPath), 'node_modules/npm/bin/npm-cli.js'),
            path.join(path.dirname(npmPath), '../npm/bin/npm-cli.js')
        )
    }
    candidates.push(path.join(path.dirname(nodePath), 'node_modules/npm/bin/npm-cli.js'))
    for (const candidate of candidates.filter(Boolean)) {
        if (existsSync(candidate)) {
            const resolved = realpathSync(candidate)
            if (path.basename(resolved) === 'npm-cli.js' && statSync(resolved).isFile()) {
                const prefixScript = path.join(path.dirname(resolved), 'npm-prefix.js')
                if (
                    candidate !== env.npm_execpath &&
                    candidate !== npmPath &&
                    npmPath &&
                    existsSync(npmPath) &&
                    existsSync(prefixScript) &&
                    /\bNPM_PREFIX_JS\s*=/i.test(readFileSync(npmPath, 'utf8'))
                ) {
                    const prefix = execFileSync(nodePath, [prefixScript], {
                        env,
                        encoding: 'utf8',
                        timeout: 10000,
                        windowsHide: true,
                    }).trim()
                    assert.ok(
                        path.isAbsolute(prefix) && !/[\r\n]/.test(prefix),
                        'npm prefix helper must return one absolute path'
                    )
                    const globalCli = path.join(prefix, 'node_modules/npm/bin/npm-cli.js')
                    if (existsSync(globalCli)) {
                        const globalResolved = realpathSync(globalCli)
                        assert.ok(
                            path.basename(globalResolved) === 'npm-cli.js' && statSync(globalResolved).isFile(),
                            'Global npm CLI must be an npm-cli.js file'
                        )
                        return globalResolved
                    }
                }
                return resolved
            }
        }
    }
    return null
}

export function snapshotSource(root, git) {
    assert.ok(statSync(path.join(root, '.git')).isDirectory(), 'Validation requires a real .git directory')
    const baseCommit = git(['rev-parse', 'HEAD']).trim()
    assert.match(baseCommit, FULL_SHA, 'Invalid checkout commit')
    const dirty = git(['status', '--porcelain=v1', '--untracked-files=all']).length > 0
    const staged = new Map(
        git(['ls-files', '--stage', '-z'])
            .split('\0')
            .filter(Boolean)
            .map((entry) => {
                const tab = entry.indexOf('\t')
                return [entry.slice(tab + 1), entry.slice(0, 6)]
            })
    )
    const files = new Set(
        git(['ls-files', '--cached', '--others', '--exclude-standard', '-z']).split('\0').filter(Boolean)
    )
    // 本地项目规范作为明确的候选输入参与同步完整性检查
    if (existsSync(path.join(root, '.claude/CLAUDE.md'))) {
        files.add('.claude/CLAUDE.md')
    }
    const hash = createHash('sha256')
    for (const filename of [...files].sort()) {
        const absolute = path.join(root, filename)
        let metadata
        let bytes
        try {
            const stat = lstatSync(absolute)
            assert.ok(stat.isFile() || stat.isSymbolicLink(), `Unsupported source entry: ${filename}`)
            const mode = stat.isSymbolicLink()
                ? '120000'
                : process.platform === 'win32'
                  ? (staged.get(filename) ?? '100644')
                  : stat.mode & 0o111
                    ? '100755'
                    : '100644'
            bytes = stat.isSymbolicLink() ? Buffer.from(readlinkSync(absolute)) : readFileSync(absolute)
            metadata = [filename, mode, bytes.length]
        } catch (error) {
            if (error.code !== 'ENOENT') {
                throw error
            }
            metadata = [filename, 'missing', 0]
            bytes = Buffer.alloc(0)
        }
        hash.update(`${JSON.stringify(metadata)}\n`)
            .update(bytes)
            .update('\0')
    }
    return {
        baseCommit,
        dirty,
        sourceSha256: hash.digest('hex'),
        sourceFileCount: files.size,
        files: [...files].sort(),
    }
}

export function assertIdentity(source, options, env = process.env) {
    const ci = env.GITHUB_ACTIONS === 'true'
    assert.ok(!(ci && options.allowDirty), '--allow-dirty is local-only')
    assert.equal(source.baseCommit, options.expectedCommit, 'Checkout differs from --expected-commit')
    if (env.GITHUB_ACTIONS === 'true') {
        assert.match(env.GITHUB_SHA ?? '', FULL_SHA, 'Missing full GitHub event SHA')
        assert.equal(options.expectedCommit, env.GITHUB_SHA, 'Expected commit differs from GitHub event SHA')
    }
    assert.ok(options.allowDirty || !source.dirty, 'Source is dirty; local snapshots require --allow-dirty')
}

export function runCommand({
    command,
    args = [],
    cwd,
    env = process.env,
    signal,
    timeoutMs = STEP_TIMEOUT_MS,
    logFile,
    stream = false,
}) {
    return new Promise((resolve) => {
        if (signal?.aborted) {
            resolve({ status: 'cancelled', reason: 'Validation cancelled before launch' })
            return
        }
        const fd = logFile ? openSync(logFile, 'w', 0o600) : null
        let child
        let timer
        let status
        let reason
        let stdout = ''
        let stderr = ''
        const finish = (code, childSignal) => {
            clearTimeout(timer)
            signal?.removeEventListener('abort', cancel)
            if (fd !== null) {
                closeSync(fd)
            }
            resolve({
                status: status ?? (code === 0 ? 'passed' : 'failed'),
                exitCode: code,
                signal: childSignal,
                reason,
                stdout,
                stderr,
            })
        }
        const terminate = (nextStatus, message) => {
            if (status) {
                return
            }
            status = nextStatus
            reason = message
            if (process.platform === 'win32') {
                const taskkill = path.join(
                    environmentValue(env, 'SystemRoot') ?? 'C:\\Windows',
                    'System32/taskkill.exe'
                )
                const killed = spawnSync(taskkill, ['/PID', String(child.pid), '/T', '/F'], {
                    windowsHide: true,
                    timeout: 10000,
                })
                if (killed.error || killed.status !== 0) {
                    reason += `; taskkill failed: ${killed.error?.message ?? killed.stderr?.toString().trim()}`
                    child.kill('SIGKILL')
                }
            } else {
                try {
                    process.kill(-child.pid, 'SIGKILL')
                } catch (error) {
                    if (error.code !== 'ESRCH') {
                        reason += `; process-group cleanup failed: ${error.message}`
                        child.kill('SIGKILL')
                    }
                }
            }
        }
        const cancel = () => terminate('cancelled', 'Validation cancelled')
        try {
            child = spawn(command, args, {
                cwd,
                env,
                shell: false,
                windowsHide: true,
                detached: process.platform !== 'win32',
                stdio: ['ignore', 'pipe', 'pipe'],
            })
        } catch (error) {
            reason = error.message
            finish(null, null)
            return
        }
        for (const [name, output] of [
            ['stdout', child.stdout],
            ['stderr', child.stderr],
        ]) {
            output.on('data', (chunk) => {
                if (fd !== null) {
                    writeSync(fd, chunk)
                }
                if (stream) {
                    process[name].write(chunk)
                }
                if (name === 'stdout') {
                    stdout = (stdout + chunk).slice(-1024 * 1024)
                } else {
                    stderr = (stderr + chunk).slice(-1024 * 1024)
                }
            })
        }
        child.once('error', (error) => {
            status ??= 'failed'
            reason ??= error.message
        })
        child.once('close', finish)
        signal?.addEventListener('abort', cancel, { once: true })
        timer = setTimeout(() => terminate('timed_out', `Step exceeded ${timeoutMs} ms`), timeoutMs)
        if (signal?.aborted) {
            cancel()
        }
    })
}

export async function executeSteps(
    steps,
    { signal, commandRunner = runCommand, env = process.env, logDirectory, onStep = () => {} } = {}
) {
    const results = []
    const completed = new Map()
    for (const step of steps) {
        const startedAt = new Date().toISOString()
        const blocked = (step.dependsOn ?? []).filter((id) => completed.get(id)?.status !== 'passed')
        let outcome
        const logFile = step.command && logDirectory ? path.join(logDirectory, `${step.id}.log`) : undefined
        if (signal?.aborted) {
            outcome = { status: 'cancelled', reason: 'Validation cancelled' }
        } else if (blocked.length) {
            outcome = { status: 'blocked', reason: `Dependencies did not pass: ${blocked.join(', ')}` }
        } else {
            try {
                if (step.unavailable) {
                    throw new Error(step.unavailable)
                }
                outcome = step.run
                    ? { status: 'passed', details: await step.run() }
                    : await commandRunner({ ...step, env: { ...env, ...step.env }, signal, logFile })
                if (outcome.status === 'passed' && step.check) {
                    outcome.details = await step.check(outcome)
                }
            } catch (error) {
                outcome = { ...outcome, status: 'failed', reason: error.message }
            }
        }
        const summary = { ...outcome }
        delete summary.stdout
        delete summary.stderr
        if (summary.status === 'failed' && !summary.reason && outcome.stderr) {
            summary.reason = outcome.stderr.trim().slice(-4000)
        }
        const result = {
            id: step.id,
            command: step.command,
            args: step.args,
            cwd: step.cwd,
            logFile,
            startedAt,
            completedAt: new Date().toISOString(),
            ...summary,
        }
        completed.set(step.id, result)
        results.push(result)
        await onStep(result, results)
    }
    return results
}

function parsedVersion(output, name) {
    const value = `${output.stdout ?? ''}\n${output.stderr ?? ''}`.trim()
    const pattern =
        name === 'node'
            ? /^v(?<version>\d+\.\d+\.\d+)$/
            : name === 'npm'
              ? /^(?<version>\d+\.\d+\.\d+)$/
              : /^(?:rustc|cargo|Python) (?<version>\d+\.\d+\.\d+)(?:\s|$)/
    const version = value.match(pattern)?.groups?.version
    assert.ok(version, `Unrecognized ${name} version: ${value}`)
    return version
}

function atLeast(version, minimum) {
    const actual = version.split('.').map(Number)
    const expected = minimum.split('.').map(Number)
    for (let index = 0; index < 3; ++index) {
        if (actual[index] !== expected[index]) {
            return actual[index] > expected[index]
        }
    }
    return true
}

export function checkPackage(root, module, output) {
    const pkg = JSON.parse(readFileSync(path.join(root, module, 'package.json'), 'utf8'))
    const records = Object.values(JSON.parse(output.stdout))
    assert.equal(records.length, 1, 'Expected one npm package')
    const [pack] = records
    assert.equal(pack.name, pkg.name, 'Package name differs from source')
    assert.equal(pack.version, pkg.version, 'Package version differs from source')
    const files = new Set(pack.files.map((file) => file.path))
    const required = ['dist/index.js']
    if (module === 'mcp-chrome') {
        required.push('extension/dist/manifest.json', 'scripts/start-chrome.ps1')
    }
    for (const filename of required) {
        assert.ok(files.has(filename), `Package is missing ${filename}`)
    }
    return { name: pack.name, version: pack.version, requiredFiles: required }
}

export function makeSteps({
    root,
    options,
    profile,
    config,
    tools,
    source,
    actualVersions,
    platformName = process.platform,
}) {
    const steps = []
    const full = !options.module
    const expectedVersions = full
        ? { node: profile.node, npm: profile.npm, rustc: profile.rust, cargo: profile.rust, python: profile.python }
        : { node: config.npmBuild.node, minimumNpm: config.npmBuild.minimumNpm }
    const probe = (name, command, args, expected = undefined, minimum = false) => {
        steps.push({
            id: `tool-${name}`,
            command,
            args,
            cwd: root,
            unavailable: command && !args.includes(null) ? undefined : `${name} executable or CLI was not found`,
            check(output) {
                const version = ['git', 'bash', 'pwsh'].includes(name)
                    ? output.stdout.trim().split(/\r?\n/)[0]
                    : parsedVersion(output, name)
                actualVersions[name] = version
                if (expected) {
                    assert.ok(
                        minimum ? atLeast(version, expected) : version === expected,
                        `Expected ${name} ${minimum ? '>=' : ''}${expected}; found ${version}`
                    )
                }
                return { version }
            },
        })
    }
    probe('node', tools.node, ['--version'], expectedVersions.node)
    probe('npm', tools.node, [tools.npm, '--version'], full ? profile.npm : config.npmBuild.minimumNpm, !full)
    probe('git', tools.git, ['--version'])
    if (full) {
        probe('rustc', tools.rustc, ['--version'], profile.rust)
        probe('cargo', tools.cargo, ['--version'], profile.rust)
        probe('python', tools.python, ['--version'], profile.python)
        probe('bash', tools.bash, ['--version'])
        if (platformName === 'win32') {
            probe('pwsh', tools.pwsh, ['--version'])
        }
    }
    const ready = ['source-start', 'profile-platform']
    const npm = (id, directory, args, dependsOn, check) => {
        steps.push({
            id,
            command: tools.node,
            args: [tools.npm, ...args],
            cwd: path.join(root, directory),
            dependsOn: [...ready, 'tool-node', 'tool-npm', ...dependsOn],
            check,
        })
    }
    const modules = full
        ? ['mcp-chrome', 'mcp-chrome/extension', 'mcp-ssh', '']
        : options.module === 'mcp-chrome'
          ? ['mcp-chrome', 'mcp-chrome/extension']
          : ['mcp-ssh']
    const dependencyId = (directory) => `dependencies-${directory.replaceAll('/', '-') || 'root'}`
    for (const directory of modules) {
        const id = dependencyId(directory)
        if (options.phase === 'verify') {
            steps.push({
                id,
                dependsOn: ready,
                run() {
                    assert.ok(
                        statSync(path.join(root, directory, 'node_modules')).isDirectory(),
                        `Install ${directory || 'root'} dependencies with --phase setup first`
                    )
                },
            })
        } else {
            npm(id, directory, ['ci', '--include=optional'], [])
        }
    }
    const cargo = (id, args, dependsOn = [], native = false) => {
        steps.push({
            id,
            command: native ? tools.pwsh : tools.bash,
            args: native
                ? [
                      '-NoLogo',
                      '-NoProfile',
                      '-NonInteractive',
                      '-Command',
                      `& $env:VALIDATION_CARGO ${args.join(' ')}; exit $LASTEXITCODE`,
                  ]
                : [
                      '--noprofile',
                      '--norc',
                      '-c',
                      'exec "$@"',
                      'validation-history',
                      tools.cargo?.replaceAll('\\', '/') ?? '',
                      ...args,
                  ],
            cwd: path.join(root, 'mcp-claude-history'),
            dependsOn: [...ready, 'tool-cargo', 'tool-rustc', native ? 'tool-pwsh' : 'tool-bash', ...dependsOn],
            get env() {
                return {
                    ...source.buildEnv,
                    VALIDATION_CARGO: tools.cargo,
                    ...(id === 'dependencies-history' ? {} : { CARGO_NET_OFFLINE: 'true' }),
                }
            },
        })
    }
    if (full && options.phase !== 'verify') {
        cargo('dependencies-history', ['fetch', '--locked'])
    }
    if (options.phase === 'setup') {
        return { steps, expectedVersions }
    }
    if (full) {
        steps.push({
            id: 'session-repair',
            command: tools.python,
            args: ['skill-cc-session-fix/scripts/test_session_fix.py'],
            cwd: root,
            dependsOn: [...ready, 'tool-python'],
        })
        steps.push({
            id: 'elenchus',
            command: tools.node,
            args: ['--test', 'skill-elenchus/examples/contract.test.mjs'],
            cwd: root,
            dependsOn: [...ready, 'tool-node'],
        })
        steps.push({
            id: 'source-lf',
            dependsOn: ready,
            run() {
                const bad = source.files.filter((filename) => {
                    if (!SOURCE_EXTENSIONS.test(filename)) {
                        return false
                    }
                    const absolute = path.join(root, filename)
                    try {
                        return lstatSync(absolute).isFile() && readFileSync(absolute).includes(13)
                    } catch (error) {
                        if (error.code === 'ENOENT') {
                            return false
                        }
                        throw error
                    }
                })
                assert.equal(bad.length, 0, `Non-LF source files:\n${bad.join('\n')}`)
            },
        })
        const fetched = options.phase === 'all' ? ['dependencies-history'] : []
        cargo('history-fmt', ['fmt', '--check'])
        cargo('history-test', ['test', '--locked'], fetched)
        cargo('history-clippy', ['clippy', '--locked', '--', '-W', 'clippy::all'], fetched)
        cargo('history-release', ['build', '--release', '--locked'], fetched)
        cargo('history-package-list', ['package', '--locked', '--allow-dirty', '--list'], fetched)
        cargo('history-package', ['package', '--locked', '--allow-dirty', '--no-verify'], fetched)
        if (platformName === 'win32') {
            cargo(
                'history-pwsh-private',
                ['test', '--locked', 'utils::tests::windows_private', '--', '--nocapture'],
                fetched,
                true
            )
            cargo('history-pwsh-get', ['test', '--locked', 'get::tests::'], fetched, true)
        }
    }
    if (full || options.module === 'mcp-chrome') {
        const chromeDependencies = [dependencyId('mcp-chrome'), dependencyId('mcp-chrome/extension')]
        npm('chrome-server-test', 'mcp-chrome', ['test'], chromeDependencies)
        npm('chrome-extension-build', 'mcp-chrome/extension', ['run', 'build'], [dependencyId('mcp-chrome/extension')])
        npm('chrome-extension-test', 'mcp-chrome/extension', ['test'], [dependencyId('mcp-chrome/extension')])
        npm('chrome-extension-css', 'mcp-chrome/extension', ['run', 'lint:css'], [dependencyId('mcp-chrome/extension')])
        npm('chrome-lint', 'mcp-chrome', ['run', 'lint'], chromeDependencies)
        npm(
            'chrome-pack',
            'mcp-chrome',
            ['pack', '--json', '--dry-run', '--ignore-scripts'],
            ['chrome-server-test', 'chrome-extension-build'],
            (output) => checkPackage(root, 'mcp-chrome', output)
        )
    }
    if (full) {
        const installed = modules.map(dependencyId)
        npm('root-format', '', ['run', 'format:check'], [dependencyId('')])
        npm('root-format-test', '', ['run', 'test:format'], installed)
        npm('validation-test', '', ['run', 'test:validation'], [dependencyId('')])
        steps.push({
            id: 'validation-lint',
            command: tools.node,
            args: [
                path.join(root, 'mcp-chrome/node_modules/eslint/bin/eslint.js'),
                '--config',
                path.join(root, 'mcp-chrome/eslint.config.js'),
                '.github/scripts/**/*.mjs',
            ],
            cwd: root,
            dependsOn: [...ready, 'tool-node', dependencyId('mcp-chrome')],
        })
    }
    if (full || options.module === 'mcp-ssh') {
        npm('ssh-test', 'mcp-ssh', ['test'], [dependencyId('mcp-ssh')])
        npm('ssh-lint', 'mcp-ssh', ['run', 'lint'], [dependencyId('mcp-ssh')])
        npm('ssh-pack', 'mcp-ssh', ['pack', '--json', '--dry-run', '--ignore-scripts'], ['ssh-test'], (output) =>
            checkPackage(root, 'mcp-ssh', output)
        )
    }
    return { steps, expectedVersions }
}

export function resultStatus(steps, phase) {
    for (const status of ['cancelled', 'timed_out', 'failed', 'blocked']) {
        if (steps.some((step) => step.status === status)) {
            return status
        }
    }
    return phase === 'setup' ? 'setup_complete' : 'passed'
}

async function saveResult(filename, result) {
    mkdirSync(path.dirname(filename), { recursive: true, mode: 0o700 })
    const temporary = `${filename}.${process.pid}.tmp`
    writeFileSync(temporary, `${JSON.stringify(result, null, 2)}\n`, { mode: 0o600 })
    for (let attempt = 0; ; ++attempt) {
        try {
            await rename(temporary, filename)
            return
        } catch (error) {
            // Windows 上仍打开的报告读取句柄会暂时阻止原子替换
            if (process.platform !== 'win32' || error.code !== 'EPERM' || attempt === 5) {
                throw error
            }
            await delay(50 * (attempt + 1))
        }
    }
}

export async function validate(options, { root = ROOT, config = loadConfig(), env = process.env, signal } = {}) {
    const profile = config.profiles.find((entry) => entry.id === options.profile)
    assert.ok(!options.profile || profile, `Unknown profile: ${options.profile}`)
    const childEnv = nodeEnvironment(env)
    const tools = {
        node: process.execPath,
        npm: resolveNpmCli({ env }),
        git: resolveExecutable('git', childEnv),
    }
    if (!options.module) {
        Object.assign(tools, {
            rustc: resolveExecutable('rustc', childEnv),
            cargo: resolveExecutable('cargo', childEnv),
            python: resolveExecutable('python', childEnv) ?? resolveExecutable('python3', childEnv),
            bash: resolveExecutable('bash', childEnv),
        })
        if (process.platform === 'win32') {
            tools.pwsh = resolveExecutable('pwsh', childEnv)
        }
    }
    const git = (args) => {
        assert.ok(tools.git, 'git executable was not found')
        return execFileSync(tools.git, args, {
            cwd: root,
            env: childEnv,
            encoding: 'utf8',
            maxBuffer: 32 * 1024 * 1024,
        })
    }
    const relativeOutput = path.relative(root, options.output)
    if (!relativeOutput.startsWith(`..${path.sep}`) && !path.isAbsolute(relativeOutput)) {
        const ignored = spawnSync(tools.git ?? 'git', ['check-ignore', '--quiet', '--', relativeOutput], {
            cwd: root,
            env: childEnv,
        })
        assert.equal(ignored.status, 0, 'Place --output outside source or in a git-ignored output directory')
        assert.notEqual(
            relativeOutput.replaceAll('\\', '/'),
            '.claude/CLAUDE.md',
            'Output would overwrite project instructions'
        )
    }
    const logDirectory = `${options.output}.logs`
    mkdirSync(logDirectory, { recursive: true, mode: 0o700 })
    const result = {
        schemaVersion: 1,
        baseCommit: null,
        dirty: null,
        sourceSha256: null,
        profile: options.profile ?? 'npm-build',
        module: options.module ?? null,
        phase: options.phase,
        complete: false,
        expectedVersions: {},
        actualVersions: {},
        toolPaths: tools,
        environment: {
            platform: platform(),
            arch: arch(),
            release: release(),
            runnerOS: env.RUNNER_OS,
            imageOS: env.ImageOS,
            imageVersion: env.ImageVersion,
        },
        startedAt: new Date().toISOString(),
        steps: [],
        status: 'in_progress',
    }
    const source = { files: [], buildEnv: {} }
    const start = {
        id: 'source-start',
        run() {
            Object.assign(source, snapshotSource(root, git))
            Object.assign(result, {
                baseCommit: source.baseCommit,
                dirty: source.dirty,
                sourceSha256: source.sourceSha256,
                sourceFileCount: source.sourceFileCount,
            })
            assertIdentity(source, options, env)
            if (!options.module) {
                const epoch = Number(git(['show', '-s', '--format=%ct', 'HEAD']).trim())
                assert.ok(Number.isSafeInteger(epoch) && epoch > 0, 'Invalid source commit timestamp')
                source.buildEnv = {
                    MCP_HISTORY_BUILD_COMMIT: source.baseCommit,
                    MCP_HISTORY_BUILD_DIRTY: String(source.dirty),
                    MCP_HISTORY_BUILD_TIMESTAMP: new Date(epoch * 1000).toISOString().replace('.000Z', 'Z'),
                }
            }
        },
    }
    const platformStep = {
        id: 'profile-platform',
        run() {
            assert.ok(
                !profile || profile.platform === process.platform,
                `Profile ${profile?.id} requires ${profile?.platform}; found ${process.platform}`
            )
        },
    }
    const { steps, expectedVersions } = makeSteps({
        root,
        options,
        profile,
        config,
        tools,
        source,
        actualVersions: result.actualVersions,
    })
    result.expectedVersions = expectedVersions
    const end = {
        id: 'source-end',
        dependsOn: ['source-start'],
        run() {
            const final = snapshotSource(root, git)
            result.sourceSha256After = final.sourceSha256
            result.dirtyAfter = final.dirty
            assertIdentity(final, options, env)
            assert.equal(final.baseCommit, source.baseCommit, 'Checkout changed during validation')
            assert.equal(final.sourceSha256, source.sourceSha256, 'Source bytes or modes changed during validation')
            assert.equal(final.dirty, source.dirty, 'Source status changed during validation')
        },
    }
    const npmDirectory = mkdtempSync(path.join(tmpdir(), 'validation-npm-'))
    try {
        const commandEnv = nodeEnvironment(env, tools.node, npmDirectory)
        if (tools.npm) {
            const shellArgs = [tools.node, tools.npm].map((value) => {
                const filename = process.platform === 'win32' ? value.replaceAll('\\', '/') : value
                return `'${filename.replaceAll("'", "'\\''")}'`
            })
            writeFileSync(path.join(npmDirectory, 'npm'), `#!/bin/sh\nexec ${shellArgs.join(' ')} "$@"\n`, {
                mode: 0o700,
            })
            if (process.platform === 'win32') {
                commandEnv.VALIDATION_NODE = tools.node
                commandEnv.VALIDATION_NPM = tools.npm
                // Environment expansion keeps Unicode paths independent of cmd.exe's code page.
                writeFileSync(
                    path.join(npmDirectory, 'npm.cmd'),
                    '@echo off\r\nsetlocal DisableDelayedExpansion\r\n"%VALIDATION_NODE%" "%VALIDATION_NPM%" %*\r\n'
                )
            }
        }
        await saveResult(options.output, result)
        await executeSteps([start, platformStep, ...steps, end], {
            env: commandEnv,
            signal,
            logDirectory,
            onStep(step, completed) {
                result.steps = [...completed]
                console.log(`[${step.status}] ${step.id}${step.reason ? `: ${step.reason}` : ''}`)
                return saveResult(options.output, result)
            },
        })
    } finally {
        rmSync(npmDirectory, { recursive: true, force: true })
    }
    result.status = resultStatus(result.steps, options.phase)
    result.complete = options.phase !== 'setup' && result.status === 'passed'
    result.completedAt = new Date().toISOString()
    await saveResult(options.output, result)
    return result
}

async function main() {
    const options = parseArgs(process.argv.slice(2))
    const config = loadConfig()
    if (options.matrix) {
        console.log(JSON.stringify(matrixFor(config, options.matrix)))
        return
    }
    const controller = new AbortController()
    const cancel = () => controller.abort()
    process.on('SIGINT', cancel)
    process.on('SIGTERM', cancel)
    try {
        const result = await validate(options, { config, signal: controller.signal })
        process.exitCode = ['passed', 'setup_complete'].includes(result.status) ? 0 : 1
        console.log(`${result.status}: ${options.output}`)
    } finally {
        process.removeListener('SIGINT', cancel)
        process.removeListener('SIGTERM', cancel)
    }
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
    main().catch((error) => {
        console.error(error.message)
        process.exitCode = 1
    })
}
