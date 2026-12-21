/**
 * SSH File Operations - 文件操作
 */

import { spawn, spawnSync } from 'child_process'
import { createHash, randomBytes } from 'crypto'
import * as fs from 'fs'
import { Readable, type Writable } from 'node:stream'
import { StringDecoder } from 'node:string_decoder'
import { setTimeout as delay } from 'node:timers/promises'
import * as os from 'os'
import * as path from 'path'
import { SFTPWrapper, Stats } from 'ssh2'
import { Transform } from 'stream'
import { matchesDirectoryExclude } from './directory-verification.js'
import { extractFileMode, FILE_CREATE_MODE_MASK, formatFileMode, formatFilePermissions } from './file-mode.js'
import { assertPosixKnownHostsIntegrity } from './known-hosts.js'
import type { OpenSshConnection } from './openssh.js'
import { OpenSshError } from './openssh.js'
import {
    encodedPowershell,
    remoteDirname,
    remoteJoin,
    remoteNormalize,
    remotePathModule,
    remoteShellPath,
    windowsCaseSemanticsScript,
    windowsRsyncCommand,
} from './remote-platform.js'
import { SessionChangedError, sessionManager } from './session-manager.js'
import {
    DEFAULT_SFTP_OPERATION_TIMEOUT_MS,
    isConfirmedSftpStatusError,
    sftpOperationOutcome,
    SftpOperationTimeoutError,
    SftpWriteState,
    withSftpOperationTimeout,
} from './sftp-timeout.js'
import { escapeShellArg, expandTilde } from './tools/utils.js'
import { ExternalTransferCapability, FileInfo, TransferProgress } from './types.js'
import { isUtf8ContinuationByte } from './utf8.js'
import { getWindowsPowerShellEnv, windowsAclScript, windowsKnownHostsIntegrityScript } from './windows-acl.js'

// 文件类型 mode 常量
const S_IFMT = 0o170000 // 文件类型位掩码
const S_IFDIR = 0o40000
const S_IFREG = 0o100000
const S_IFLNK = 0o120000

// rsync 可用性缓存（per alias，连接存续期内不变,disconnect 时由 SessionManager 主动清理）
const RSYNC_CACHE_TTL_MS = 5 * 60_000
const LOCAL_PROCESS_OUTPUT_LIMIT = 200_000

type RsyncProbeResult = {
    available: boolean
    status: 'available' | 'unavailable' | 'timeout' | 'error' | 'skipped'
    duration: number
    retryable: boolean
    exitCode?: number | null
    failureKind?: string
    error?: string
    reason?: string
}

const rsyncCache = new Map<string, { value: RsyncProbeResult; expiresAt: number }>()
const rsyncAliasGenerations = new Map<string, number>()
let rsyncGlobalGeneration = 0

type RsyncGeneration = {
    global: number
    alias: number
}

type LocalProcessResult = {
    status: number | null
    spawned: boolean
    stdout: string
    stderr: string
    error?: Error
    timedOut?: boolean
    cancelled?: boolean
    sessionChanged?: boolean
    stdoutTruncated?: boolean
    completedBeforeStop?: boolean
}

function appendLimitedOutput(current: string, chunk: string): string {
    if (current.length >= LOCAL_PROCESS_OUTPUT_LIMIT) {
        return current
    }
    return (current + chunk).slice(0, LOCAL_PROCESS_OUTPUT_LIMIT)
}

function runLocalProcess(
    command: string,
    args: string[],
    timeout: number,
    env?: NodeJS.ProcessEnv,
    connection?: OpenSshConnection,
    onStdout?: (chunk: string, final?: boolean) => void,
    signal?: AbortSignal,
    {
        killTree = true,
        input,
        onSpawn,
        windowsJob = false,
    }: {
        killTree?: boolean
        input?: string
        onSpawn?: () => void
        windowsJob?: boolean
    } = {}
): Promise<LocalProcessResult> {
    return new Promise((resolve) => {
        let stdout = ''
        let stderr = ''
        const stdoutDecoder = new StringDecoder('utf8')
        let stdoutTruncated = false
        let settled = false
        let timedOut = false
        let cancelled = false
        let sessionChanged = false
        let spawned = false
        let launcherSpawned = false
        let startupFailed = false
        let childExitCode: number | undefined
        let stderrTail = ''
        const marker =
            process.platform === 'win32' && windowsJob ? `mcp-rsync-${randomBytes(16).toString('hex')}` : undefined
        const launcher = marker ? windowsRsyncCommand(command, true, marker) : undefined
        let exited = false
        let completedBeforeStop = false
        let processError: Error | undefined
        throwIfAborted(signal)
        let killTimer: NodeJS.Timeout | undefined
        connection?.assertCurrent()
        const child = spawn(launcher ? 'powershell.exe' : command, launcher ? [...launcher.args, ...args] : args, {
            stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
            env: launcher ? getWindowsPowerShellEnv(env) : (env ?? process.env),
            windowsHide: true,
            detached: process.platform !== 'win32',
        })
        connection?.trackProcess(child, process.platform !== 'win32')
        const kill = (signal: NodeJS.Signals): void => {
            if (process.platform !== 'win32' && child.pid) {
                try {
                    process.kill(-child.pid, signal)
                } catch (error) {
                    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') {
                        console.error('Local process cleanup failed:', error)
                    }
                }
            } else if (killTree && process.platform === 'win32' && child.pid && child.exitCode === null) {
                const result = spawnSync('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], {
                    timeout: 1000,
                    windowsHide: true,
                    stdio: 'ignore',
                })
                if (result.error || result.status !== 0) {
                    console.error('Local process tree cleanup failed:', result.error ?? result.status)
                    child.kill('SIGKILL')
                }
            } else {
                child.kill(signal)
            }
        }
        const closeOutput = (): void => {
            // 子进程退出后，后代仍可能持有输出管道，停止请求需关闭本地读取端
            stdoutTruncated ||= !child.stdout!.readableEnded
            child.stdout!.destroy()
            child.stderr!.destroy()
        }
        child.once('exit', () => {
            exited = true
            if (killTimer) {
                closeOutput()
            }
        })
        const stop = (): void => {
            if (settled || killTimer) {
                return
            }
            completedBeforeStop = (childExitCode ?? child.exitCode) === 0
            kill('SIGTERM')
            if (!settled) {
                if (exited || completedBeforeStop) {
                    closeOutput()
                }
                killTimer = setTimeout(() => kill('SIGKILL'), 5000)
            }
        }
        const onAbort = (): void => {
            if (settled || killTimer) {
                return
            }
            if (signal?.reason instanceof SessionChangedError) {
                sessionChanged = (childExitCode ?? child.exitCode) !== 0
            } else {
                timedOut ||= signal?.reason instanceof SftpOperationTimeoutError
                cancelled ||= !timedOut
            }
            stop()
        }
        const timer = setTimeout(() => {
            if (!settled && !killTimer) {
                timedOut = true
                stop()
            }
        }, timeout)
        sessionManager.trackLocalResource(child, () => {
            if (!settled && !killTimer) {
                cancelled = true
                stop()
            }
        })
        signal?.addEventListener('abort', onAbort, { once: true })
        if (signal?.aborted) {
            onAbort()
        }
        const consumeStdout = (text: string, final = false): void => {
            if (onStdout) {
                onStdout(text, final)
            } else {
                stdoutTruncated ||= stdout.length + text.length > LOCAL_PROCESS_OUTPUT_LIMIT
                stdout = appendLimitedOutput(stdout, text)
            }
        }
        const markSpawned = (): void => {
            if (!spawned) {
                spawned = true
                onSpawn?.()
            }
        }
        const stderrDecoder = new StringDecoder('utf8')
        const controlPattern = marker
            ? new RegExp(`\x1e${marker}:(started|failed|exit:-?\\d{1,10})\x1f`, 'g')
            : undefined
        const consumeStderr = (text: string, final = false): void => {
            stderrTail += text
            if (controlPattern) {
                stderrTail = stderrTail.replace(controlPattern, (_match, state: string) => {
                    if (state === 'started') {
                        markSpawned()
                    } else if (state === 'failed') {
                        startupFailed = true
                    } else {
                        childExitCode = Number(state.slice('exit:'.length))
                    }
                    return ''
                })
            }
            const available = Math.max(0, stderrTail.length - (final || !marker ? 0 : marker.length + 20))
            stderr = appendLimitedOutput(stderr, stderrTail.slice(0, available))
            stderrTail = stderrTail.slice(available)
        }
        child.stdout!.on('data', (chunk: Buffer) => consumeStdout(stdoutDecoder.write(chunk)))
        child.stderr!.on('data', (chunk: Buffer) => consumeStderr(stderrDecoder.write(chunk)))
        child.on('error', (error) => {
            processError ??= error
        })
        child.once('spawn', () => {
            if (launcher) {
                launcherSpawned = true
            } else {
                markSpawned()
            }
        })
        if (input !== undefined) {
            child.stdin!.on('error', (error) => {
                processError ??= error
            })
            child.stdin!.end(input || undefined)
        }
        child.on('close', (status) => {
            if (settled) {
                return
            }
            settled = true
            clearTimeout(timer)
            signal?.removeEventListener('abort', onAbort)
            if (killTimer) {
                clearTimeout(killTimer)
            }
            consumeStdout(stdoutDecoder.end(), true)
            consumeStderr(stderrDecoder.end(), true)
            if (launcherSpawned && !startupFailed) {
                // 启动器中止且缺少回执时，保留已派发的未知状态
                markSpawned()
            }
            resolve({
                status:
                    childExitCode !== undefined && (completedBeforeStop || timedOut || cancelled || sessionChanged)
                        ? childExitCode
                        : status,
                spawned,
                stdout,
                stderr,
                error: processError,
                timedOut,
                cancelled,
                sessionChanged,
                stdoutTruncated,
                completedBeforeStop,
            })
        })
    })
}

export async function checkRsyncWindowsKeyAcl(
    keyPath: string,
    deadline?: number,
    signal?: AbortSignal
): Promise<boolean | 'timeout'> {
    throwIfAborted(signal)
    const timeout = Math.min(10_000, deadline === undefined ? Infinity : deadline - Date.now())
    if (timeout <= 0) {
        return 'timeout'
    }
    const encoded = encodedPowershell(windowsAclScript(keyPath, false)).split(' ').at(-1)!
    const result = await runLocalProcess(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded],
        timeout,
        getWindowsPowerShellEnv(),
        undefined,
        undefined,
        signal,
        { killTree: false }
    )
    throwIfAborted(signal)
    if (result.timedOut || (deadline !== undefined && Date.now() >= deadline)) {
        return 'timeout'
    }
    return (
        !result.error &&
        !result.cancelled &&
        result.status === 0 &&
        Buffer.byteLength(result.stdout) <= 16_384 &&
        Buffer.byteLength(result.stderr) <= 16_384 &&
        result.stdout.trim() === 'usable'
    )
}

function getRsyncGeneration(alias: string): RsyncGeneration {
    return {
        global: rsyncGlobalGeneration,
        alias: rsyncAliasGenerations.get(alias) ?? 0,
    }
}

function isCurrentRsyncGeneration(alias: string, generation: RsyncGeneration): boolean {
    const current = getRsyncGeneration(alias)
    return current.global === generation.global && current.alias === generation.alias
}

function assertCurrentRsyncGeneration(alias: string, generation: RsyncGeneration): void {
    if (!isCurrentRsyncGeneration(alias, generation)) {
        throw new Error(
            "SSH session '" + `${alias}` + "' changed during rsync setup; retry the sync on the current session"
        )
    }
}

/** 由 SessionManager.disconnect 调用,防止 alias 重连后读到旧主机的判断 */
export function clearRsyncCache(alias?: string): void {
    if (alias === undefined) {
        rsyncCache.clear()
        ++rsyncGlobalGeneration
    } else {
        for (const key of rsyncCache.keys()) {
            if (key.startsWith(`${alias}\0`)) {
                rsyncCache.delete(key)
            }
        }
        rsyncAliasGenerations.set(alias, (rsyncAliasGenerations.get(alias) ?? 0) + 1)
    }
}

function positiveIntegerEnv(name: string, defaultValue: number): number {
    const value = Number(process.env[name])
    return Number.isInteger(value) && value > 0 ? value : defaultValue
}

/** SFTP 并发上限,避免单 SSH session 上太多 channel */
const SFTP_PARALLEL_LIMIT = positiveIntegerEnv('SSH_MCP_SFTP_PARALLEL', 8)
const SFTP_SYNC_MAX_FILES = positiveIntegerEnv('SSH_MCP_SFTP_MAX_FILES', 10_000)
const SFTP_SYNC_MAX_DIRECTORIES = positiveIntegerEnv('SSH_MCP_SFTP_MAX_DIRECTORIES', 2_000)
const SFTP_SYNC_MAX_DEPTH = positiveIntegerEnv('SSH_MCP_SFTP_MAX_DEPTH', 64)
const SFTP_SYNC_MAX_BYTES = positiveIntegerEnv('SSH_MCP_SFTP_MAX_BYTES', 10 * 1024 * 1024 * 1024)

class SftpTraversalLimitError extends Error {
    readonly details: Record<string, unknown>

    constructor(currentPath: string, kind: 'files' | 'bytes') {
        super(
            kind === 'files'
                ? `SFTP sync file count exceeded at ${currentPath} (max ${SFTP_SYNC_MAX_FILES}); ` +
                      'use dryRun to preview a smaller batch or ask the service administrator about SSH_MCP_SFTP_MAX_FILES'
                : `SFTP sync byte budget exceeded at ${currentPath} (max ${SFTP_SYNC_MAX_BYTES})`
        )
        this.details = {
            ...(kind === 'files'
                ? { code: 'SFTP_SYNC_FILE_LIMIT', maxFiles: SFTP_SYNC_MAX_FILES }
                : { code: 'SFTP_SYNC_BYTE_LIMIT', maxBytes: SFTP_SYNC_MAX_BYTES }),
            failureStage: 'sftp_traversal',
            operationStatus: 'failed',
            retryable: false,
        }
    }
}

type SftpTraversalState = {
    preview?: { files: { path: string; size: number }[]; pathBytes: number; remoteTargetExists?: boolean }
    files: number
    directories: number
    bytes: number
    payloadBytes?: number
    activeDirectories?: Set<string>
}

function abortError(signal: AbortSignal): Error {
    return signal.reason instanceof Error ? signal.reason : new Error('SFTP operation aborted')
}

function throwIfAborted(signal?: AbortSignal): void {
    if (signal?.aborted) {
        throw abortError(signal)
    }
}

function assertSftpTraversalBudget(state: SftpTraversalState, depth: number, currentPath: string): void {
    if (depth > SFTP_SYNC_MAX_DEPTH) {
        throw new Error(`SFTP sync traversal depth exceeded at ${currentPath} (max ${SFTP_SYNC_MAX_DEPTH})`)
    }
    if (state.files > SFTP_SYNC_MAX_FILES) {
        throw new SftpTraversalLimitError(currentPath, 'files')
    }
    if (state.directories > SFTP_SYNC_MAX_DIRECTORIES) {
        throw new Error(`SFTP sync directory count exceeded at ${currentPath} (max ${SFTP_SYNC_MAX_DIRECTORIES})`)
    }
    if (state.bytes > SFTP_SYNC_MAX_BYTES) {
        throw new SftpTraversalLimitError(currentPath, 'bytes')
    }
}

function recordSftpDirectory(state: SftpTraversalState, depth: number, currentPath: string): void {
    state.directories++
    assertSftpTraversalBudget(state, depth, currentPath)
}

function recordSftpFile(
    state: SftpTraversalState,
    size: number,
    depth: number,
    currentPath: string,
    relativePath: string
): void {
    state.files++
    state.bytes += size
    assertSftpTraversalBudget(state, depth, currentPath)
    if (state.preview) {
        addSftpPreviewFile(state.preview, { path: relativePath, size })
    }
}

function limitSftpPayload(
    state: SftpTraversalState,
    currentPath: string,
    throttle?: (bytes: number) => Promise<void>
): (bytes: number) => Promise<void> {
    return async (bytes) => {
        const used = state.payloadBytes ?? 0
        if (bytes > SFTP_SYNC_MAX_BYTES - used) {
            throw new SftpTraversalLimitError(currentPath, 'bytes')
        }
        // Reserve the chunk before any concurrent stream can read the remaining budget.
        state.payloadBytes = used + bytes
        await throttle?.(bytes)
    }
}

function addSftpPreviewFile(
    preview: NonNullable<SftpTraversalState['preview']>,
    entry: { path: string; size: number }
): void {
    if (preview.files.length < 100) {
        const bytes = Buffer.byteLength(JSON.stringify(entry))
        if (preview.pathBytes + bytes <= 16_384) {
            preview.files.push(entry)
            preview.pathBytes += bytes
        }
    }
}

/**
 * 简单的并发控制：把异步任务限制在 limit 个 in-flight,串行入队
 */
async function runWithConcurrency<T>(items: T[], limit: number, worker: (item: T) => Promise<void>): Promise<void> {
    if (items.length === 0) {
        return
    }
    const it = items[Symbol.iterator]()
    const runners: Promise<void>[] = []
    let failed = false
    for (let i = 0; i < Math.min(limit, items.length); i++) {
        runners.push(
            (async () => {
                while (!failed) {
                    const next = it.next()
                    if (next.done) {
                        return
                    }
                    try {
                        await worker(next.value)
                    } catch (error) {
                        failed = true
                        throw error
                    }
                }
            })()
        )
    }
    const settled = await Promise.allSettled(runners)
    const failures = settled.filter((result): result is PromiseRejectedResult => result.status === 'rejected')
    const uncertain = failures
        .map(({ reason }) => ({ reason, outcome: sftpOperationOutcome(reason) }))
        .filter(({ outcome }) => outcome.operationStatus === 'unknown' && typeof outcome.remotePath === 'string')
    if (uncertain.length > 0) {
        const { reason, outcome } = uncertain[0]
        throw Object.assign(new Error(reason instanceof Error ? reason.message : String(reason), { cause: reason }), {
            details: { ...outcome, uncertainWrites: uncertain.map((item) => item.outcome) },
        })
    }
    if (failures.length > 0) {
        throw failures[0].reason
    }
}

/**
 * 校验本地路径是否在 SSH_MCP_FILE_OPS_ALLOW_DIRS 白名单内
 *
 * 默认未设置环境变量时不限制（保留灵活性）
 * 设置后,所有 upload/download/sync 的本地路径必须在白名单目录之一内,否则抛出错误
 *
 * 格式：path.delimiter 分隔的绝对路径列表（POSIX `:`,Windows `;`）,如 `/tmp:/home/user/work`
 * 安全性：路径会通过 fs.realpathSync 解析 symlink,防止 symlink 逃出白名单
 */
export function convertRsyncPath(value: string, profile: 'posix' | 'native-win32' | 'msys2' | 'cygwin'): string {
    if (profile === 'native-win32' || profile === 'posix') {
        return value
    }
    const drive = /^(?<drive>[a-zA-Z]):[\\/](?<path>.*)$/.exec(value)
    if (drive) {
        const prefix = profile === 'cygwin' ? '/cygdrive/' : '/'
        return `${prefix}${drive[1].toLowerCase()}/${drive[2].replace(/\\/g, '/')}`
    }
    if (value.startsWith('\\\\')) {
        return `//${value.slice(2).replace(/\\/g, '/')}`
    }
    return value.replace(/\\/g, '/')
}

export function quoteRsyncSshArg(
    value: string | number,
    profile: 'posix' | 'native-win32' | 'msys2' | 'cygwin' = 'posix'
): string {
    const text = String(value)
    if (/[\r\n\0]/.test(text)) {
        throw new Error('rsync SSH argument contains a newline or NUL')
    }
    return profile === 'posix' ? `'${text.replaceAll("'", "''")}'` : `"${text.replace(/(?<character>[\\"])/g, '\\$1')}"`
}

function configuredAllowDirectories(): { configured: boolean; directories: string[] } {
    const allowEnv = process.env.SSH_MCP_FILE_OPS_ALLOW_DIRS
    const configuredPaths = allowEnv?.split(path.delimiter).filter((item) => item.trim().length > 0) ?? []
    return {
        configured: configuredPaths.length > 0,
        directories: configuredPaths.flatMap((directory) => {
            try {
                return [fs.realpathSync(directory)]
            } catch {
                return []
            }
        }),
    }
}

function isPathInsideDirectory(directory: string, targetPath: string): boolean {
    const relative = path.relative(directory, targetPath)
    return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)
}

function getAllowListStatus(localPath: string): { configured: boolean; matched?: boolean } {
    const allowList = configuredAllowDirectories()
    if (!allowList.configured) {
        return { configured: false }
    }
    const resolvedLocal = resolvePathOrAncestor(localPath)
    return {
        configured: true,
        matched: allowList.directories.some((directory) => isPathInsideDirectory(directory, resolvedLocal)),
    }
}

function validateLocalPathAgainstAllowList(localPath: string): void {
    const allowList = getAllowListStatus(localPath)
    if (allowList.configured && !allowList.matched) {
        throw new Error('localPath 不在 SSH_MCP_FILE_OPS_ALLOW_DIRS 允许目录内')
    }
}

export function validateLocalPathPolicy(localPath: string): void {
    validateLocalPathAgainstAllowList(expandTilde(localPath))
}

function resolvePathOrAncestor(p: string): string {
    const absolute = path.isAbsolute(p) ? p : path.resolve(p)
    try {
        return fs.realpathSync(absolute)
    } catch {
        // 不存在,向上找到第一个存在的祖先
        let dir = absolute
        let tail = ''
        while (dir !== path.dirname(dir)) {
            const parent = path.dirname(dir)
            tail = tail ? path.join(path.basename(dir), tail) : path.basename(dir)
            if (fs.existsSync(parent)) {
                return path.join(fs.realpathSync(parent), tail)
            }
            dir = parent
        }
        return absolute
    }
}

type ValidatedLocalUploadSource = {
    expandedPath: string
    linkStats: fs.Stats
    stats: fs.Stats
}

function validateLocalUploadSource(
    localPath: string,
    followSymlinks: boolean,
    symlinkError: string
): ValidatedLocalUploadSource {
    const expandedPath = expandTilde(localPath)
    validateLocalPathAgainstAllowList(expandedPath)
    if (!fs.existsSync(expandedPath)) {
        throw new Error(`Local source does not exist: ${expandedPath}`)
    }
    const linkStats = fs.lstatSync(expandedPath)
    if (linkStats.isSymbolicLink() && !followSymlinks) {
        throw new Error(symlinkError)
    }
    if (followSymlinks && getAllowListStatus(expandedPath).configured) {
        throw new Error(
            'followSymlinks=true cannot be combined with SSH_MCP_FILE_OPS_ALLOW_DIRS ' +
                'because symlink targets can change during transfer'
        )
    }
    return {
        expandedPath,
        linkStats,
        stats: linkStats.isSymbolicLink() ? fs.statSync(expandedPath) : linkStats,
    }
}

export function validateUploadFileSource(localPath: string): ValidatedLocalUploadSource {
    const source = validateLocalUploadSource(
        localPath,
        false,
        'Refusing to upload symlink at top level (use ssh_sync with followSymlinks=true to traverse)'
    )
    if (source.stats.isDirectory()) {
        throw new Error('UPLOAD_PATH_IS_DIRECTORY: localPath is a directory, use ssh_sync for directory upload')
    }
    if (!source.stats.isFile()) {
        throw new Error('UPLOAD_PATH_IS_NOT_FILE: localPath is not a regular file')
    }
    return source
}

export function validateSyncUploadSource(
    localPath: string,
    followSymlinks: boolean = false
): ValidatedLocalUploadSource {
    return validateLocalUploadSource(
        localPath,
        followSymlinks,
        'Refusing to sync a top-level symlink; set followSymlinks=true to traverse its target'
    )
}

export function probeLocalPath(localPath: string, followSymlinks: boolean = false) {
    const expanded = expandTilde(localPath)
    const resolvedPath = resolvePathOrAncestor(expanded)
    const allowList = getAllowListStatus(expanded)
    if (!fs.existsSync(expanded)) {
        return { exists: false, inputPath: localPath, expandedPath: expanded, resolvedPath, allowList }
    }
    const linkStats = fs.lstatSync(expanded)
    const stats = followSymlinks ? fs.statSync(expanded) : linkStats
    return {
        exists: true,
        inputPath: localPath,
        expandedPath: expanded,
        resolvedPath,
        size: stats.size,
        mode: formatFileMode(stats.mode),
        modeValue: extractFileMode(stats.mode),
        mtimeMs: Math.round(stats.mtimeMs),
        isSymlink: linkStats.isSymbolicLink(),
        isDirectory: stats.isDirectory(),
        isFile: stats.isFile(),
        allowList,
    }
}

/**
 * sftp.stat 的 Promise 包装
 */
function remainingSftpTimeout(deadline?: number, signal?: AbortSignal): number | undefined {
    throwIfAborted(signal)
    if (deadline === undefined) {
        return undefined
    }
    const remaining = deadline - Date.now()
    if (remaining <= 0) {
        throw new SftpOperationTimeoutError(0)
    }
    return remaining
}

async function getSftpWithinDeadline(
    alias: string,
    timeout?: number,
    signal?: AbortSignal,
    forCleanup: boolean = false
): Promise<SFTPWrapper> {
    throwIfAborted(signal)
    if (timeout !== undefined && timeout <= 0) {
        throw new SftpOperationTimeoutError(timeout)
    }
    const request = sessionManager.getSftp(alias, forCleanup)
    return withSftpOperationTimeout(
        request,
        timeout,
        () => {
            void request.then(
                (sftp) => sftp.end(),
                () => undefined
            )
        },
        signal
    )
}

function withSftpDeadline<T>(
    sftp: SFTPWrapper,
    operation: Promise<T>,
    timeout?: number,
    signal?: AbortSignal
): Promise<T> {
    return withSftpOperationTimeout(operation, timeout, () => sftp.end(), signal)
}

function sftpStat(sftp: SFTPWrapper, remotePath: string, timeout?: number, signal?: AbortSignal): Promise<Stats> {
    throwIfAborted(signal)
    return withSftpDeadline(
        sftp,
        new Promise((resolve, reject) => {
            sftp.stat(remotePath, (err, stats) => {
                if (err) {
                    reject(err)
                } else {
                    resolve(stats)
                }
            })
        }),
        timeout,
        signal
    )
}

function isSftpMissingError(error: unknown): boolean {
    if (!error || typeof error !== 'object') {
        return false
    }
    const code = 'code' in error ? (error as { code?: unknown }).code : undefined
    if (code === 2 || code === 'ENOENT') {
        return true
    }
    const message = error instanceof Error ? error.message : String(error)
    return /no such file|not found/i.test(message)
}

function isLocalMissingError(error: unknown): boolean {
    return Boolean(error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT')
}

async function sftpExists(
    sftp: SFTPWrapper,
    remotePath: string,
    timeout?: number,
    signal?: AbortSignal
): Promise<boolean> {
    try {
        await sftpStat(sftp, remotePath, timeout, signal)
        return true
    } catch (error) {
        if (isSftpMissingError(error)) {
            return false
        }
        throw error
    }
}

async function remoteExists(
    alias: string,
    remotePath: string,
    deadline?: number,
    signal?: AbortSignal
): Promise<boolean> {
    const sftp = await getSftpWithinDeadline(alias, remainingSftpTimeout(deadline, signal), signal)
    try {
        return await sftpExists(sftp, remotePath, remainingSftpTimeout(deadline, signal), signal)
    } finally {
        sftp.end()
    }
}

export async function hashRemoteFileDigest(
    alias: string,
    remotePath: string,
    algorithm: 'md5' | 'sha256',
    timeout?: number,
    limits?: { maxBytes: number; expectedSize: number },
    signal?: AbortSignal
): Promise<string> {
    const deadline = timeout === undefined ? undefined : Date.now() + timeout
    throwIfAborted(signal)
    const connection = sessionManager.getOpenSshConnection(alias)
    if (connection) {
        return connection.hashFile(
            remotePath,
            algorithm,
            timeout ?? 600_000,
            limits?.maxBytes,
            limits?.expectedSize,
            signal
        )
    }
    const sftp = await getSftpWithinDeadline(alias, remainingSftpTimeout(deadline, signal), signal)
    let transferTimeout: number | undefined
    try {
        transferTimeout = remainingSftpTimeout(deadline, signal)
    } catch (error) {
        sftp.end()
        throw error
    }
    let stream: ReturnType<SFTPWrapper['createReadStream']> | undefined
    try {
        return await withSftpOperationTimeout<string>(
            new Promise((resolve, reject) => {
                const hash = createHash(algorithm)
                throwIfAborted(signal)
                const readStream = (stream = sftp.createReadStream(remotePath))
                let settled = false
                let bytes = 0
                const finish = (error?: Error): void => {
                    if (settled) {
                        return
                    }
                    settled = true
                    if (error) {
                        reject(error)
                    } else {
                        resolve(hash.digest('hex'))
                    }
                }
                readStream.on('data', (chunk: Buffer) => {
                    if (settled) {
                        return
                    }
                    bytes += chunk.length
                    if (limits && (bytes > limits.maxBytes || bytes > limits.expectedSize)) {
                        readStream.destroy()
                        finish(new Error('Remote file grew or exceeded the verification byte budget'))
                    } else {
                        hash.update(chunk)
                    }
                })
                readStream.once('error', finish)
                readStream.once('end', () =>
                    finish(
                        limits && bytes !== limits.expectedSize
                            ? new Error('Remote file changed during verification')
                            : undefined
                    )
                )
            }),
            transferTimeout,
            () => stream?.destroy(),
            signal
        )
    } finally {
        sftp.end()
    }
}

export async function atomicReplaceCapability(
    alias: string,
    timeout?: number,
    signal?: AbortSignal
): Promise<{ atomicReplaceSupported: boolean; reason?: string }> {
    const sftp = await getSftpWithinDeadline(alias, timeout, signal)
    try {
        throwIfAborted(signal)
        // ssh2 checks this negotiated extension before sending ext_openssh_rename.
        const extensions = (sftp as SFTPWrapper & { _extensions?: Record<string, string> })._extensions
        return extensions?.['posix-rename@openssh.com'] === '1'
            ? { atomicReplaceSupported: true }
            : { atomicReplaceSupported: false, reason: 'posix-rename@openssh.com was not negotiated' }
    } finally {
        sftp.end()
    }
}

export async function renameRemoteFile(
    alias: string,
    sourcePath: string,
    targetPath: string,
    replaceExisting: boolean = false,
    timeout?: number,
    signal?: AbortSignal
): Promise<void> {
    const state = new SftpWriteState(sourcePath)
    let sftp: SFTPWrapper | undefined
    let reply: { error?: Error | null } | undefined
    try {
        sftp = await getSftpWithinDeadline(alias, timeout, signal)
        throwIfAborted(signal)
        const tracked = state.track(sftp, signal)
        const request = new Promise<void>((resolve, reject) => {
            const callback = (error?: Error | null): void => {
                if (!error || isConfirmedSftpStatusError(error)) {
                    reply = { error }
                }
                if (error) {
                    reject(error)
                } else {
                    resolve()
                }
            }
            if (replaceExisting) {
                tracked.ext_openssh_rename(sourcePath, targetPath, callback)
            } else {
                tracked.rename(sourcePath, targetPath, callback)
            }
        })
        await withSftpDeadline(sftp, request, timeout, signal)
    } catch (error) {
        if (reply && !reply.error) {
            return
        }
        const failure = reply?.error ?? error
        throw new UploadFileError(failure instanceof Error ? failure.message : String(failure), false, {
            cause: failure,
            details: { ...state.outcome(failure), failureStage: 'rename', targetPath },
        })
    } finally {
        sftp?.end()
    }
}

export async function removeRemoteFile(
    alias: string,
    remotePath: string,
    timeout?: number,
    assertCurrent?: () => void
): Promise<void> {
    const deadline = Date.now() + (timeout ?? DEFAULT_SFTP_OPERATION_TIMEOUT_MS)
    assertCurrent?.()
    const sftp = await getSftpWithinDeadline(alias, remainingSftpTimeout(deadline), undefined, Boolean(assertCurrent))
    try {
        assertCurrent?.()
        const remaining = remainingSftpTimeout(deadline)
        await withSftpOperationTimeout(
            new Promise<void>((resolve, reject) => {
                sftp.unlink(remotePath, (error) => {
                    if (error && !isSftpMissingError(error)) {
                        reject(error)
                    } else {
                        resolve()
                    }
                })
            }),
            remaining
        )
    } finally {
        sftp.end()
    }
}

export function bindRemoteSession(alias: string): () => void {
    const generation = getRsyncGeneration(alias)
    return () => {
        if (!isCurrentRsyncGeneration(alias, generation)) {
            throw new Error('SSH session changed before temporary file operation')
        }
    }
}

export function bindRemoteFileCleanup(alias: string, remotePath: string | (() => string)) {
    const assertCurrent = bindRemoteSession(alias)
    return (timeout?: number): Promise<void> =>
        removeRemoteFile(alias, typeof remotePath === 'string' ? remotePath : remotePath(), timeout, assertCurrent)
}

/**
 * 带进度追踪的流传输
 */
function pipeWithProgress(
    readStream: NodeJS.ReadableStream,
    writeStream: Writable & { readonly bytesWritten?: number },
    sftp: SFTPWrapper,
    totalSize: number,
    onProgress?: (progress: TransferProgress) => void,
    closeSftp: boolean = true,
    signal?: AbortSignal,
    throttle?: (bytes: number) => Promise<void>
): Promise<{ success: boolean; size: number }> {
    const originalReadStream = readStream
    if (throttle) {
        const limiter = new Transform({
            transform(chunk: Buffer, _encoding, callback) {
                void throttle(chunk.length).then(() => callback(null, chunk), callback)
            },
        })
        originalReadStream.on('error', (error: Error) => limiter.destroy(error))
        readStream = originalReadStream.pipe(limiter)
    }
    return new Promise((resolve, reject) => {
        let settled = false
        const onAbort = (): void => cleanup(abortError(signal!))
        const detachAbort = (): void => signal?.removeEventListener('abort', onAbort)

        const cleanup = (err?: Error) => {
            if (settled) {
                return
            }
            settled = true
            detachAbort()
            // 先解管道并强制销毁两端，避免错误后流仍持有 sftp 资源
            try {
                originalReadStream.unpipe()
                readStream.unpipe(writeStream as NodeJS.WritableStream)
            } catch {
                /* ignore */
            }
            try {
                ;(originalReadStream as NodeJS.ReadableStream & { destroy?: (error?: Error) => void }).destroy?.(err)
                ;(readStream as NodeJS.ReadableStream & { destroy?: (error?: Error) => void }).destroy?.(err)
            } catch {
                /* ignore */
            }
            try {
                ;(writeStream as NodeJS.WritableStream & { destroy?: (error?: Error) => void }).destroy?.(err)
            } catch {
                /* ignore */
            }
            if (closeSftp) {
                sftp.end()
            }
            if (err) {
                reject(err)
            }
        }

        let transferred = 0

        readStream.on('data', (chunk: Buffer) => {
            transferred += chunk.length
            onProgress?.({
                transferred,
                total: totalSize,
                percent: totalSize > 0 ? Math.round((transferred / totalSize) * 100) : 100,
            })
        })

        readStream.on('error', (err: Error) => cleanup(err))
        writeStream.on('error', (err: Error) => cleanup(err))

        writeStream.on('close', () => {
            if (settled) {
                return
            }
            if (writeStream.errored) {
                cleanup(writeStream.errored)
                return
            }
            // ssh2 在 _final 中先关闭流，按已确认字节数判断完成
            if (
                !writeStream.writableFinished &&
                (!writeStream.writableEnded ||
                    writeStream.writableLength !== 0 ||
                    writeStream.bytesWritten !== totalSize)
            ) {
                cleanup(new Error('Transfer write stream closed before finish'))
                return
            }
            if (transferred !== totalSize) {
                cleanup(new Error(`Transfer size mismatch: expected ${totalSize} bytes, received ${transferred}`))
                return
            }
            settled = true
            detachAbort()
            if (closeSftp) {
                sftp.end()
            }
            resolve({ success: true, size: transferred })
        })

        if (signal?.aborted) {
            cleanup(abortError(signal))
            return
        }
        signal?.addEventListener('abort', onAbort, { once: true })
        readStream.pipe(writeStream)
    })
}

export class UploadFileError extends Error {
    readonly details?: Record<string, unknown>

    constructor(
        message: string,
        readonly remoteCreated: boolean,
        options?: ErrorOptions & { details?: Record<string, unknown> }
    ) {
        super(message, options)
        this.name = 'UploadFileError'
        const cause = options?.cause
        const causeDetails =
            cause && typeof cause === 'object' && 'details' in cause
                ? (cause as { details?: Record<string, unknown> }).details
                : undefined
        this.details = options?.details ? { ...causeDetails, ...options.details } : causeDetails
    }
}

/**
 * 上传文件
 */
export async function uploadFile(
    alias: string,
    localPath: string,
    remotePath: string,
    onProgress?: (progress: TransferProgress) => void,
    sharedSftp?: SFTPWrapper,
    createMode?: number,
    signal?: AbortSignal,
    followSymlinks: boolean = false,
    exclusive: boolean = false,
    timeout?: number,
    throttle?: (bytes: number) => Promise<void>,
    onDispatch?: () => void
): Promise<{ success: boolean; size: number; createMode: string }> {
    const deadline = timeout === undefined ? undefined : Date.now() + timeout
    throwIfAborted(signal)
    const source = followSymlinks
        ? validateLocalUploadSource(
              localPath,
              true,
              'Refusing to upload symlink at top level (use ssh_sync with followSymlinks=true to traverse)'
          )
        : validateUploadFileSource(localPath)
    localPath = source.expandedPath
    const stats = source.stats
    if (stats.isDirectory()) {
        throw new Error('UPLOAD_PATH_IS_DIRECTORY: localPath is a directory, use ssh_sync for directory upload')
    }
    if (!stats.isFile()) {
        throw new Error('UPLOAD_PATH_IS_NOT_FILE: localPath is not a regular file')
    }

    const state = new SftpWriteState(remotePath, onDispatch)
    const sftp =
        sharedSftp ??
        (await getSftpWithinDeadline(alias, remainingSftpTimeout(deadline, signal), signal).catch((error: unknown) => {
            throw new UploadFileError(error instanceof Error ? error.message : String(error), false, {
                cause: error,
                details: state.outcome(error),
            })
        }))
    try {
        remainingSftpTimeout(deadline, signal)
    } catch (error) {
        if (!sharedSftp) {
            sftp.end()
        }
        throw new UploadFileError(error instanceof Error ? error.message : String(error), false, {
            cause: error,
            details: state.outcome(error),
        })
    }
    const totalSize = stats.size

    const safeCreateMode = (createMode ?? stats.mode) & FILE_CREATE_MODE_MASK
    try {
        const transferTimeout = remainingSftpTimeout(deadline, signal)
        const writeStream = state.track(sftp, signal).createWriteStream(remotePath, {
            mode: safeCreateMode,
            flags: exclusive ? 'wx' : 'w',
        })
        writeStream.once('open', () => {
            state.remoteCreated = true
        })
        const result = await withSftpDeadline(
            sftp,
            pipeWithProgress(
                fs.createReadStream(localPath),
                writeStream,
                sftp,
                totalSize,
                onProgress,
                !sharedSftp,
                signal,
                throttle
            ),
            transferTimeout,
            // 独立通道由流处理取消，保留已经确认的 CLOSE 结果
            sharedSftp ? signal : undefined
        )
        return { ...result, createMode: formatFileMode(safeCreateMode) }
    } catch (error) {
        if (!sharedSftp) {
            sftp.end()
        }
        throw new UploadFileError(error instanceof Error ? error.message : String(error), state.remoteCreated, {
            cause: error,
            details: state.outcome(error),
        })
    }
}

async function existingDownloadTargetMode(localPath: string): Promise<number | undefined> {
    let stats: fs.Stats
    try {
        stats = await fs.promises.lstat(localPath)
    } catch (error) {
        if (isLocalMissingError(error)) {
            return undefined
        }
        throw error
    }
    if (!stats.isFile()) {
        throw new Error(`Refusing to replace a non-regular local target: ${localPath}`)
    }
    return stats.mode & FILE_CREATE_MODE_MASK
}

async function prepareDownloadTransfer(
    sftp: SFTPWrapper,
    remotePath: string,
    localDir: string,
    temporaryPath: string,
    closeSftpOnFailure: boolean,
    deadline?: number,
    signal?: AbortSignal,
    onDispatch?: () => void
): Promise<{
    totalSize: number
    readStream: NodeJS.ReadableStream
    writeStream: Writable
}> {
    let readStream: NodeJS.ReadableStream | undefined
    try {
        const totalSize = (await sftpStat(sftp, remotePath, remainingSftpTimeout(deadline, signal), signal)).size
        remainingSftpTimeout(deadline, signal)
        validateLocalPathAgainstAllowList(localDir)
        if (!fs.existsSync(localDir)) {
            fs.mkdirSync(localDir, { recursive: true })
            onDispatch?.()
        }
        if (process.platform === 'win32') {
            const handle = await fs.promises.open(temporaryPath, 'wx', 0o600)
            await handle.close()
            const timeout = Math.min(10_000, remainingSftpTimeout(deadline, signal) ?? 10_000)
            const encoded = encodedPowershell(windowsAclScript(temporaryPath, true)).split(' ').at(-1)!
            const acl = await runLocalProcess(
                'powershell.exe',
                ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded],
                timeout,
                getWindowsPowerShellEnv(),
                undefined,
                undefined,
                signal
            )
            remainingSftpTimeout(deadline, signal)
            if (acl.error || acl.status !== 0 || acl.stdout.trim() !== 'usable') {
                // noinspection ExceptionCaughtLocallyJS — 保留传输失败阶段及所属资源清理
                throw new Error(
                    'privacy_not_enforced_on_windows: temporary download file ACL could not ' + 'be verified'
                )
            }
        }
        remainingSftpTimeout(deadline, signal)
        readStream = sftp.createReadStream(remotePath)
        onDispatch?.()
        return {
            totalSize,
            readStream,
            writeStream: fs.createWriteStream(temporaryPath, {
                flags: process.platform === 'win32' ? 'r+' : 'wx',
                mode: 0o600,
            }),
        }
    } catch (error) {
        try {
            ;(readStream as (NodeJS.ReadableStream & { destroy?: () => void }) | undefined)?.destroy?.()
        } catch {
            /* ignore cleanup errors while preserving the transfer setup error */
        }
        if (closeSftpOnFailure) {
            sftp.end()
        }
        throw error
    }
}

/**
 * 下载文件
 */
export async function downloadFile(
    alias: string,
    remotePath: string,
    localPath: string,
    onProgress?: (progress: TransferProgress) => void,
    sharedSftp?: SFTPWrapper,
    signal?: AbortSignal,
    timeout?: number,
    throttle?: (bytes: number) => Promise<void>,
    onDispatch?: () => void
): Promise<{ success: boolean; size: number; atomic: true }> {
    const deadline = timeout === undefined ? undefined : Date.now() + timeout
    throwIfAborted(signal)
    localPath = expandTilde(localPath)
    validateLocalPathAgainstAllowList(localPath)
    const preservedMode = await existingDownloadTargetMode(localPath)
    const sftp = sharedSftp ?? (await getSftpWithinDeadline(alias, remainingSftpTimeout(deadline, signal), signal))
    const localDir = path.dirname(localPath)
    const temporaryPath = path.join(
        localDir,
        `.${path.basename(localPath)}.mcp-tmp-${process.pid}-${randomBytes(8).toString('hex')}`
    )
    let failureStage = 'download'
    let localWriteStream: Writable | undefined
    try {
        const { totalSize, readStream, writeStream } = await prepareDownloadTransfer(
            sftp,
            remotePath,
            localDir,
            temporaryPath,
            !sharedSftp,
            deadline,
            signal,
            onDispatch
        )
        // noinspection JSUnusedAssignment -- read by the failure cleanup path
        localWriteStream = writeStream
        const result = await withSftpDeadline(
            sftp,
            pipeWithProgress(readStream, writeStream, sftp, totalSize, onProgress, !sharedSftp, signal, throttle),
            remainingSftpTimeout(deadline, signal),
            signal
        )
        if (process.platform !== 'win32') {
            await fs.promises.chmod(temporaryPath, preservedMode ?? 0o600)
        }
        remainingSftpTimeout(deadline, signal)
        validateLocalPathAgainstAllowList(localPath)
        // noinspection JSUnusedAssignment -- read by the failure cleanup path
        failureStage = 'local_rename'
        await fs.promises.rename(temporaryPath, localPath)
        return { ...result, atomic: true }
    } catch (cause) {
        const error = new UploadFileError(cause instanceof Error ? cause.message : String(cause), false, {
            cause,
            details: {
                ...sftpOperationOutcome(cause),
                operationStatus: 'failed',
                retryable: false,
                failureStage,
                localPath,
                temporaryPath,
                targetReplaced: false,
            },
        })
        try {
            const writeStream = localWriteStream
            if (writeStream && !writeStream.closed) {
                // 尚未完成的 open 会在 unlink 返回 ENOENT 后创建文件
                await new Promise<void>((resolve) => {
                    writeStream.once('close', resolve)
                    writeStream.destroy()
                })
            }
            await fs.promises.unlink(temporaryPath)
        } catch (cleanupError) {
            if (!isLocalMissingError(cleanupError)) {
                throw Object.assign(
                    new AggregateError([error, cleanupError], 'Download failed and temporary file cleanup failed', {
                        cause,
                    }),
                    { details: error.details }
                )
            }
        }
        throw error
    }
}

export const DEFAULT_READ_FILE_MAX_BYTES = 1024 * 1024
export const HARD_READ_FILE_MAX_BYTES = 16 * 1024 * 1024

type ReadFileSampleKind = 'full' | 'head' | 'tail' | 'range' | 'line_range'

export type ReadEncoding = 'auto' | 'utf8' | 'utf16le' | 'utf16be' | 'gbk'

type ReadFileOptions = {
    encoding?: ReadEncoding
    binary?: boolean
    maxBytes?: number
    offset?: number
    tail?: boolean
    lineRange?: string
    timeout?: number
}

type NormalizedReadFileOptions = ReadFileOptions & { maxBytes: number }

type ReadFileResult = {
    content: string
    encoding?: ReadEncoding | 'base64'
    content_base64?: string
    size: number
    total_size: number
    read_offset: number
    requested_offset?: number
    read_bytes: number
    read_end?: number
    next_offset?: number
    remaining_bytes?: number
    sample_kind: ReadFileSampleKind
    truncated: boolean
    line_start?: number
    line_end?: number
    eof?: boolean
    byte_limit_reached?: boolean
    final_line_terminated?: boolean
}

function normalizeReadFileOptions(options?: number | ReadFileOptions): NormalizedReadFileOptions {
    if (typeof options === 'number') {
        return { maxBytes: options }
    }
    return { ...options, maxBytes: options?.maxBytes ?? DEFAULT_READ_FILE_MAX_BYTES }
}

function parseLineRange(lineRange: string): { start: number; end: number } {
    const match = /^(?<start>\d+)(?:-(?<end>\d+))?$/.exec(lineRange.trim())
    if (!match?.groups) {
        throw new Error('lineRange 必须使用 "start-end" 或 "start" 格式，例如 "120-180"')
    }
    const start = Number(match.groups.start)
    const end = match.groups.end ? Number(match.groups.end) : start
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 1 || end < start) {
        throw new Error('lineRange 必须是从 1 开始且 end >= start 的行号范围')
    }
    return { start, end }
}

function validateReadFileOptions(options: NormalizedReadFileOptions): void {
    if (!Number.isSafeInteger(options.maxBytes) || options.maxBytes <= 0) {
        throw new Error('maxBytes 必须是正整数')
    }
    if (options.maxBytes > HARD_READ_FILE_MAX_BYTES) {
        throw new Error(`maxBytes 不能超过 ${HARD_READ_FILE_MAX_BYTES}，请使用 offset、tail 或 lineRange 分块读取`)
    }
    if (options.offset !== undefined && (!Number.isSafeInteger(options.offset) || options.offset < 0)) {
        throw new Error('offset 必须是非负整数')
    }
    const selectors = [options.offset !== undefined, options.tail === true, options.lineRange !== undefined].filter(
        Boolean
    )
    if (selectors.length > 1) {
        throw new Error('offset、tail、lineRange 只能同时指定一个')
    }
    if (options.lineRange !== undefined) {
        parseLineRange(options.lineRange)
    }
    if (
        !options.binary &&
        (options.encoding === 'utf16le' || options.encoding === 'utf16be') &&
        options.offset !== undefined &&
        options.offset % 2 !== 0
    ) {
        throw invalidReadOffset(options.encoding, options.offset)
    }
    if (!options.binary && options.encoding === 'gbk' && (options.offset !== undefined || options.tail)) {
        throw new Error('GBK byte offsets cannot prove character boundaries; use lineRange or binary=true')
    }
}

function invalidReadOffset(encoding: Exclude<ReadEncoding, 'auto' | 'gbk'>, offset: number): Error {
    const label = encoding === 'utf8' ? 'UTF-8' : 'UTF-16'
    return Object.assign(
        new Error(`offset must point to a ${label} character boundary; use the previous next_offset or binary=true`),
        { details: { code: 'invalid_text_offset', encoding, offset } }
    )
}

function emptyReadResult(
    totalSize: number,
    sampleKind: ReadFileSampleKind,
    readOffset: number = 0,
    binary: boolean = false
): ReadFileResult {
    return {
        content: '',
        content_base64: binary ? '' : undefined,
        encoding: binary ? 'base64' : undefined,
        size: totalSize,
        total_size: totalSize,
        read_offset: readOffset,
        read_bytes: 0,
        remaining_bytes: Math.max(0, totalSize - readOffset),
        sample_kind: sampleKind,
        truncated: readOffset < totalSize,
    }
}

function detectReadEncoding(firstBytes: Buffer, requested: ReadEncoding): Exclude<ReadEncoding, 'auto'> {
    if (requested !== 'auto') {
        return requested
    }
    if (firstBytes[0] === 0xff && firstBytes[1] === 0xfe) {
        return 'utf16le'
    }
    if (firstBytes[0] === 0xfe && firstBytes[1] === 0xff) {
        return 'utf16be'
    }
    return 'utf8'
}

function decodeReadBuffer(
    bytes: Buffer,
    encoding: Exclude<ReadEncoding, 'auto'>,
    binary: boolean,
    budgetTruncated: boolean,
    atFileStart: boolean
): { content: string; content_base64?: string; read_bytes: number } {
    if (binary) {
        return { content: bytes.toString('base64'), content_base64: bytes.toString('base64'), read_bytes: bytes.length }
    }
    const label =
        encoding === 'utf8' ? 'utf-8' : encoding === 'gbk' ? 'gbk' : encoding === 'utf16le' ? 'utf-16le' : 'utf-16be'
    const invalid = (): Error =>
        Object.assign(
            new Error(`Invalid ${label.toUpperCase()} text; specify the file's encoding or read with binary=true`),
            { details: { code: 'invalid_text_encoding', encoding } }
        )
    const decoderOptions = { fatal: true, ignoreBOM: !atFileStart }
    const decoder = new TextDecoder(label, decoderOptions)
    let content: string
    try {
        // Streaming validation rejects malformed complete characters before considering an incomplete suffix.
        content = decoder.decode(bytes, { stream: true })
    } catch {
        throw invalid()
    }
    try {
        content += decoder.decode()
        return { content, read_bytes: bytes.length }
    } catch {
        if (!budgetTruncated) {
            throw invalid()
        }
    }
    // Only a byte-budget boundary may leave up to three bytes of an incomplete character.
    for (let end = bytes.length - 1; end >= Math.max(0, bytes.length - 3); --end) {
        try {
            content = new TextDecoder(label, decoderOptions).decode(bytes.subarray(0, end))
        } catch {
            continue
        }
        if (end === 0 && bytes.length > 0) {
            throw new Error(`maxBytes is too small to read the next ${encoding} character`)
        }
        return { content, read_bytes: end }
    }
    throw invalid()
}

async function readLineRange(
    sftp: SFTPWrapper,
    remotePath: string,
    totalSize: number,
    maxBytes: number,
    lineRange: string,
    encoding: ReadEncoding,
    binary: boolean,
    timeout?: number
): Promise<ReadFileResult> {
    const { start, end } = parseLineRange(lineRange)
    let stream: ReturnType<SFTPWrapper['createReadStream']>
    try {
        stream = sftp.createReadStream(remotePath)
    } catch (error) {
        sftp.end()
        throw error
    }
    const chunks: Buffer[] = []
    let line = 1
    let lineStart: number | undefined
    let lineEnd: number | undefined
    let size = 0
    let consumed = 0
    let byteLimitReached = false
    let sawAfter = false
    let encodingDetected = encoding !== 'auto'
    let detected: Exclude<ReadEncoding, 'auto'> = encoding === 'auto' ? 'utf8' : encoding
    let pending = Buffer.alloc(0)
    try {
        await withSftpDeadline(
            sftp,
            (async () => {
                for await (const part of stream) {
                    const chunk = Buffer.from(part)
                    consumed += chunk.length
                    if (consumed > 1024 * 1024 * 1024) {
                        throw new Error('lineRange scan exceeded the 1 GiB input budget')
                    }
                    // Preserve a split UTF-16 code unit across SFTP chunks.
                    const data = Buffer.concat([pending, chunk])
                    if (!encodingDetected && data.length < 2) {
                        pending = data
                        continue
                    }
                    if (!encodingDetected) {
                        detected = detectReadEncoding(data, encoding)
                        encodingDetected = true
                    }
                    const width = detected.startsWith('utf16') ? 2 : 1
                    const bigEndian = detected === 'utf16be'
                    const available = data.length - (data.length % width)
                    let segmentStart = 0
                    for (let index = 0; index < available; index += width) {
                        const newline =
                            width === 1
                                ? data[index] === 10
                                : bigEndian
                                  ? data[index] === 0 && data[index + 1] === 10
                                  : data[index] === 10 && data[index + 1] === 0
                        if (!newline) {
                            continue
                        }
                        if (line >= start && line <= end) {
                            const length = index + width - segmentStart
                            const remaining = maxBytes - size
                            if (length > remaining) {
                                if (remaining > 0) {
                                    chunks.push(data.subarray(segmentStart, segmentStart + remaining))
                                    size += remaining
                                    lineStart ??= line
                                }
                                byteLimitReached = true
                                stream.destroy()
                                break
                            }
                            chunks.push(data.subarray(segmentStart, index + width))
                            size += length
                            lineStart ??= line
                        }
                        ++line
                        segmentStart = index + width
                        if (line > end) {
                            sawAfter = segmentStart < data.length || consumed < totalSize
                            break
                        }
                    }
                    if (byteLimitReached || line > end) {
                        break
                    }
                    if (line >= start && line <= end && available > segmentStart) {
                        const length = available - segmentStart
                        const remaining = maxBytes - size
                        const taken = Math.min(length, remaining)
                        if (taken > 0) {
                            chunks.push(data.subarray(segmentStart, segmentStart + taken))
                            size += taken
                            lineStart ??= line
                        }
                        if (taken < length) {
                            byteLimitReached = true
                            stream.destroy()
                            break
                        }
                    }
                    pending = data.subarray(available)
                }
                if (!byteLimitReached && line <= end && line >= start && pending.length > 0) {
                    const taken = Math.min(pending.length, maxBytes - size)
                    if (taken > 0) {
                        chunks.push(pending.subarray(0, taken))
                        lineStart ??= line
                    }
                    byteLimitReached = taken < pending.length
                }
            })(),
            timeout
        )
    } finally {
        stream.destroy()
        sftp.end()
    }
    const raw = Buffer.concat(chunks)
    const decoded = decodeReadBuffer(raw, detected, binary, byteLimitReached, lineStart === 1)
    if (decoded.read_bytes < raw.length) {
        byteLimitReached = true
    }
    // Metadata describes the decoded prefix, not the bytes scanned or discarded at the budget boundary.
    let finalLineTerminated = false
    if (decoded.read_bytes > 0 && lineStart !== undefined) {
        const width = detected.startsWith('utf16') ? 2 : 1
        let returnedLine = lineStart
        for (let index = 0; index < decoded.read_bytes; index += width) {
            lineEnd = returnedLine
            finalLineTerminated =
                width === 1
                    ? raw[index] === 10
                    : index + 1 < decoded.read_bytes &&
                      (detected === 'utf16be'
                          ? raw[index] === 0 && raw[index + 1] === 10
                          : raw[index] === 10 && raw[index + 1] === 0)
            if (finalLineTerminated) {
                ++returnedLine
            }
        }
    } else {
        lineStart = undefined
    }
    const eof = !byteLimitReached && !sawAfter
    return {
        content: decoded.content,
        content_base64: decoded.content_base64,
        encoding: binary ? 'base64' : detected,
        size: totalSize,
        total_size: totalSize,
        read_offset: 0,
        read_bytes: decoded.read_bytes,
        sample_kind: 'line_range',
        truncated: byteLimitReached || !eof,
        line_start: lineStart,
        line_end: lineEnd,
        eof,
        byte_limit_reached: byteLimitReached,
        final_line_terminated: lineEnd === undefined ? undefined : finalLineTerminated,
    }
}

function reportReadTimeout(failureStage: 'sftp_acquisition' | 'stat' | 'read') {
    return (error: unknown): never => {
        if (error instanceof SftpOperationTimeoutError) {
            error.details.failureStage = failureStage
        }
        throw error
    }
}

/**
 * 读取远程文件内容
 */
export async function readFile(
    alias: string,
    remotePath: string,
    options?: number | ReadFileOptions
): Promise<ReadFileResult> {
    const readOptions = normalizeReadFileOptions(options)
    validateReadFileOptions(readOptions)

    const sftp = await getSftpWithinDeadline(alias, readOptions.timeout).catch(reportReadTimeout('sftp_acquisition'))
    let stats: Stats
    try {
        stats = await sftpStat(sftp, remotePath, readOptions.timeout).catch(reportReadTimeout('stat'))
    } catch (error) {
        sftp.end()
        throw error
    }
    if ((stats.mode & S_IFMT) !== S_IFREG) {
        sftp.end()
        throw new Error(
            (stats.mode & S_IFMT) === S_IFDIR
                ? 'Target is a directory; use ssh_list_dir to read its entries'
                : 'Target is not a regular file'
        )
    }
    const actualSize = stats.size

    if (readOptions.lineRange) {
        return readLineRange(
            sftp,
            remotePath,
            actualSize,
            readOptions.maxBytes,
            readOptions.lineRange,
            readOptions.encoding ?? 'auto',
            readOptions.binary === true,
            readOptions.timeout
        ).catch(reportReadTimeout('read'))
    }

    if (actualSize === 0) {
        sftp.end()
        return emptyReadResult(
            0,
            readOptions.tail ? 'tail' : readOptions.offset !== undefined ? 'range' : 'full',
            0,
            readOptions.binary === true
        )
    }

    const requestedOffset = readOptions.tail
        ? Math.max(0, actualSize - readOptions.maxBytes)
        : Math.min(readOptions.offset ?? 0, actualSize)
    const readSize = Math.min(actualSize - requestedOffset, readOptions.maxBytes)
    const sampleKind: ReadFileSampleKind = readOptions.tail
        ? 'tail'
        : readOptions.offset !== undefined
          ? 'range'
          : actualSize <= readOptions.maxBytes
            ? 'full'
            : 'head'

    if (readSize === 0) {
        sftp.end()
        return emptyReadResult(actualSize, sampleKind, requestedOffset, readOptions.binary === true)
    }

    let encoding = readOptions.encoding ?? 'auto'
    // A one-byte first page cannot identify a UTF-16 BOM on its own.
    if (!readOptions.binary && encoding === 'auto' && (requestedOffset > 0 || (readSize < 2 && actualSize >= 2))) {
        try {
            const first = await withSftpDeadline(
                sftp,
                new Promise<Buffer>((resolve, reject) => {
                    const stream = sftp.createReadStream(remotePath, { start: 0, end: 1 })
                    const chunks: Buffer[] = []
                    stream.on('data', (chunk: Buffer) => chunks.push(chunk))
                    stream.once('error', reject)
                    stream.once('end', () => resolve(Buffer.concat(chunks)))
                }),
                readOptions.timeout
            ).catch(reportReadTimeout('read'))
            encoding = detectReadEncoding(first, 'auto')
        } catch (error) {
            sftp.end()
            throw error
        }
    }
    return withSftpDeadline(
        sftp,
        new Promise<ReadFileResult>((resolve, reject) => {
            const chunks: Buffer[] = []
            let settled = false
            const finish = (error?: Error): void => {
                if (settled) {
                    return
                }
                settled = true
                sftp.end()
                if (error) {
                    reject(error)
                    return
                }

                try {
                    const buffer = Buffer.concat(chunks)
                    const detected = detectReadEncoding(buffer, encoding)
                    let contentStart = 0
                    if (!readOptions.binary && requestedOffset > 0) {
                        if (detected === 'utf8') {
                            while (contentStart < buffer.length && isUtf8ContinuationByte(buffer[contentStart])) {
                                if (!readOptions.tail) {
                                    throw invalidReadOffset(detected, requestedOffset)
                                }
                                ++contentStart
                            }
                        } else if (detected === 'utf16le' || detected === 'utf16be') {
                            contentStart = requestedOffset % 2
                            if (!readOptions.tail && contentStart !== 0) {
                                throw invalidReadOffset(detected, requestedOffset)
                            }
                            if (contentStart + 2 <= buffer.length) {
                                const firstUnit =
                                    detected === 'utf16be'
                                        ? buffer.readUInt16BE(contentStart)
                                        : buffer.readUInt16LE(contentStart)
                                if (firstUnit >= 0xdc00 && firstUnit < 0xe000) {
                                    if (!readOptions.tail) {
                                        throw invalidReadOffset(detected, requestedOffset)
                                    }
                                    contentStart += 2
                                }
                            }
                        }
                    }
                    if (!readOptions.binary && buffer.length > 0 && contentStart >= buffer.length) {
                        reject(new Error(`maxBytes is too small to read a complete ${detected} tail character`))
                        return
                    }
                    const decoded = decodeReadBuffer(
                        buffer.subarray(contentStart),
                        detected,
                        readOptions.binary === true,
                        requestedOffset + buffer.length < actualSize,
                        requestedOffset + contentStart === 0
                    )
                    const contentBuffer = buffer.subarray(contentStart, contentStart + decoded.read_bytes)
                    const actualReadOffset = requestedOffset + contentStart
                    const nextOffset = actualReadOffset + contentBuffer.length
                    const remainingBytes = Math.max(0, actualSize - nextOffset)
                    resolve({
                        content: decoded.content,
                        content_base64: decoded.content_base64,
                        encoding: readOptions.binary ? 'base64' : detected,
                        size: actualSize,
                        total_size: actualSize,
                        read_offset: actualReadOffset,
                        requested_offset: requestedOffset,
                        read_bytes: contentBuffer.length,
                        read_end: nextOffset,
                        next_offset: nextOffset,
                        remaining_bytes: remainingBytes,
                        sample_kind: sampleKind,
                        truncated: actualReadOffset > 0 || remainingBytes > 0,
                    })
                } catch (processingError) {
                    reject(processingError)
                }
            }

            let readStream: ReturnType<SFTPWrapper['createReadStream']>
            try {
                readStream = sftp.createReadStream(remotePath, {
                    start: requestedOffset,
                    end: requestedOffset + readSize - 1,
                })
            } catch (error) {
                sftp.end()
                reject(error)
                return
            }

            readStream.on('data', (chunk: Buffer) => {
                chunks.push(chunk)
            })
            readStream.once('end', () => finish())
            readStream.once('error', (error: Error) => finish(error))
        }),
        readOptions.timeout
    ).catch(reportReadTimeout('read'))
}

export async function createEmptyRemoteFile(
    alias: string,
    remotePath: string,
    timeout?: number,
    signal?: AbortSignal
): Promise<void> {
    const deadline = timeout === undefined ? undefined : Date.now() + timeout
    const sftp = await getSftpWithinDeadline(alias, remainingSftpTimeout(deadline, signal), signal)
    const state = new SftpWriteState(remotePath)
    try {
        await withSftpDeadline(
            sftp,
            new Promise<void>((resolve, reject) => {
                throwIfAborted(signal)
                const stream = state.track(sftp, signal).createWriteStream(remotePath, { flags: 'wx', mode: 0o600 })
                stream.once('error', reject)
                stream.once('close', resolve)
                stream.end()
            }),
            remainingSftpTimeout(deadline, signal),
            signal
        )
    } catch (error) {
        throw new UploadFileError(error instanceof Error ? error.message : String(error), state.remoteCreated, {
            cause: error,
            details: state.outcome(error),
        })
    } finally {
        sftp.end()
    }
}

export async function prepareWindowsRemotePrivateFile(
    alias: string,
    remotePath: string,
    timeout?: number,
    shellPath: string = remotePath,
    signal?: AbortSignal
): Promise<void> {
    const deadline = timeout === undefined ? undefined : Date.now() + timeout
    const assertCurrent = bindRemoteSession(alias)
    const cleanup = bindRemoteFileCleanup(alias, remotePath)
    let created = false
    try {
        await createEmptyRemoteFile(alias, remotePath, remainingSftpTimeout(deadline, signal), signal)
        created = true
        assertCurrent()
        const acl = await sessionManager.execWindowsControl(alias, windowsAclScript(shellPath, true), {
            timeout: remainingSftpTimeout(deadline, signal),
            signal,
            maxOutputSize: 4096,
        })
        throwIfAborted(signal)
        assertCurrent()
        if (!acl.success || acl.stdout.trim() !== 'usable') {
            // noinspection ExceptionCaughtLocallyJS — 保留传输失败阶段及所属资源清理
            throw new Error('privacy_not_enforced_on_windows: remote temporary file ACL was not verified')
        }
    } catch (error) {
        if (!created && !(error instanceof UploadFileError && error.remoteCreated)) {
            throw error
        }
        try {
            await cleanup(Math.min(timeout ?? 30_000, 30_000))
        } catch (cleanupError) {
            throw Object.assign(
                new AggregateError(
                    [error, cleanupError],
                    'privacy_not_enforced_on_windows: temporary file preparation failed and cleanup failed: ' +
                        `${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}`,
                    { cause: cleanupError }
                ),
                { details: { operationStatus: 'failed', retryable: false, ...sftpOperationOutcome(error) } }
            )
        }
        throw error
    }
}

/**
 * 写入远程文件
 */
export async function writeFile(
    alias: string,
    remotePath: string,
    content: string,
    append: boolean = false,
    timeout?: number,
    signal?: AbortSignal,
    mode?: number
): Promise<{ success: boolean; size: number; mode?: number; permissions?: string }> {
    if (mode !== undefined) {
        if (!Number.isInteger(mode) || mode < 0 || mode > FILE_CREATE_MODE_MASK || append) {
            throw new Error('mode must be between 0000 and 0777 and requires a new file (append=false)')
        }
        if (sessionManager.getRemotePlatform(alias) === 'windows') {
            throw new Error('mode requires a POSIX remote platform')
        }
    }
    const state = new SftpWriteState(remotePath)
    const deadline = mode === undefined || timeout === undefined ? undefined : Date.now() + timeout
    const remaining = (): number | undefined => remainingSftpTimeout(deadline, signal) ?? timeout
    const sftp = await getSftpWithinDeadline(alias, timeout, signal).catch((error: unknown) => {
        throw new UploadFileError(error instanceof Error ? error.message : String(error), false, {
            cause: error,
            details: state.outcome(error),
        })
    })
    const contentBuffer = Buffer.from(content, 'utf-8')
    let writeStream: ReturnType<SFTPWrapper['createWriteStream']> | undefined
    let actualMode: number | undefined
    let permissions: string | undefined
    try {
        const tracked = state.track(sftp, signal)
        let handle: Buffer | undefined
        if (mode !== undefined) {
            const openTimeout = remaining()
            handle = await withSftpDeadline(
                sftp,
                new Promise<Buffer>((resolve, reject) => {
                    tracked.open(remotePath, 'wx', mode, (error, handle) => (error ? reject(error) : resolve(handle)))
                }),
                openTimeout,
                signal
            )
            const statTimeout = remaining()
            const stats = await withSftpDeadline(
                sftp,
                new Promise<Stats>((resolve, reject) => {
                    sftp.fstat(handle!, (error, stats) => (error ? reject(error) : resolve(stats)))
                }),
                statTimeout,
                signal
            )
            actualMode = extractFileMode(stats.mode)
            permissions = formatFilePermissions(stats.mode)
            if ((stats.mode & S_IFMT) !== S_IFREG || actualMode !== mode) {
                throw new Error('New file mode does not match the request; no content was sent')
            }
        }
        const writeTimeout = remaining()
        // Reuse the verified handle so ssh2 does not reopen the path or apply a path-based chmod.
        writeStream = tracked.createWriteStream(remotePath, handle ? { handle } : { flags: append ? 'a' : 'w' })
        const result = await withSftpDeadline(
            sftp,
            pipeWithProgress(
                Readable.from([contentBuffer]),
                writeStream,
                sftp,
                contentBuffer.length,
                undefined,
                true,
                signal
            ),
            writeTimeout,
            signal
        )
        return mode === undefined ? result : { ...result, mode: actualMode, permissions }
    } catch (error) {
        if (!writeStream) {
            sftp.end()
        }
        const modeVerificationFailed = mode !== undefined && state.remoteCreated && !writeStream
        throw new UploadFileError(error instanceof Error ? error.message : String(error), state.remoteCreated, {
            cause: error,
            details: {
                ...state.outcome(error),
                ...(modeVerificationFailed
                    ? { failureStage: 'mode_verification', remoteCreated: true, expectedMode: mode, mode: actualMode }
                    : {}),
            },
        })
    }
}

function validateSftpEntryName(filename: string): void {
    if (
        filename.length === 0 ||
        filename === '.' ||
        filename === '..' ||
        filename.includes('\0') ||
        filename.includes('/') ||
        filename.includes('\\')
    ) {
        throw new Error('SFTP directory listing returned an unsafe entry name')
    }
}

/**
 * 列出目录内容
 */
export async function listDir(
    alias: string,
    remotePath: string,
    showHidden: boolean = false,
    sharedSftp?: SFTPWrapper,
    timeout?: number,
    style: 'posix' | 'win32' | 'sftp-posix' = 'posix',
    signal?: AbortSignal
): Promise<FileInfo[]> {
    throwIfAborted(signal)
    const sftp = sharedSftp ?? (await getSftpWithinDeadline(alias, timeout, signal))
    const closeWhenDone = !sharedSftp

    return withSftpDeadline(
        sftp,
        new Promise((resolve, reject) => {
            throwIfAborted(signal)
            sftp.readdir(remotePath, (err, list) => {
                if (err) {
                    if (closeWhenDone) {
                        sftp.end()
                    }
                    reject(err)
                    return
                }

                try {
                    for (const item of list) {
                        validateSftpEntryName(item.filename)
                    }
                } catch (error) {
                    if (closeWhenDone) {
                        sftp.end()
                    }
                    reject(error)
                    return
                }

                const files: FileInfo[] = list
                    .filter((item) => showHidden || !item.filename.startsWith('.'))
                    .map((item) => ({
                        name: item.filename,
                        path: remoteJoin(style, remotePath, item.filename),
                        size: item.attrs.size,
                        isDirectory: (item.attrs.mode & S_IFMT) === S_IFDIR,
                        isFile: (item.attrs.mode & S_IFMT) === S_IFREG,
                        isSymlink: (item.attrs.mode & S_IFMT) === S_IFLNK,
                        mode: extractFileMode(item.attrs.mode),
                        permissions: formatFilePermissions(item.attrs.mode),
                        owner: item.attrs.uid,
                        group: item.attrs.gid,
                        mtime: new Date(item.attrs.mtime * 1000),
                        atime: new Date(item.attrs.atime * 1000),
                    }))
                    .sort((a, b) => {
                        // 目录在前
                        if (a.isDirectory !== b.isDirectory) {
                            return a.isDirectory ? -1 : 1
                        }
                        return a.name.localeCompare(b.name)
                    })

                if (closeWhenDone) {
                    sftp.end()
                }
                resolve(files)
            })
        }),
        timeout,
        signal
    )
}

/**
 * 获取文件信息
 */
export async function getFileInfo(
    alias: string,
    remotePath: string,
    timeout?: number,
    style: 'posix' | 'win32' | 'sftp-posix' = 'posix',
    signal?: AbortSignal
): Promise<FileInfo> {
    const deadline = timeout === undefined ? undefined : Date.now() + timeout
    const connection = sessionManager.getOpenSshConnection(alias)
    let stats: Pick<Stats, 'mode' | 'size' | 'uid' | 'gid' | 'mtime' | 'atime'>
    if (connection) {
        stats = await connection.stat(remotePath, remainingSftpTimeout(deadline, signal) ?? 600_000, true, signal)
    } else {
        const sftp = await getSftpWithinDeadline(alias, remainingSftpTimeout(deadline, signal), signal)
        try {
            stats = await sftpStat(sftp, remotePath, remainingSftpTimeout(deadline, signal), signal)
        } finally {
            sftp.end()
        }
    }
    return {
        name: remotePathModule(style).basename(remotePath),
        path: remotePath,
        size: stats.size,
        isDirectory: (stats.mode & S_IFMT) === S_IFDIR,
        isFile: (stats.mode & S_IFMT) === S_IFREG,
        isSymlink: (stats.mode & S_IFMT) === S_IFLNK,
        mode: extractFileMode(stats.mode),
        permissions: formatFilePermissions(stats.mode),
        owner: stats.uid,
        group: stats.gid,
        mtime: new Date(stats.mtime * 1000),
        atime: new Date(stats.atime * 1000),
    }
}

async function sftpMkdir(
    sftp: SFTPWrapper,
    remotePath: string,
    timeout?: number,
    signal?: AbortSignal,
    onDispatch?: () => void
): Promise<void> {
    throwIfAborted(signal)
    let dispatched = false
    let reply: { error?: Error | null } | undefined
    const request = new Promise<void>((resolve, reject) => {
        sftp.mkdir(remotePath, (error) => {
            if (!error || isConfirmedSftpStatusError(error)) {
                reply = { error }
            }
            if (error) {
                reject(error)
            } else {
                resolve()
            }
        })
        dispatched = true
        onDispatch?.()
    })
    try {
        await withSftpDeadline(sftp, request, timeout, signal)
    } catch (error) {
        if (reply) {
            if (reply.error) {
                throw reply.error
            }
            return
        }
        if (!dispatched) {
            throw error
        }
        throw Object.assign(new Error(error instanceof Error ? error.message : String(error), { cause: error }), {
            details: {
                retryable: false,
                ...sftpOperationOutcome(error),
                operationStatus: 'unknown',
                failureStage: 'mkdir',
                mkdirPath: remotePath,
            },
        })
    }
}

async function sftpDirectoryExists(
    sftp: SFTPWrapper,
    remotePath: string,
    deadline?: number,
    signal?: AbortSignal
): Promise<boolean> {
    let mode: number
    try {
        mode = (await sftpStat(sftp, remotePath, remainingSftpTimeout(deadline, signal), signal)).mode
    } catch (error) {
        if (isSftpMissingError(error)) {
            return false
        }
        throw error
    }
    if ((mode & S_IFMT) !== S_IFDIR) {
        throw new Error(`Remote path exists and is not a directory: ${remotePath}`)
    }
    return true
}

async function ensureSftpDirectory(
    sftp: SFTPWrapper,
    remotePath: string,
    deadline?: number,
    style: 'posix' | 'win32' | 'sftp-posix' = 'posix',
    signal?: AbortSignal,
    onDispatch?: () => void
): Promise<void> {
    remainingSftpTimeout(deadline, signal)
    const normalizedPath = remoteNormalize(style, remotePath)
    if (normalizedPath === '/' || normalizedPath === '.') {
        return
    }
    if (await sftpDirectoryExists(sftp, normalizedPath, deadline, signal)) {
        return
    }

    const parent = remoteDirname(style, normalizedPath)
    if (style === 'sftp-posix' && /^\/\/[^/]+\/[^/]+\/?$/.test(normalizedPath) && parent !== normalizedPath) {
        throw new Error('SFTP UNC share root does not exist; refusing to create a network host path')
    }
    if (parent !== normalizedPath) {
        await ensureSftpDirectory(sftp, parent, deadline, style, signal, onDispatch)
    }
    try {
        await sftpMkdir(sftp, normalizedPath, remainingSftpTimeout(deadline, signal), signal, onDispatch)
    } catch (error) {
        if (sftpOperationOutcome(error).operationStatus === 'unknown') {
            throw error
        }
        try {
            const stats = await sftpStat(sftp, normalizedPath, remainingSftpTimeout(deadline, signal), signal)
            if ((stats.mode & S_IFMT) === S_IFDIR) {
                return
            }
        } catch {
            // 保留原 mkdir 错误
        }
        throw error
    }
}

/**
 * 创建目录
 */
export async function mkdir(
    alias: string,
    remotePath: string,
    recursive: boolean = false,
    sharedSftp?: SFTPWrapper,
    timeout?: number,
    style: 'posix' | 'win32' | 'sftp-posix' = 'posix',
    signal?: AbortSignal,
    onDispatch?: () => void
): Promise<boolean> {
    const deadline = timeout === undefined ? undefined : Date.now() + timeout
    const sftp = sharedSftp ?? (await getSftpWithinDeadline(alias, remainingSftpTimeout(deadline, signal), signal))
    const mkdirDeadline = deadline ?? Date.now() + DEFAULT_SFTP_OPERATION_TIMEOUT_MS
    try {
        if (recursive) {
            await ensureSftpDirectory(sftp, remotePath, mkdirDeadline, style, signal, onDispatch)
        } else {
            await sftpMkdir(sftp, remotePath, remainingSftpTimeout(mkdirDeadline, signal), signal, onDispatch)
        }
        return true
    } finally {
        if (!sharedSftp) {
            sftp.end()
        }
    }
}

/**
 * 检查远程是否安装 rsync
 */
export async function checkRsync(
    alias: string,
    timeout: number = 10_000,
    executable: string = 'rsync',
    shell: 'posix' | 'cmd' | 'powershell' = 'posix',
    signal?: AbortSignal
): Promise<RsyncProbeResult> {
    throwIfAborted(signal)
    const generation = getRsyncGeneration(alias)
    const cacheKey = `${alias}\0${shell}\0${executable}`
    const cached = rsyncCache.get(cacheKey)
    if (cached !== undefined && cached.expiresAt > Date.now()) {
        return cached.value
    }

    const startedAt = Date.now()
    try {
        if (/[\r\n\0]/.test(executable)) {
            // noinspection ExceptionCaughtLocallyJS — 保留传输失败阶段及所属资源清理
            throw new Error('Invalid rsync executable path')
        }
        const probeCommand =
            shell === 'posix'
                ? executable === 'rsync'
                    ? 'command -v rsync'
                    : `test -x ${escapeShellArg(executable)} && printf '%s\\n' ${escapeShellArg(executable)}`
                : shell === 'powershell'
                  ? `(Get-Command -ErrorAction Stop -Name '${executable.replace(/'/g, "''")}').Source`
                  : /[\\/:]/.test(executable)
                    ? encodedPowershell(
                          `$file = Get-Item -LiteralPath '${executable.replace(/'/g, "''")}' -ErrorAction Stop; ` +
                              'if ($file.PSIsContainer) { exit 1 }; $file.FullName'
                      )
                    : `where.exe "${executable.replace(/"/g, '""')}"`
        const result = await sessionManager.exec(alias, probeCommand, {
            timeout,
            signal,
            useLoginUser: true,
            maxOutputSize: 4096,
        })
        throwIfAborted(signal)
        const duration = Date.now() - startedAt
        if (!isCurrentRsyncGeneration(alias, generation)) {
            return {
                available: false,
                status: 'error',
                duration,
                retryable: true,
                error: `SSH session '${alias}' changed during rsync probe`,
            }
        }
        if (result.failureKind === 'timeout' || result.timedOut || duration >= timeout) {
            return {
                available: false,
                status: 'timeout',
                duration,
                retryable: true,
                exitCode: result.exitCode,
                failureKind: result.failureKind,
                error: result.stderr.trim() || result.stdout.trim() || `rsync probe timed out after ${timeout}ms`,
            }
        }
        if (result.success && result.exitCode === 0 && result.stdout.trim().length > 0) {
            const probe: RsyncProbeResult = {
                available: true,
                status: 'available',
                duration,
                retryable: false,
                exitCode: result.exitCode,
            }
            rsyncCache.set(cacheKey, { value: probe, expiresAt: Date.now() + RSYNC_CACHE_TTL_MS })
            return probe
        }
        if (result.failureKind === 'ssh_transport') {
            return {
                available: false,
                status: 'error',
                duration,
                retryable: true,
                exitCode: result.exitCode,
                failureKind: result.failureKind,
                error: result.stderr.trim() || result.stdout.trim() || 'SSH transport failed during rsync probe',
            }
        }
        if (result.exitCode === 1 && result.stderr.trim().length === 0) {
            const probe: RsyncProbeResult = {
                available: false,
                status: 'unavailable',
                duration,
                retryable: false,
                exitCode: result.exitCode,
            }
            rsyncCache.set(cacheKey, { value: probe, expiresAt: Date.now() + RSYNC_CACHE_TTL_MS })
            return probe
        }
        return {
            available: false,
            status: 'error',
            duration,
            retryable: result.failureKind !== 'remote_command',
            exitCode: result.exitCode,
            failureKind: result.failureKind,
            error:
                result.stderr.trim() ||
                result.stdout.trim() ||
                'rsync probe failed with exit code ' + `${result.exitCode}`,
        }
    } catch (error) {
        throwIfAborted(signal)
        const duration = Date.now() - startedAt
        const details = (error as { details?: { timedOut?: boolean } } | undefined)?.details
        return {
            available: false,
            status: duration >= timeout || details?.timedOut === true ? 'timeout' : 'error',
            duration,
            retryable: true,
            error: error instanceof Error ? error.message : String(error),
        }
    }
}

type SyncOptions = {
    delete?: boolean
    dryRun?: boolean
    preserveOwnerGroup?: boolean
    exclude?: string[]
    recursive?: boolean
    followSymlinks?: boolean
    verifySha256?: boolean
    bandwidthLimitKiBps?: number
    throttle?: (bytes: number) => Promise<void>
    preflightTimeout?: number
    connectTimeout?: number
    operationTimeout?: number
    sourceIsDirectory?: boolean
    deadline?: number
    signal?: AbortSignal
    remotePathStyle?: 'posix' | 'win32' | 'sftp-posix'
    sessionSignal?: AbortSignal
    onProgress?: (progress: TransferProgress) => void
    onDispatch?: () => void
}

type SyncTimings = {
    capabilityPreflight: number
    operation?: number
    postTransferMetadata?: number
}

async function measureSyncPhase<T>(timings: SyncTimings, phase: keyof SyncTimings, work: () => Promise<T>): Promise<T> {
    const startedAt = Date.now()
    try {
        return await work()
    } finally {
        timings[phase] = (timings[phase] ?? 0) + (Date.now() - startedAt)
    }
}

function syncPreflightError(error: unknown, phaseDurations?: SyncResult['phaseDurations']): Error {
    return Object.assign(new Error(error instanceof Error ? error.message : String(error), { cause: error }), {
        details: {
            failureStage: 'preflight',
            ...sftpOperationOutcome(error),
            operationStatus: 'failed',
            ...(phaseDurations && {
                phaseDurations,
                phaseStatus: { capabilityPreflight: 'failed', connect: 'not_applicable', operation: 'failed' },
            }),
        },
    })
}

function openSshRsyncPreflightTimeout(timeout: number, startedAt: number, capabilityStartedAt: number): Error {
    const endedAt = Date.now()
    return syncPreflightError(
        new OpenSshError(`OpenSSH rsync capability preflight timed out after ${timeout}ms`, {
            code: 'openssh_timeout',
            backend: 'openssh',
            capability: 'rsync',
            operationStatus: 'failed',
            timedOut: true,
            timeout,
            retryable: true,
        }),
        {
            capabilityPreflight: endedAt - capabilityStartedAt,
            operation: 0,
            total: endedAt - startedAt,
        }
    )
}

async function readSyncDownloadSource(alias: string, remotePath: string, options: SyncOptions): Promise<FileInfo> {
    const { deadline, signal, remotePathStyle } = options
    try {
        return await getFileInfo(alias, remotePath, remainingSftpTimeout(deadline, signal), remotePathStyle, signal)
    } catch (error) {
        throw error instanceof SftpOperationTimeoutError ? syncPreflightError(error) : error
    }
}

function parseWindowsCaseSemantics(output: string, names: string[]): string[] | null {
    if (output.trim() === 'distinct') {
        return null
    }
    const semantics = JSON.parse(output)
    if (
        typeof semantics?.caseSensitive !== 'boolean' ||
        !Object.hasOwn(semantics, 'collision') ||
        (semantics.collision !== null &&
            (!Array.isArray(semantics.collision) ||
                semantics.collision.length !== 2 ||
                semantics.collision[0] === semantics.collision[1] ||
                !semantics.collision.every((name: unknown) => typeof name === 'string' && names.includes(name)))) ||
        (semantics.caseSensitive && semantics.collision !== null)
    ) {
        throw new Error('Windows case semantics query returned incomplete fields')
    }
    return semantics.collision
}

async function verifyWindowsDownloadNames(
    localPath: string,
    remoteNames: string[],
    deadline?: number,
    signal?: AbortSignal
): Promise<void> {
    try {
        const nameDeadline = Math.min(deadline ?? Infinity, Date.now() + 10_000)
        const readTimeout = remainingSftpTimeout(nameDeadline, signal)
        const existing = await withSftpOperationTimeout(
            fs.promises.readdir(localPath).catch((error: unknown) => {
                if (isLocalMissingError(error)) {
                    return []
                }
                throw error
            }),
            readTimeout,
            undefined,
            signal
        )
        remainingSftpTimeout(nameDeadline, signal)
        const names = [...new Set([...existing, ...remoteNames])]
        if (names.length < 2) {
            return
        }
        let parent = path.resolve(localPath)
        while (!fs.existsSync(parent)) {
            const ancestor = path.dirname(parent)
            if (ancestor === parent) {
                throw new Error(`No existing local ancestor for ${localPath}`)
            }
            parent = ancestor
        }
        const script = encodedPowershell(windowsCaseSemanticsScript(parent)).split(' ').at(-1)!
        const timeout = remainingSftpTimeout(nameDeadline, signal)!
        const result = await runLocalProcess(
            'powershell.exe',
            ['-NoProfile', '-NonInteractive', '-EncodedCommand', script],
            timeout,
            getWindowsPowerShellEnv(),
            undefined,
            undefined,
            signal,
            { killTree: false, input: `${Buffer.from(JSON.stringify(names)).toString('base64')}\n` }
        )
        remainingSftpTimeout(nameDeadline, signal)
        if (result.timedOut) {
            throw new SftpOperationTimeoutError(timeout)
        }
        if (
            result.error ||
            result.status !== 0 ||
            Buffer.byteLength(result.stdout) > 16_384 ||
            Buffer.byteLength(result.stderr) > 16_384
        ) {
            throw new Error('Windows directory case query failed')
        }
        const collision = parseWindowsCaseSemantics(result.stdout, names)
        if (collision) {
            throw new Error(`Windows local filename collision at ${localPath}: ${collision.join(' / ')}`)
        }
    } catch (error) {
        throwIfAborted(signal)
        throw new Error(
            `case_semantics_unverified: ${localPath}: ${error instanceof Error ? error.message : String(error)}`,
            { cause: error }
        )
    }
}

async function verifyWindowsUploadNames(
    alias: string,
    localPath: string,
    remotePath: string,
    options: SyncOptions,
    deadline: number
): Promise<void> {
    const candidates: { parent: string; names: string[] }[] = []
    const style = options.remotePathStyle ?? sessionManager.getRemotePathStyle(alias)
    await uploadDirectory(
        alias,
        localPath,
        remotePath,
        options.exclude,
        undefined,
        options.followSymlinks === true,
        { files: 0, directories: 0, bytes: 0 },
        0,
        options.signal,
        '',
        style,
        (parent, names) => {
            if (names.length < 2) {
                return
            }
            // ASCII folding only screens candidates. Windows performs the authoritative comparison.
            // Any Unicode name requires remote comparison against every sibling, including ASCII names.
            const hasUnicode = names.some((name) => [...name].some((char) => char.charCodeAt(0) > 0x7f))
            if (hasUnicode || new Set(names.map((name) => name.toLowerCase())).size !== names.length) {
                candidates.push({ parent, names })
            }
        },
        undefined,
        deadline
    )
    for (const { parent, names } of candidates) {
        let collision: string[] | null
        try {
            const timeout = remainingSftpTimeout(deadline, options.signal)!
            const result = await sessionManager.execWindowsControl(
                alias,
                windowsCaseSemanticsScript(remoteShellPath(parent, style)),
                {
                    timeout,
                    signal: options.signal,
                    maxOutputSize: 65_536,
                    stdin: Buffer.from(JSON.stringify(names)).toString('base64'),
                }
            )
            throwIfAborted(options.signal)
            if (result.timedOut || Date.now() >= deadline) {
                throw new SftpOperationTimeoutError(timeout)
            }
            if (!result.success || result.exitCode !== 0 || result.stdoutTruncated || result.stderrTruncated) {
                // noinspection ExceptionCaughtLocallyJS — 保留传输失败阶段及所属资源清理
                throw new Error(result.stderr || 'Windows case semantics query failed or returned truncated output')
            }
            collision = parseWindowsCaseSemantics(result.stdout, names)
        } catch (error) {
            throwIfAborted(options.signal)
            throw new Error(
                `case_semantics_unverified: ${parent}: ${error instanceof Error ? error.message : String(error)}`,
                { cause: error }
            )
        }
        if (collision) {
            throw new Error(`windows_filename_collision: ${parent}: ${collision.join(' / ')}`)
        }
    }
}

/**
 * 智能文件同步（根据连接能力选择 rsync 或 SFTP）
 *
 * @param alias SSH 连接别名
 * @param localPath 本地路径
 * @param remotePath 远程路径
 * @param direction 同步方向：'upload' 或 'download'
 * @param options 同步选项
 */
export function syncFiles(
    alias: string,
    localPath: string,
    remotePath: string,
    direction: 'upload' | 'download',
    options: SyncOptions = {}
): Promise<SyncResult> {
    const run = (sessionSignal: AbortSignal) =>
        syncFilesOnSession(alias, localPath, remotePath, direction, {
            ...options,
            signal: options.signal ? AbortSignal.any([options.signal, sessionSignal]) : sessionSignal,
        })
    return options.sessionSignal ? run(options.sessionSignal) : sessionManager.withFileTransfer(alias, run)
}

async function syncFilesOnSession(
    alias: string,
    localPath: string,
    remotePath: string,
    direction: 'upload' | 'download',
    options: SyncOptions
): Promise<SyncResult> {
    const startedAt = Date.now()
    if (
        options.bandwidthLimitKiBps !== undefined &&
        (!Number.isSafeInteger(options.bandwidthLimitKiBps) || options.bandwidthLimitKiBps <= 0)
    ) {
        throw new Error('bandwidthLimitKiBps must be a positive safe integer in KiB/s')
    }
    options = {
        ...options,
        followSymlinks: direction === 'upload' && options.followSymlinks === true,
        deadline: options.deadline ?? startedAt + (options.operationTimeout ?? 600_000),
    }
    remainingSftpTimeout(options.deadline, options.signal)
    localPath = expandTilde(localPath)
    validateLocalPathAgainstAllowList(localPath)
    if (remotePath === '~' || remotePath.startsWith('~/')) {
        throw new Error('remotePath must be absolute or relative to the SSH working directory; ~ ' + 'is not supported')
    }

    let sourceIsDirectory: boolean
    if (direction === 'upload') {
        const source = validateSyncUploadSource(localPath, options.followSymlinks === true)
        localPath = source.expandedPath
        sourceIsDirectory = source.stats.isDirectory()
    } else {
        sourceIsDirectory = (await readSyncDownloadSource(alias, remotePath, options)).isDirectory
    }
    if (sourceIsDirectory && options.recursive === false) {
        throw new Error(
            'recursive=false is not supported for directory sources; use a file ' + 'source or enable recursion'
        )
    }

    const capabilityStartedAt = Date.now()
    const preflightDeadline = Math.min(capabilityStartedAt + (options.preflightTimeout ?? 10_000), options.deadline!)
    const rsyncGeneration = getRsyncGeneration(alias)
    if (direction === 'upload' && sourceIsDirectory && sessionManager.getRemotePlatform(alias) === 'windows') {
        try {
            await verifyWindowsUploadNames(alias, localPath, remotePath, options, preflightDeadline)
            remainingSftpTimeout(preflightDeadline, options.signal)
            assertCurrentRsyncGeneration(alias, rsyncGeneration)
        } catch (error) {
            const endedAt = Date.now()
            throw syncPreflightError(error, {
                capabilityPreflight: endedAt - capabilityStartedAt,
                operation: 0,
                total: endedAt - startedAt,
            })
        }
    }
    const capability = await sessionManager.getExternalTransferCapability(alias, preflightDeadline, options.signal)
    let probeBudget = Math.max(0, preflightDeadline - capabilityStartedAt)
    let rsyncProbe: RsyncProbeResult
    try {
        remainingSftpTimeout(options.deadline, options.signal)
        assertCurrentRsyncGeneration(alias, rsyncGeneration)
        const connection = sessionManager.getOpenSshConnection(alias)
        if (connection) {
            probeBudget = remainingSftpTimeout(preflightDeadline, options.signal)!
            await connection.capture(
                'command -v find stat head realpath >/dev/null && find --version ' +
                    '>/dev/null && stat --version >/dev/null && head --version >/dev/null && ' +
                    'realpath --version >/dev/null',
                probeBudget,
                4096,
                options.signal
            )
        }
        const remainingProbeBudget = preflightDeadline - Date.now()
        if (capability.rsyncEligible && remainingProbeBudget > 0) {
            probeBudget = remainingProbeBudget
            rsyncProbe = await checkRsync(
                alias,
                probeBudget,
                capability.rsyncExecutable,
                capability.commandShell,
                options.signal
            )
        } else {
            const preflightTimedOut =
                capability.rsyncEligible || capability.decisionReason === 'rsync_preflight_timeout'
            rsyncProbe = {
                available: false,
                status: preflightTimedOut ? 'timeout' : 'skipped',
                duration: 0,
                retryable: preflightTimedOut,
                reason: preflightTimedOut ? 'rsync_preflight_timeout' : capability.decisionReason,
            }
        }
        remainingSftpTimeout(options.deadline, options.signal)
    } catch (error) {
        if (capability.backend === 'openssh' && typeof sftpOperationOutcome(error).timeout === 'number') {
            throw openSshRsyncPreflightTimeout(probeBudget, startedAt, capabilityStartedAt)
        }
        throw error
    }
    assertCurrentRsyncGeneration(alias, rsyncGeneration)
    const resolvedOptions: SyncOptions = {
        ...options,
        sourceIsDirectory,
        remotePathStyle: options.remotePathStyle ?? capability.remotePathStyle ?? 'posix',
    }
    const timings: SyncTimings = { capabilityPreflight: Date.now() - capabilityStartedAt }
    if (capability.backend === 'openssh' && !rsyncProbe.available) {
        if (rsyncProbe.status === 'timeout') {
            throw openSshRsyncPreflightTimeout(probeBudget, startedAt, capabilityStartedAt)
        }
        throw new OpenSshError('The OpenSSH master backend requires remote rsync; no SFTP fallback is available', {
            code: 'unsupported_backend',
            backend: 'openssh',
            capability: 'rsync',
            reason: rsyncProbe.reason ?? rsyncProbe.error,
            retryable: false,
        })
    }
    const selectedTransport = capability.rsyncEligible && rsyncProbe?.available ? 'rsync' : 'sftp'
    const decisionReason = !capability.rsyncEligible
        ? capability.decisionReason
        : rsyncProbe?.status === 'available'
          ? capability.decisionReason
          : rsyncProbe?.status === 'unavailable'
            ? 'remote_rsync_unavailable'
            : rsyncProbe?.status === 'timeout'
              ? 'remote_rsync_probe_timeout'
              : 'remote_rsync_probe_failed'
    const result =
        selectedTransport === 'rsync'
            ? await syncWithRsync(
                  alias,
                  localPath,
                  remotePath,
                  direction,
                  resolvedOptions,
                  capability,
                  rsyncGeneration,
                  { deadline: preflightDeadline, probeBudget, startedAt, capabilityStartedAt },
                  timings
              )
            : await syncWithSftpWithTimeout(alias, localPath, remotePath, direction, resolvedOptions, timings)
    const operationStatus = result.success ? 'completed' : (result.operationStatus ?? 'failed')
    const connectStatus = result.connectStatus ?? (selectedTransport === 'rsync' ? 'completed' : 'not_applicable')

    return {
        ...result,
        operationStatus,
        transport: result.method,
        selectedTransport,
        decisionReason,
        rsyncProbe,
        fallbackReason: result.fallbackReason,
        phaseDurations: {
            ...timings,
            connect: result.connectDuration,
            operation: timings.operation ?? 0,
            total: Date.now() - startedAt,
        },
        phaseStatus: {
            capabilityPreflight:
                rsyncProbe.status === 'timeout' ||
                rsyncProbe.status === 'error' ||
                result.fallbackReason === 'local_rsync_preflight_timeout' ||
                result.fallbackReason === 'rsync_identity_preflight_timeout' ||
                result.fallbackReason === 'rsync_receiver_identity_timeout' ||
                result.fallbackReason === 'remote_rsync_command_timeout' ||
                (result.fallbackReason === 'rsync_connect_timeout' &&
                    (capability.commandShell === 'cmd' || capability.commandShell === 'powershell'))
                    ? 'failed'
                    : 'completed',
            connect: connectStatus,
            operation: operationStatus,
        },
        direction,
        dryRun: options.dryRun === true,
        duration: Date.now() - startedAt,
    }
}

/**
 * 使用 rsync 同步文件
 * 通过本地执行 rsync 连接到远程（需要密钥认证或 ssh-agent）
 */
async function syncWithRsync(
    alias: string,
    localPath: string,
    remotePath: string,
    direction: 'upload' | 'download',
    options: SyncOptions,
    capability: ExternalTransferCapability,
    generation: RsyncGeneration,
    preflight: { deadline: number; probeBudget: number; startedAt: number; capabilityStartedAt: number },
    timings: SyncTimings
): Promise<SyncResult> {
    const preflightDeadline = preflight.deadline
    assertCurrentRsyncGeneration(alias, generation)
    const connection = sessionManager.getOpenSshConnection(alias)
    const fallbackToSftp = (reason: string): Promise<SyncResult> => {
        if (connection) {
            throw new OpenSshError('OpenSSH master sync preflight failed; the selected backend was preserved', {
                code: 'openssh_sync_preflight',
                backend: 'openssh',
                reason,
                retryable: false,
            })
        }
        return syncWithSftpWithTimeout(alias, localPath, remotePath, direction, options, timings)
    }
    const localBudget = preflightDeadline - Date.now()
    const localTimeout = () =>
        openSshRsyncPreflightTimeout(
            localBudget > 0 ? localBudget : preflight.probeBudget,
            preflight.startedAt,
            preflight.capabilityStartedAt
        )
    let checkResult: LocalProcessResult | undefined
    try {
        if (localBudget > 0) {
            checkResult = await measureSyncPhase(timings, 'capabilityPreflight', () =>
                runLocalProcess(
                    os.platform() === 'win32' ? 'where' : 'which',
                    ['rsync'],
                    localBudget,
                    undefined,
                    undefined,
                    undefined,
                    options.signal
                )
            )
        }
        remainingSftpTimeout(options.deadline, options.signal)
    } catch (error) {
        if (connection && typeof sftpOperationOutcome(error).timeout === 'number') {
            throw localTimeout()
        }
        throw error
    }
    assertCurrentRsyncGeneration(alias, generation)
    const localTimedOut = !checkResult || checkResult.timedOut || Date.now() >= preflightDeadline
    if (connection && localTimedOut) {
        throw localTimeout()
    }
    if (localTimedOut || checkResult?.error || checkResult?.status !== 0) {
        const reason = localTimedOut ? 'local_rsync_preflight_timeout' : 'local_rsync_unavailable'
        return { ...(await fallbackToSftp(reason)), connectStatus: 'not_applicable', fallbackReason: reason }
    }

    const run = (sshConfig?: string) =>
        transferWithRsync(alias, localPath, remotePath, direction, options, capability, generation, preflightDeadline, {
            connection,
            sshConfig,
            fallbackToSftp,
            timings,
        })
    if (connection) {
        return run()
    }
    if (!capability.rsyncTarget) {
        const reason = 'rsync_session_identity_unavailable'
        return { ...(await fallbackToSftp(reason)), connectStatus: 'not_applicable', fallbackReason: reason }
    }
    let directory: string | undefined
    try {
        let sshConfig: string
        const target = capability.rsyncTarget
        try {
            sshConfig = await measureSyncPhase(timings, 'capabilityPreflight', async () => {
                remainingSftpTimeout(preflightDeadline, options.signal)
                const parent = await fs.promises.realpath(os.tmpdir())
                if (process.platform === 'win32') {
                    const encoded = encodedPowershell(windowsKnownHostsIntegrityScript(parent)).split(' ').at(-1)!
                    const integrity = await runLocalProcess(
                        'powershell.exe',
                        ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded],
                        remainingSftpTimeout(preflightDeadline, options.signal)!,
                        getWindowsPowerShellEnv(),
                        undefined,
                        undefined,
                        options.signal,
                        { killTree: false }
                    )
                    if (integrity.timedOut) {
                        throw new SftpOperationTimeoutError(0)
                    }
                    if (integrity.error || integrity.status !== 0 || integrity.stdout.trim() !== 'verified') {
                        throw new Error('The temporary OpenSSH configuration directory ACL could not be verified')
                    }
                } else {
                    assertPosixKnownHostsIntegrity(parent)
                }
                remainingSftpTimeout(preflightDeadline, options.signal)
                directory = await fs.promises.mkdtemp(path.join(parent, 'mcp-ssh-rsync-'))
                const config = await writeRsyncHostPin(directory, target)
                remainingSftpTimeout(preflightDeadline, options.signal)
                return config
            })
        } catch (error) {
            remainingSftpTimeout(options.deadline, options.signal)
            assertCurrentRsyncGeneration(alias, generation)
            const reason =
                error instanceof SftpOperationTimeoutError || Date.now() >= preflightDeadline
                    ? 'rsync_identity_preflight_timeout'
                    : 'rsync_session_identity_unavailable'
            const fallback = await fallbackToSftp(reason)
            return {
                ...fallback,
                connectStatus: 'not_applicable',
                fallbackReason: reason,
                output: `OpenSSH identity preparation failed: ${error instanceof Error ? error.message : String(error)}\n${fallback.output ?? ''}`.trim(),
            }
        }
        return await run(sshConfig)
    } finally {
        if (directory) {
            try {
                await fs.promises.rm(path.join(directory, 'config'), { force: true })
                await fs.promises.rm(path.join(directory, 'known_hosts'), { force: true })
                await fs.promises.rmdir(directory)
            } catch (error) {
                console.warn('[ssh_sync] Temporary OpenSSH identity cleanup failed:', error)
            }
        }
    }
}

async function writeRsyncHostPin(
    directory: string,
    target: NonNullable<ExternalTransferCapability['rsyncTarget']>
): Promise<string> {
    const pin = path.join(directory, 'known_hosts')
    const sshPath = process.platform === 'win32' ? pin.replaceAll('\\', '/') : pin
    if (/["\\\r\n\0]|\$\{/.test(sshPath)) {
        throw new Error('The temporary OpenSSH configuration path cannot be quoted')
    }
    const config = path.join(directory, 'config')
    const create = { flag: 'wx', mode: 0o600 }
    await fs.promises.writeFile(pin, `mcp-ssh-rsync ${target.hostPublicKey}\n`, create)
    await fs.promises.writeFile(
        config,
        [
            `HostName ${target.address.replaceAll('%', '%%')}`,
            'HostKeyAlias mcp-ssh-rsync',
            `UserKnownHostsFile "${sshPath.replaceAll('%', '%%')}"`,
            'GlobalKnownHostsFile none',
            'StrictHostKeyChecking yes',
            'UpdateHostKeys no',
            'CheckHostIP no',
            '',
        ].join('\n'),
        create
    )
    return process.platform === 'win32' ? config.replaceAll('\\', '/') : config
}

async function getCygwinReceiverIdentity(
    directory: string,
    env: NodeJS.ProcessEnv,
    deadline: number,
    signal?: AbortSignal
): Promise<{ uid: string; executable: string }> {
    const probe = path.join(directory, 'receiver-owner')
    const target = path.join(directory, 'receiver-owner-unused')
    await fs.promises.writeFile(probe, '', { flag: 'wx', mode: 0o600 })
    try {
        // 同一 SID 的普通文件让 rsync 返回当前 runtime 的有效 UID
        const script =
            windowsAclScript(probe, true) +
            [
                "if ($item -isnot [IO.FileInfo] -or $item.Length -ne 0 -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) { throw 'An empty regular probe file is required' }",
                "if (([IO.DriveInfo]::new([IO.Path]::GetPathRoot($path))).DriveFormat -eq 'NFS') { throw 'Receiver UID cannot be derived from NFS file metadata' }",
                '$acl.SetOwner($identity)',
                'Set-Acl -LiteralPath $path -AclObject $acl',
                '$owner = (Get-Acl -LiteralPath $path).GetOwner([Security.Principal.SecurityIdentifier]).Value',
                "if ($owner -cne $identity.Value) { throw 'Probe owner does not match the current Windows user' }",
                "[Console]::WriteLine('owned')",
                '[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)',
                "[Console]::WriteLine((Get-Command -ErrorAction Stop -Name 'rsync.exe').Source)",
            ].join('\n')
        const encoded = encodedPowershell(script).split(' ').at(-1)!
        const identity = await runLocalProcess(
            'powershell.exe',
            ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded],
            remainingSftpTimeout(deadline, signal)!,
            getWindowsPowerShellEnv(env),
            undefined,
            undefined,
            signal,
            { killTree: false }
        )
        remainingSftpTimeout(deadline, signal)
        if (identity.timedOut) {
            throw new SftpOperationTimeoutError(0)
        }
        const [acl, owner, executable, ...extra] = identity.stdout.trim().split(/\r?\n/)
        if (
            identity.error ||
            identity.status !== 0 ||
            identity.stdoutTruncated ||
            acl !== 'usable' ||
            owner !== 'owned' ||
            extra.length ||
            !executable ||
            !path.isAbsolute(executable)
        ) {
            throw new Error('The receiver UID probe owner or local rsync executable could not be verified')
        }
        const result = await runLocalProcess(
            executable,
            [
                '--dry-run',
                '--numeric-ids',
                '--owner',
                '--out-format=%U',
                '--',
                convertRsyncPath(probe, 'cygwin'),
                convertRsyncPath(target, 'cygwin'),
            ],
            remainingSftpTimeout(deadline, signal)!,
            env,
            undefined,
            undefined,
            signal,
            { input: '', windowsJob: true }
        )
        remainingSftpTimeout(deadline, signal)
        if (result.timedOut) {
            throw new SftpOperationTimeoutError(0)
        }
        const uid = /^(0|[1-9][0-9]*)(?:\r?\n)?$/.exec(result.stdout)
        if (
            result.error ||
            result.status !== 0 ||
            result.stdoutTruncated ||
            !uid ||
            uid[0] !== result.stdout ||
            Number(uid[1]) >= 0xffff_ffff ||
            fs.existsSync(target)
        ) {
            throw new Error('The local rsync receiver UID probe did not return one valid UID')
        }
        return { uid: uid[1], executable }
    } finally {
        await Promise.all([fs.promises.rm(probe, { force: true }), fs.promises.rm(target, { force: true })])
    }
}

async function transferWithRsync(
    alias: string,
    localPath: string,
    remotePath: string,
    direction: 'upload' | 'download',
    options: SyncOptions,
    capability: ExternalTransferCapability,
    generation: RsyncGeneration,
    preflightDeadline: number,
    {
        connection,
        sshConfig,
        fallbackToSftp,
        timings,
    }: {
        connection?: OpenSshConnection
        sshConfig?: string
        fallbackToSftp: (reason: string) => Promise<SyncResult>
        timings: SyncTimings
    }
): Promise<SyncResult> {
    // 构建 rsync 参数
    const args: string[] = ['-avz', '--itemize-changes', '--stats']
    if (options.preserveOwnerGroup === false) {
        args.push('--no-owner', '--no-group')
    }
    if (options.onProgress || options.signal) {
        args.push('--progress')
    }

    if (options.bandwidthLimitKiBps !== undefined) {
        args.push(`--bwlimit=${options.bandwidthLimitKiBps}K`)
    }
    const singleDownload = direction === 'download' && !options.sourceIsDirectory
    if (options.delete && !singleDownload) {
        args.push('--delete')
    }
    if (options.dryRun) {
        args.push('--dry-run')
    }
    if (options.exclude) {
        for (const pattern of options.exclude) {
            args.push(`--exclude=${pattern}`)
        }
    }
    if (singleDownload) {
        // An explicitly selected file may be a link; directories and their members remain excluded here.
        args.push('--copy-links', '--no-recursive', '--no-dirs')
    } else if (options.followSymlinks) {
        // -L / --copy-links: 跟随 symlink，上传链接目标内容（与 SFTP 路径 followSymlinks=true 行为一致）
        args.push('-L')
    } else {
        // -a 隐含 -l，显式关闭后默认跳过 symlink，与 SFTP 默认行为一致
        args.push('--no-links')
    }
    args.push('--no-devices', '--no-specials')

    // path 安全校验：以 `-` 起始的路径会被 rsync 当成选项解析（即便有 `--` 兜底，也避免 OS/rsync 实现差异）
    if (localPath.startsWith('-') || remotePath.startsWith('-')) {
        throw new Error('Invalid path: localPath and remotePath must not start with -')
    }

    // username/host 安全校验：拒绝 shell 元字符与 ssh 选项注入
    const sshIdentifierAllowed = /^[a-zA-Z0-9.:_-]+$/
    if (!sshIdentifierAllowed.test(capability.username)) {
        throw new Error(`Invalid username for rsync: "${capability.username}" 含非法字符`)
    }
    if (!sshIdentifierAllowed.test(capability.host)) {
        throw new Error(`Invalid host for rsync: "${capability.host}" 含非法字符`)
    }

    // 构建 rsync argv（不用 shell=true，避免 username/host 含 shell 元字符时注入）
    // ProxyCommand=none 显式禁用 ssh-config 中可能定义的 ProxyCommand,防止外部命令注入
    const connectTimeout = options.connectTimeout ?? 30_000
    const profile = capability.rsyncProfile ?? 'posix'
    const localRsyncPath = process.platform === 'win32' ? convertRsyncPath(localPath, profile) : localPath
    const remoteRsyncPath =
        capability.commandShell && capability.commandShell !== 'posix'
            ? convertRsyncPath(remoteShellPath(remotePath, capability.remotePathStyle ?? 'win32'), profile).replace(
                  /\\/g,
                  '/'
              )
            : remotePath
    const childEnv = { ...process.env }
    if (capability.agent === 'none') {
        delete childEnv.SSH_AUTH_SOCK
    } else if (capability.agent) {
        childEnv.SSH_AUTH_SOCK = capability.agent
    }
    const sshOptions = connection
        ? connection.arguments().slice(0, -1)
        : [
              '-F',
              sshConfig!,
              '-p',
              String(capability.port),
              '-o',
              'BatchMode=yes',
              '-o',
              'PreferredAuthentications=publickey',
              '-o',
              `ConnectTimeout=${Math.max(1, Math.ceil(connectTimeout / 1000))}`,
              '-o',
              'ProxyCommand=none',
          ]
    if (!connection) {
        if (!capability.agent || capability.agent === 'none') {
            sshOptions.push('-o', 'IdentityAgent=none')
        }
        if (capability.keyPath) {
            sshOptions.push('-o', 'IdentitiesOnly=yes', '-i', capability.keyPath)
        } else {
            sshOptions.push('-o', 'IdentityFile=none')
        }
    }
    const destination = `${capability.username}@${connection ? capability.host : 'mcp-ssh-rsync'}`
    const executable = capability.rsyncExecutable
    if (
        executable &&
        (/[\r\n\0]/.test(executable) || (capability.commandShell === 'cmd' && executable.includes('"')))
    ) {
        throw new Error('Invalid remote rsync executable')
    }
    const windowsLauncher =
        profile === 'msys2' || profile === 'cygwin'
            ? capability.commandShell === 'cmd' || capability.commandShell === 'powershell'
            : profile === 'native-win32' && capability.commandShell === 'powershell'
    // Windows 预检和传输共用显式启动器，保留原始字节流
    const remoteCommand = windowsLauncher
        ? windowsRsyncCommand(executable ?? 'rsync', false, undefined, profile === 'native-win32').shellCommand
        : executable
          ? capability.commandShell === 'powershell'
              ? `& '${executable.replace(/'/g, "''")}'`
              : capability.commandShell === 'cmd'
                ? `"${executable.startsWith('\\\\') ? executable.replaceAll('\\', '/') : executable}"`
                : escapeShellArg(executable)
          : 'rsync'
    assertCurrentRsyncGeneration(alias, generation)
    const connectStartedAt = Date.now()
    const needsRemoteCommandProbe = capability.commandShell === 'cmd' || capability.commandShell === 'powershell'
    const connectBudget = Math.min(
        connectTimeout,
        remainingSftpTimeout(options.deadline, options.signal)!,
        needsRemoteCommandProbe ? preflightDeadline - connectStartedAt : Infinity
    )
    const connectResult =
        connectBudget > 0
            ? await runLocalProcess(
                  'ssh',
                  [
                      ...sshOptions,
                      destination,
                      capability.commandShell === 'powershell'
                          ? 'powershell.exe -NoProfile -Command exit 0'
                          : capability.commandShell === 'cmd'
                            ? 'cmd.exe /D /C exit 0'
                            : 'true',
                  ],
                  connectBudget,
                  childEnv,
                  connection,
                  undefined,
                  options.signal
              )
            : undefined
    throwIfAborted(options.signal)
    const connectDuration = Date.now() - connectStartedAt
    if (needsRemoteCommandProbe) {
        timings.capabilityPreflight += connectDuration
    }
    assertCurrentRsyncGeneration(alias, generation)
    const connectTimedOut =
        !connectResult || connectResult.timedOut || (needsRemoteCommandProbe && Date.now() >= preflightDeadline)
    if (connectTimedOut || connectResult.error || connectResult.status !== 0) {
        const detail = connectResult?.stderr.trim() || connectResult?.error?.message
        const fallbackReason = detail?.includes('Host key verification failed')
            ? 'rsync_session_identity_unavailable'
            : connectTimedOut
              ? 'rsync_connect_timeout'
              : 'rsync_connect_failed'
        const fallback = await fallbackToSftp(detail ?? fallbackReason)
        return {
            ...fallback,
            connectDuration,
            connectStatus: 'failed',
            fallbackReason,
            output: detail
                ? `OpenSSH connect preflight failed: ${detail}\n${fallback.output ?? ''}`.trim()
                : fallback.output,
        }
    }

    if (needsRemoteCommandProbe) {
        const probeTimeout = Math.min(connectTimeout, preflightDeadline - Date.now())
        const remoteProbe =
            probeTimeout > 0
                ? await measureSyncPhase(timings, 'capabilityPreflight', () =>
                      runLocalProcess(
                          'ssh',
                          [...sshOptions, destination, `${remoteCommand} --version`],
                          probeTimeout,
                          childEnv,
                          undefined,
                          undefined,
                          options.signal
                      )
                  )
                : undefined
        throwIfAborted(options.signal)
        assertCurrentRsyncGeneration(alias, generation)
        const probeTimedOut = !remoteProbe || remoteProbe.timedOut || Date.now() >= preflightDeadline
        if (probeTimedOut || remoteProbe?.error || remoteProbe?.status !== 0) {
            const fallbackReason = probeTimedOut ? 'remote_rsync_command_timeout' : 'remote_rsync_command_unavailable'
            const detail = probeTimedOut
                ? 'capability probe timed out'
                : remoteProbe.stderr.trim() || remoteProbe.error?.message || `exit code ${remoteProbe.status}`
            const fallback = await fallbackToSftp(fallbackReason)
            return {
                ...fallback,
                connectDuration,
                connectStatus: 'completed',
                fallbackReason,
                output: `Remote rsync command preflight failed: ${detail}\n${fallback.output ?? ''}`.trim(),
            }
        }
    }

    const normalizeReceiverOwner =
        process.platform === 'win32' &&
        profile === 'cygwin' &&
        direction === 'download' &&
        options.preserveOwnerGroup === false
    let localExecutable = 'rsync'
    if (normalizeReceiverOwner) {
        try {
            const identity = await measureSyncPhase(timings, 'capabilityPreflight', () =>
                getCygwinReceiverIdentity(path.dirname(sshConfig!), childEnv, preflightDeadline, options.signal)
            )
            assertCurrentRsyncGeneration(alias, generation)
            localExecutable = identity.executable
            args.push('--super', `--chown=${identity.uid}`, '--no-group')
        } catch (error) {
            remainingSftpTimeout(options.deadline, options.signal)
            assertCurrentRsyncGeneration(alias, generation)
            const fallbackReason =
                error instanceof SftpOperationTimeoutError || Date.now() >= preflightDeadline
                    ? 'rsync_receiver_identity_timeout'
                    : 'rsync_receiver_identity_unavailable'
            const fallback = await fallbackToSftp(fallbackReason)
            return {
                ...fallback,
                connectDuration,
                connectStatus: 'completed',
                fallbackReason,
                output: `Rsync receiver identity preparation failed: ${error instanceof Error ? error.message : String(error)}\n${fallback.output ?? ''}`.trim(),
            }
        }
    }

    const sshCmd = ['ssh', ...sshOptions].map((arg) => quoteRsyncSshArg(arg, profile)).join(' ')
    const rsyncLocalPath =
        options.sourceIsDirectory && direction === 'upload' && !localRsyncPath.endsWith('/')
            ? `${localRsyncPath}/`
            : localRsyncPath
    const rsyncRemotePath =
        options.sourceIsDirectory && direction === 'download' && !remoteRsyncPath.endsWith('/')
            ? `${remoteRsyncPath}/`
            : remoteRsyncPath
    // remoteSpec 作为单独 argv 元素，不经 shell 解析
    const remoteSpec = `${destination}:${rsyncRemotePath}`
    if (executable || windowsLauncher) {
        args.push(`--rsync-path=${remoteCommand}`)
    }
    if (connection || (capability.commandShell !== 'posix' && capability.commandShell !== undefined)) {
        args.push('--protect-args')
    }
    // 在 path 参数前插 `--`，明确剩余为路径而非选项（双重保险）
    const rsyncArgs =
        direction === 'upload'
            ? [...args, '-e', sshCmd, '--', rsyncLocalPath, remoteSpec]
            : [...args, '-e', sshCmd, '--', remoteSpec, localRsyncPath]

    if (direction === 'download' && !options.dryRun) {
        try {
            remainingSftpTimeout(options.deadline, options.signal)
            validateLocalPathAgainstAllowList(localPath)
            fs.mkdirSync(path.dirname(path.resolve(localPath)), { recursive: true })
        } catch (error) {
            return {
                success: false,
                method: 'rsync',
                connectDuration,
                connectStatus: 'completed',
                operationStatus: 'failed',
                failureStage: 'local_prepare',
                retryable: false,
                output:
                    'Local download parent preparation failed: ' +
                    (error instanceof Error ? error.message : String(error)),
            }
        }
    }
    try {
        assertCurrentRsyncGeneration(alias, generation)
        const operationTimeout =
            remainingSftpTimeout(options.deadline, options.signal) ?? options.operationTimeout ?? 600_000
        const stats: SyncStats = { added: 0, updated: 0, deleted: 0, skipped: 0, failed: 0 }
        let partial = ''
        let lastProgress: TransferProgress | undefined
        let discardTail = false
        let output = ''
        let outputTruncated = false
        const finishLine = (terminated: boolean): void => {
            const progress = /^\s*(?<bytes>[\d,]+)\s+(?<percent>\d+)%\s+[\d.]+[KMGTPE]?B\/s/i.exec(partial)
            if (progress?.groups) {
                lastProgress = {
                    transferred: Number(progress.groups.bytes.replace(/,/g, '')),
                    total: 0,
                    percent: Number(progress.groups.percent),
                }
                options.onProgress?.(lastProgress)
            } else if (partial) {
                parseRsyncStats(partial, stats)
                const line = terminated ? `${partial}\n` : partial
                outputTruncated ||= discardTail || output.length + line.length > LOCAL_PROCESS_OUTPUT_LIMIT
                output = appendLimitedOutput(output, line)
            }
            partial = ''
            discardTail = false
        }
        const collectStats = (chunk: string, final = false): void => {
            for (const [index, segment] of chunk.split(/[\r\n]/).entries()) {
                if (index > 0) {
                    finishLine(true)
                }
                if (!discardTail) {
                    // Only the itemization prefix and summaries are needed, never an unbounded filename.
                    const available = 65_536 - partial.length
                    partial += segment.slice(0, available)
                    discardTail = segment.length > available
                }
            }
            if (final) {
                finishLine(false)
            }
        }
        const result = await measureSyncPhase(timings, 'operation', () =>
            runLocalProcess(
                localExecutable,
                rsyncArgs,
                operationTimeout,
                childEnv,
                connection,
                collectStats,
                options.signal,
                {
                    // Cygwin rsync needs a valid stdin handle when started asynchronously.
                    input: '',
                    onSpawn: options.onDispatch,
                    windowsJob: profile === 'msys2' || profile === 'cygwin',
                }
            )
        )
        if (!result.spawned) {
            const reason =
                result.error?.message ||
                result.stderr.trim() ||
                (result.timedOut ? 'startup timed out' : 'process did not start')
            return {
                success: false,
                method: 'rsync',
                connectDuration,
                connectStatus: 'completed',
                operationStatus: 'failed',
                failureStage: 'rsync_spawn',
                cancelled: result.cancelled || undefined,
                timedOut: result.timedOut || undefined,
                retryable: !result.cancelled && !result.sessionChanged,
                fallbackReason: result.sessionChanged ? 'ssh_session_changed' : 'rsync_operation_failed',
                output: `rsync did not start; no transfer was dispatched: ${reason}`,
            }
        }
        if (result.sessionChanged) {
            return {
                success: false,
                method: 'rsync',
                connectDuration,
                connectStatus: 'completed',
                operationStatus: 'unknown',
                cancelled: result.cancelled || undefined,
                retryable: false,
                fallbackReason: 'ssh_session_changed',
                lastProgress,
                stats,
                output: `${output}\nSSH session '${alias}' changed during rsync; remote transfer state is unknown`.trim(),
                outputTruncated: outputTruncated || undefined,
            }
        }

        if (
            result.status !== 0 ||
            (!result.completedBeforeStop && (result.cancelled || result.timedOut || result.error))
        ) {
            const stderr = result.stderr.trim()
            if (result.cancelled) {
                return {
                    success: false,
                    method: 'rsync',
                    connectDuration,
                    connectStatus: 'completed',
                    operationStatus: 'unknown',
                    cancelled: true,
                    timedOut: result.timedOut || undefined,
                    retryable: false,
                    fallbackReason: result.timedOut ? 'rsync_operation_timeout' : 'rsync_operation_cancelled',
                    lastProgress,
                    stats,
                    output:
                        output +
                        '\nrsync stopped after request cancellation; remote transfer and deletion state is unknown',
                    outputTruncated: outputTruncated || undefined,
                }
            }
            const reason = result.timedOut
                ? `timed out after ${operationTimeout}ms`
                : (result.error?.message ?? `exit code ${result.status}`)
            if (result.timedOut) {
                return {
                    success: false,
                    method: 'rsync',
                    connectDuration,
                    connectStatus: 'completed',
                    operationStatus: 'unknown',
                    timedOut: true,
                    retryable: true,
                    fallbackReason: 'rsync_operation_timeout',
                    output:
                        'rsync ' +
                        `${reason}` +
                        `${stderr ? ` | stderr: ${stderr}` : ''}` +
                        '; remote transfer state is unknown',
                }
            }
            return {
                success: false,
                method: 'rsync',
                connectDuration,
                connectStatus: 'completed',
                operationStatus: 'unknown',
                retryable: true,
                fallbackReason: 'rsync_operation_failed',
                output:
                    'rsync failed: ' +
                    `${reason}` +
                    `${stderr ? ` | stderr: ${stderr}` : ''}` +
                    '; remote transfer state is unknown',
            }
        }

        const filesTransferred = stats.added + stats.updated

        return {
            success: true,
            method: 'rsync',
            connectDuration,
            connectStatus: 'completed',
            operationStatus: 'completed',
            filesTransferred,
            stats,
            commandSummary: {
                tool: 'rsync',
                dryRun: options.dryRun === true,
                delete: options.delete === true,
                recursive: options.recursive !== false,
                followSymlinks: options.followSymlinks === true,
                excludeCount: options.exclude?.length ?? 0,
                usedKeyPath: Boolean(capability.keyPath),
                preserveOwnerGroup: options.preserveOwnerGroup,
            },
            lastProgress,
            output,
            outputTruncated: outputTruncated || result.stdoutTruncated || undefined,
        }
    } catch (e) {
        if (options.signal?.aborted || !isCurrentRsyncGeneration(alias, generation)) {
            throw e
        }
        return {
            success: false,
            method: 'rsync',
            connectDuration,
            connectStatus: 'completed',
            operationStatus: 'failed',
            failureStage: 'rsync_spawn',
            timedOut: e instanceof SftpOperationTimeoutError || undefined,
            retryable: true,
            fallbackReason: 'rsync_execution_error',
            output: `rsync did not start; no transfer was dispatched: ${e instanceof Error ? e.message : String(e)}`,
        }
    }
}

/**
 * 使用 SFTP 同步文件
 */
type SyncStats = {
    added: number
    updated: number
    deleted: number
    skipped: number
    failed: number
}

type DirectoryTransferResult = {
    fileCount: number
    totalSize: number
    skippedSymlinks: number
    skippedUnsupported: number
    unsupportedSamples: string[]
    added: number
    updated: number
    failed: number
}

class DirectoryTransferAccumulator {
    private readonly result: DirectoryTransferResult = {
        fileCount: 0,
        totalSize: 0,
        skippedSymlinks: 0,
        skippedUnsupported: 0,
        unsupportedSamples: [],
        added: 0,
        updated: 0,
        failed: 0,
    }

    addFile(size: number, existed: boolean): void {
        this.result.fileCount++
        this.result.totalSize += size
        if (existed) {
            this.result.updated++
        } else {
            this.result.added++
        }
    }

    addSkippedSymlink(): void {
        this.result.skippedSymlinks++
    }

    addSkippedUnsupported(itemPath: string): void {
        this.result.skippedUnsupported++
        if (this.result.unsupportedSamples.length < 10) {
            this.result.unsupportedSamples.push(itemPath)
        }
    }

    addFailed(): void {
        this.result.failed++
    }

    toResult(): DirectoryTransferResult {
        return { ...this.result }
    }
}

type SyncResult = {
    success: boolean
    method: 'rsync' | 'sftp'
    transport?: 'rsync' | 'sftp'
    selectedTransport?: 'rsync' | 'sftp'
    decisionReason?: string
    rsyncProbe?: RsyncProbeResult
    fallbackReason?: string
    phaseDurations?: SyncTimings & { connect?: number; operation: number; total: number }
    phaseStatus?: {
        capabilityPreflight: 'completed' | 'failed'
        connect: 'completed' | 'failed' | 'not_applicable'
        operation: 'completed' | 'failed' | 'unknown'
    }
    connectDuration?: number
    connectStatus?: 'completed' | 'failed' | 'not_applicable'
    operationStatus?: 'completed' | 'failed' | 'unknown'
    failureStage?: string
    code?: string
    maxFiles?: number
    maxBytes?: number
    preview?: Record<string, unknown>
    cancelled?: boolean
    lastProgress?: TransferProgress
    timedOut?: boolean
    retryable?: boolean
    direction?: 'upload' | 'download'
    dryRun?: boolean
    duration?: number
    filesTransferred?: number
    bytesTransferred?: number
    skippedSymlinks?: number
    skippedUnsupported?: number
    unsupportedSamples?: string[]
    stats?: SyncStats
    verification?: Record<string, unknown>
    commandSummary?: Record<string, unknown>
    output?: string
    outputTruncated?: boolean
}

function buildDirectorySyncResult(result: DirectoryTransferResult, warnings: string[]): SyncResult {
    const syncResult = buildSyncResult(result.fileCount, result.totalSize, warnings, result.skippedSymlinks, {
        added: result.added,
        updated: result.updated,
        skipped: result.skippedSymlinks + result.skippedUnsupported,
        failed: result.failed,
    })
    return {
        ...syncResult,
        skippedUnsupported: result.skippedUnsupported > 0 ? result.skippedUnsupported : undefined,
        unsupportedSamples: result.unsupportedSamples.length > 0 ? result.unsupportedSamples : undefined,
    }
}

function buildSyncResult(
    fileCount: number,
    totalSize: number,
    warnings: string[],
    skippedSymlinks: number = 0,
    stats?: Partial<SyncStats>
): SyncResult {
    if (skippedSymlinks > 0) {
        warnings.push(`skipped ${skippedSymlinks} symlink(s); link targets were not transferred`)
    }
    return {
        success: true,
        method: 'sftp',
        filesTransferred: fileCount,
        bytesTransferred: totalSize,
        skippedSymlinks: skippedSymlinks > 0 ? skippedSymlinks : undefined,
        stats: {
            added: stats?.added ?? 0,
            updated: stats?.updated ?? fileCount,
            deleted: stats?.deleted ?? 0,
            skipped: stats?.skipped ?? skippedSymlinks,
            failed: stats?.failed ?? 0,
        },
        output: warnings.length ? `Warning: ${warnings.join('; ')}` : undefined,
    }
}

function parseRsyncStats(output: string, stats: SyncStats): SyncStats {
    for (const line of output.split('\n')) {
        if (line.startsWith('*deleting')) {
            stats.deleted++
        } else if (/^[<>]f\+{9}\s/.test(line)) {
            stats.added++
        } else if (/^[<>]f\S{9}\s/.test(line)) {
            stats.updated++
        }
    }
    const transferredMatch = output.match(/Number of regular files transferred:\s*(?<count>[\d,]+)/)
    if (transferredMatch?.groups && stats.added + stats.updated === 0) {
        stats.updated = Number(transferredMatch.groups.count.replace(/,/g, ''))
    }
    return stats
}

export function hashLocalFile(
    filePath: string,
    algorithm: 'md5' | 'sha256' = 'sha256',
    timeout?: number,
    limits?: { maxBytes: number; expectedSize: number },
    signal?: AbortSignal
): Promise<string> {
    return new Promise((resolve, reject) => {
        throwIfAborted(signal)
        const before = fs.statSync(filePath)
        if (!before.isFile() || (limits && (before.size > limits.maxBytes || before.size !== limits.expectedSize))) {
            reject(new Error('Local file size changed or exceeds the verification byte budget'))
            return
        }
        const hash = createHash(algorithm)
        const stream = fs.createReadStream(filePath)
        let bytes = 0
        let settled = false
        const finish = (error?: Error): void => {
            if (settled) {
                return
            }
            settled = true
            if (timer) {
                clearTimeout(timer)
            }
            signal?.removeEventListener('abort', onAbort)
            if (error) {
                stream.destroy()
                reject(error)
            } else {
                resolve(hash.digest('hex'))
            }
        }
        const timer =
            timeout === undefined
                ? undefined
                : setTimeout(() => finish(new Error(`Local file hashing timed out after ${timeout}ms`)), timeout)
        const onAbort = (): void => finish(abortError(signal!))
        signal?.addEventListener('abort', onAbort, { once: true })
        if (signal?.aborted) {
            onAbort()
        }
        stream.on('data', (chunk) => {
            bytes += Buffer.byteLength(chunk)
            if (bytes > before.size || (limits && bytes > limits.maxBytes)) {
                finish(new Error('Local file grew during verification'))
            } else {
                hash.update(chunk)
            }
        })
        stream.on('error', finish)
        stream.on('end', () => {
            try {
                const after = fs.statSync(filePath)
                const changed =
                    bytes !== before.size ||
                    after.size !== before.size ||
                    after.ino !== before.ino ||
                    after.dev !== before.dev ||
                    after.mtimeMs !== before.mtimeMs ||
                    after.ctimeMs !== before.ctimeMs
                finish(changed ? new Error('Local file changed during verification') : undefined)
            } catch (error) {
                finish(error instanceof Error ? error : new Error(String(error)))
            }
        })
    })
}

async function hashRemoteFile(
    alias: string,
    remotePath: string,
    timeout?: number,
    signal?: AbortSignal
): Promise<{
    status: 'available' | 'error'
    digest?: string
    retryable: boolean
    error?: string
}> {
    try {
        const digest = await hashRemoteFileDigest(alias, remotePath, 'sha256', timeout, undefined, signal)
        return { status: 'available', digest, retryable: false }
    } catch (error) {
        return {
            status: 'error',
            retryable: true,
            error: error instanceof Error ? error.message : String(error),
        }
    }
}

async function buildSingleFileVerification(
    alias: string,
    localPath: string,
    remotePath: string,
    direction: 'upload' | 'download',
    verifySha256: boolean,
    deadline?: number,
    signal?: AbortSignal
): Promise<Record<string, unknown>> {
    try {
        const localStats = fs.statSync(localPath)
        const [remoteInfo, localSha256, remoteHash] = await Promise.all([
            getFileInfo(alias, remotePath, remainingSftpTimeout(deadline, signal), 'posix', signal),
            verifySha256
                ? hashLocalFile(localPath, 'sha256', remainingSftpTimeout(deadline, signal), undefined, signal)
                : undefined,
            verifySha256
                ? hashRemoteFile(alias, remotePath, remainingSftpTimeout(deadline, signal), signal)
                : undefined,
        ])
        remainingSftpTimeout(deadline, signal)
        return {
            kind: 'single_file',
            direction,
            status: remoteHash?.status === 'error' ? 'error' : 'completed',
            failureStage: remoteHash?.status === 'error' ? 'remote_hash' : undefined,
            retryable: remoteHash?.retryable ?? false,
            error: remoteHash?.error,
            hashAlgorithm: verifySha256 ? 'sha256' : undefined,
            hashMatch: remoteHash?.digest ? localSha256 === remoteHash.digest : undefined,
            local: {
                size: localStats.size,
                mode: (localStats.mode & 0o777).toString(8),
                mtimeMs: Math.round(localStats.mtimeMs),
                sha256: localSha256,
            },
            remote: {
                size: remoteInfo.size,
                permissions: remoteInfo.permissions,
                owner: remoteInfo.owner,
                group: remoteInfo.group,
                mtime: remoteInfo.mtime,
                sha256: remoteHash?.digest,
            },
        }
    } catch (error) {
        const sessionChanged = signal?.reason instanceof SessionChangedError
        const timedOut =
            !sessionChanged &&
            (error instanceof SftpOperationTimeoutError ||
                signal?.reason instanceof SftpOperationTimeoutError ||
                (!signal?.aborted && deadline !== undefined && Date.now() >= deadline))
        return {
            kind: 'single_file',
            direction,
            status: timedOut ? 'unknown' : 'error',
            timedOut: timedOut || undefined,
            failureStage: timedOut
                ? 'verification_timeout'
                : sessionChanged
                  ? 'verification_session_changed'
                  : 'remote_metadata_or_hash',
            retryable: !sessionChanged,
            error: error instanceof Error ? error.message : String(error),
        }
    }
}

async function resolveSftpUploadFileTarget(
    alias: string,
    localPath: string,
    remotePath: string,
    style: 'posix' | 'win32' | 'sftp-posix' = 'posix',
    deadline?: number,
    signal?: AbortSignal
): Promise<string> {
    if (remotePath.endsWith('/') || remotePath.endsWith('\\')) {
        return remoteJoin(style, remotePath, path.basename(localPath))
    }
    try {
        const info = await getFileInfo(alias, remotePath, remainingSftpTimeout(deadline, signal), 'posix', signal)
        if (info.isDirectory) {
            return remoteJoin(style, remotePath, path.basename(localPath))
        }
    } catch (error) {
        if (!isSftpMissingError(error)) {
            throw error
        }
        // Missing remote targets are handled by uploadFile below.
    }
    return remotePath
}

function resolveSftpDownloadFileTarget(
    remotePath: string,
    localPath: string,
    style: 'posix' | 'win32' | 'sftp-posix' = 'posix'
): string {
    if (localPath.endsWith(path.sep) || (fs.existsSync(localPath) && fs.statSync(localPath).isDirectory())) {
        return path.join(localPath, remotePathModule(style).basename(remotePath))
    }
    return localPath
}

async function syncWithSftpWithTimeout(
    alias: string,
    localPath: string,
    remotePath: string,
    direction: 'upload' | 'download',
    options: SyncOptions,
    timings: SyncTimings
): Promise<SyncResult> {
    const timeout = remainingSftpTimeout(options.deadline) ?? options.operationTimeout ?? 600_000
    const deadline = options.deadline ?? Date.now() + timeout
    const controller = new AbortController()
    const accumulator = new DirectoryTransferAccumulator()
    const warnings: string[] = []
    const abort = (): void => controller.abort(options.signal?.reason)
    options.signal?.addEventListener('abort', abort, { once: true })
    if (options.signal?.aborted) {
        abort()
    }
    let nextByteAt = performance.now()
    const throttle =
        options.bandwidthLimitKiBps === undefined
            ? undefined
            : async (bytes: number): Promise<void> => {
                  nextByteAt =
                      Math.max(nextByteAt, performance.now()) + (bytes * 1000) / (options.bandwidthLimitKiBps! * 1024)
                  await delay(Math.ceil(Math.max(0, nextByteAt - performance.now())), undefined, {
                      signal: controller.signal,
                  })
              }
    const operation = syncWithSftp(
        alias,
        localPath,
        remotePath,
        direction,
        {
            ...options,
            signal: controller.signal,
            throttle,
            deadline,
        },
        accumulator,
        warnings,
        timings
    )
    const timer = setTimeout(() => controller.abort(new SftpOperationTimeoutError(timeout)), timeout)
    try {
        const result = await operation
        return result.verification?.status === 'unknown' ? { ...result, timedOut: true } : result
    } finally {
        if (timer) {
            clearTimeout(timer)
        }
        options.signal?.removeEventListener('abort', abort)
    }
}

async function syncWithSftp(
    alias: string,
    localPath: string,
    remotePath: string,
    direction: 'upload' | 'download',
    options: SyncOptions,
    accumulator: DirectoryTransferAccumulator,
    warnings: string[],
    timings: SyncTimings
): Promise<SyncResult> {
    throwIfAborted(options.signal)
    if (options.delete) {
        warnings.push('delete option is not supported in SFTP mode (requires rsync)')
    }

    if (options.delete && !options.dryRun) {
        return {
            success: false,
            method: 'sftp',
            stats: { added: 0, updated: 0, deleted: 0, skipped: 0, failed: 1 },
            output: 'delete option is not supported in SFTP mode (requires rsync)',
        }
    }

    const operationStartedAt = Date.now()
    try {
        const {
            deadline,
            signal,
            remotePathStyle: style,
            exclude,
            followSymlinks,
            onProgress,
            throttle,
            onDispatch,
        } = options
        const upload = direction === 'upload'
        const localSource = upload ? validateSyncUploadSource(localPath, followSymlinks).stats : undefined
        const remoteSource = upload ? undefined : await readSyncDownloadSource(alias, remotePath, options)
        const preview: SftpTraversalState['preview'] = options.dryRun ? { files: [], pathBytes: 0 } : undefined
        let fileCount: number
        let estimatedBytes: number
        let remoteTargetExists: boolean
        let wouldOverwrite: boolean
        const sourceIsDirectory = localSource?.isDirectory() ?? remoteSource!.isDirectory
        if (sourceIsDirectory) {
            if (options.recursive === false) {
                throw new Error(
                    'recursive=false is not supported for directory sources; use a file source or enable recursion'
                )
            }
            const traversal: SftpTraversalState = { files: 0, directories: 0, bytes: 0, preview }
            const result = upload
                ? await uploadDirectory(
                      alias,
                      localPath,
                      remotePath,
                      exclude,
                      undefined,
                      followSymlinks,
                      traversal,
                      0,
                      signal,
                      '',
                      style,
                      undefined,
                      accumulator,
                      deadline,
                      onProgress,
                      throttle,
                      onDispatch
                  )
                : await downloadDirectory(
                      alias,
                      remotePath,
                      localPath,
                      exclude,
                      undefined,
                      traversal,
                      0,
                      signal,
                      '',
                      style,
                      accumulator,
                      deadline,
                      onProgress,
                      throttle,
                      onDispatch
                  )
            if (!preview) {
                return buildDirectorySyncResult(result, warnings)
            }
            fileCount = traversal.files
            estimatedBytes = traversal.bytes
            if (upload) {
                remoteTargetExists = preview.remoteTargetExists ?? false
                wouldOverwrite = remoteTargetExists
            } else {
                remoteTargetExists = true
                wouldOverwrite = fs.existsSync(localPath)
                if (wouldOverwrite && !fs.statSync(localPath).isDirectory()) {
                    throw new Error(`Local path exists and is not a directory: ${localPath}`)
                }
            }
        } else {
            if (preview && !(localSource?.isFile() ?? remoteSource!.isFile)) {
                throw new Error(`${upload ? 'Local' : 'Remote'} sync source is not a regular file or directory`)
            }
            remainingSftpTimeout(deadline, signal)
            const targetRemotePath = upload
                ? await resolveSftpUploadFileTarget(alias, localPath, remotePath, style, deadline, signal)
                : remotePath
            const targetLocalPath = upload ? localPath : resolveSftpDownloadFileTarget(remotePath, localPath, style)
            remoteTargetExists = !upload || (await remoteExists(alias, targetRemotePath, deadline, signal))
            wouldOverwrite = upload ? remoteTargetExists : fs.existsSync(targetLocalPath)
            if (!preview) {
                const transferTimeout = remainingSftpTimeout(deadline, signal)
                const { size } = upload
                    ? await uploadFile(
                          alias,
                          targetLocalPath,
                          targetRemotePath,
                          onProgress,
                          undefined,
                          undefined,
                          signal,
                          followSymlinks === true,
                          false,
                          transferTimeout,
                          throttle,
                          onDispatch
                      )
                    : await downloadFile(
                          alias,
                          targetRemotePath,
                          targetLocalPath,
                          onProgress,
                          undefined,
                          signal,
                          transferTimeout,
                          throttle,
                          onDispatch
                      )
                accumulator.addFile(size, wouldOverwrite)
                timings.operation = Date.now() - operationStartedAt
                return {
                    ...buildSyncResult(1, size, warnings, 0, {
                        added: wouldOverwrite ? 0 : 1,
                        updated: wouldOverwrite ? 1 : 0,
                    }),
                    verification: await measureSyncPhase(timings, 'postTransferMetadata', () =>
                        buildSingleFileVerification(
                            alias,
                            targetLocalPath,
                            targetRemotePath,
                            direction,
                            options.verifySha256 !== false,
                            deadline,
                            signal
                        )
                    ),
                }
            }
            if (!upload) {
                validateLocalPathAgainstAllowList(targetLocalPath)
                wouldOverwrite = (await existingDownloadTargetMode(targetLocalPath)) !== undefined
            }
            fileCount = 1
            estimatedBytes = localSource?.size ?? remoteSource!.size
            addSftpPreviewFile(preview, { path: remoteSource?.name ?? path.basename(localPath), size: estimatedBytes })
        }
        const skipped = accumulator.toResult()
        const localExists = fs.existsSync(localPath)
        const localStats = localExists ? fs.lstatSync(localPath) : undefined
        remainingSftpTimeout(deadline, signal)
        return {
            success: true,
            method: 'sftp',
            preview: {
                fileCount,
                estimatedBytes,
                files: preview.files,
                truncated: preview.files.length < fileCount,
                skippedSymlinks: skipped.skippedSymlinks,
                skippedUnsupported: skipped.skippedUnsupported,
                maxFiles: SFTP_SYNC_MAX_FILES,
                maxBytes: sourceIsDirectory ? SFTP_SYNC_MAX_BYTES : undefined,
            },
            commandSummary: {
                dryRun: true,
                direction,
                recursive: options.recursive !== false,
                followSymlinks: followSymlinks === true,
                deleteRequested: options.delete === true,
                deleteSupported: options.delete ? false : undefined,
                excludeCount: exclude?.length ?? 0,
                localExists,
                localIsDirectory: localStats?.isDirectory(),
                localIsSymlink: localStats?.isSymbolicLink(),
                remoteTargetExists,
                wouldOverwrite,
            },
            output: warnings.length ? `Warning: ${warnings.join('; ')}` : undefined,
        }
    } catch (err) {
        const result = buildDirectorySyncResult(accumulator.toResult(), warnings)
        const outcome = sftpOperationOutcome(err)
        const timedOut = err instanceof SftpOperationTimeoutError || outcome.timeout !== undefined
        return {
            ...result,
            success: false,
            operationStatus: 'failed',
            ...(!options.dryRun || err instanceof SftpTraversalLimitError || outcome.failureStage === 'preflight'
                ? outcome
                : {}),
            cancelled:
                Boolean(
                    options.signal?.aborted && !timedOut && !(options.signal.reason instanceof SessionChangedError)
                ) || undefined,
            timedOut: timedOut || undefined,
            stats: { ...result.stats!, failed: Math.max(1, result.stats!.failed) },
            output: [result.output, err instanceof Error ? err.message : String(err)].filter(Boolean).join('; '),
        }
    } finally {
        timings.operation ??= Date.now() - operationStartedAt
    }
}

/**
 * 递归上传目录
 */
async function uploadDirectory(
    alias: string,
    localPath: string,
    remotePath: string,
    exclude?: string[],
    sharedSftp?: SFTPWrapper,
    followSymlinks: boolean = false,
    traversal: SftpTraversalState = { files: 0, directories: 0, bytes: 0 },
    depth: number = 0,
    signal?: AbortSignal,
    relativeBase: string = '',
    style: 'posix' | 'win32' | 'sftp-posix' = 'posix',
    inspectNames?: (parent: string, names: string[]) => void,
    accumulator: DirectoryTransferAccumulator = new DirectoryTransferAccumulator(),
    deadline?: number,
    onProgress?: (progress: TransferProgress) => void,
    throttle?: (bytes: number) => Promise<void>,
    onDispatch?: () => void
): Promise<DirectoryTransferResult> {
    throwIfAborted(signal)

    recordSftpDirectory(traversal, depth, localPath)
    const realPath = fs.realpathSync(localPath)
    const readOnly = Boolean(inspectNames || traversal.preview)
    const ownSftp = !sharedSftp && !inspectNames
    const sftp = inspectNames
        ? undefined
        : (sharedSftp ?? (await getSftpWithinDeadline(alias, remainingSftpTimeout(deadline, signal), signal)))
    const activeDirectories = (traversal.activeDirectories ??= new Set())
    if (activeDirectories.has(realPath)) {
        accumulator.addSkippedSymlink()
        if (ownSftp) {
            sftp!.end()
        }
        return accumulator.toResult()
    }
    activeDirectories.add(realPath)

    try {
        validateLocalPathAgainstAllowList(localPath)
        remainingSftpTimeout(deadline, signal)
        if (traversal.preview) {
            const exists = await sftpDirectoryExists(sftp!, remoteNormalize(style, remotePath), deadline, signal)
            if (depth === 0) {
                traversal.preview.remoteTargetExists = exists
            }
        } else if (!readOnly) {
            await mkdir(
                alias,
                remotePath,
                true,
                sftp,
                remainingSftpTimeout(deadline, signal),
                style,
                signal,
                onDispatch
            )
        }
        throwIfAborted(signal)

        const items = fs.readdirSync(localPath)
        // 先分类：目录串行（递归会自己并发文件）；文件并发上传，避免单 SSH session 上 channel 过多
        const subDirItems: string[] = []
        const fileItems: string[] = []
        for (const item of items) {
            if (readOnly) {
                remainingSftpTimeout(deadline, signal)
            }
            const itemRelativePath = relativeBase ? `${relativeBase}/${item}` : item
            if (matchesDirectoryExclude(itemRelativePath, exclude)) {
                continue
            }
            const itemLocalPath = path.join(localPath, item)
            const stats = followSymlinks ? fs.statSync(itemLocalPath) : fs.lstatSync(itemLocalPath)
            if (matchesDirectoryExclude(itemRelativePath, exclude, stats.isDirectory())) {
                continue
            }
            if (!followSymlinks && stats.isSymbolicLink()) {
                if (!readOnly) {
                    console.warn(`[ssh_sync] skipping symlink: ${itemLocalPath}`)
                }
                accumulator.addSkippedSymlink()
                continue
            }
            if (stats.isDirectory()) {
                if (activeDirectories.has(fs.realpathSync(itemLocalPath))) {
                    accumulator.addSkippedSymlink()
                    continue
                }
                subDirItems.push(item)
            } else if (stats.isFile()) {
                recordSftpFile(traversal, stats.size, depth, itemLocalPath, itemRelativePath)
                fileItems.push(item)
            } else {
                accumulator.addSkippedUnsupported(itemRelativePath)
            }
        }

        if (inspectNames) {
            inspectNames(remotePath, [...subDirItems, ...fileItems])
        } else if (!readOnly) {
            // 文件并发上传
            await runWithConcurrency(fileItems, SFTP_PARALLEL_LIMIT, async (name) => {
                const itemLocalPath = path.join(localPath, name)
                const itemRemotePath = remoteJoin(style, remotePath, name)
                const existed = await sftpExists(sftp!, itemRemotePath, remainingSftpTimeout(deadline, signal), signal)
                try {
                    const { size } = await uploadFile(
                        alias,
                        itemLocalPath,
                        itemRemotePath,
                        onProgress,
                        sftp,
                        undefined,
                        signal,
                        followSymlinks,
                        false,
                        remainingSftpTimeout(deadline, signal),
                        limitSftpPayload(traversal, itemLocalPath, throttle),
                        onDispatch
                    )
                    accumulator.addFile(size, existed)
                } catch (error) {
                    accumulator.addFailed()
                    throw error
                }
            })
        }

        // 子目录串行递归
        for (const item of subDirItems) {
            const itemLocalPath = path.join(localPath, item)
            const itemRemotePath = remoteJoin(style, remotePath, item)
            await uploadDirectory(
                alias,
                itemLocalPath,
                itemRemotePath,
                exclude,
                sftp,
                followSymlinks,
                traversal,
                depth + 1,
                signal,
                relativeBase ? `${relativeBase}/${item}` : item,
                style,
                inspectNames,
                accumulator,
                deadline,
                onProgress,
                throttle,
                onDispatch
            )
        }
    } finally {
        activeDirectories.delete(realPath)
        if (ownSftp) {
            sftp!.end()
        }
    }

    return accumulator.toResult()
}

/**
 * 递归下载目录
 */
async function downloadDirectory(
    alias: string,
    remotePath: string,
    localPath: string,
    exclude?: string[],
    sharedSftp?: SFTPWrapper,
    traversal: SftpTraversalState = { files: 0, directories: 0, bytes: 0 },
    depth: number = 0,
    signal?: AbortSignal,
    relativeBase: string = '',
    style: 'posix' | 'win32' | 'sftp-posix' = 'posix',
    accumulator: DirectoryTransferAccumulator = new DirectoryTransferAccumulator(),
    deadline?: number,
    onProgress?: (progress: TransferProgress) => void,
    throttle?: (bytes: number) => Promise<void>,
    onDispatch?: () => void
): Promise<DirectoryTransferResult> {
    let checkingRootEntries = process.platform === 'win32' && depth === 0
    let ownedSftp: SFTPWrapper | undefined
    try {
        throwIfAborted(signal)
        recordSftpDirectory(traversal, depth, remotePath)
        const sftp =
            sharedSftp ??
            (ownedSftp = await getSftpWithinDeadline(alias, remainingSftpTimeout(deadline, signal), signal))
        validateLocalPathAgainstAllowList(localPath)
        const items = await listDir(
            alias,
            remotePath,
            true,
            sftp,
            remainingSftpTimeout(deadline, signal),
            style,
            signal
        )
        throwIfAborted(signal)
        if (process.platform === 'win32') {
            const remoteNames: string[] = []
            for (const item of items) {
                const relativeName = relativeBase ? `${relativeBase}/${item.name}` : item.name
                if (
                    matchesDirectoryExclude(relativeName, exclude, item.isDirectory) ||
                    (!item.isDirectory && !item.isFile)
                ) {
                    continue
                }
                if (
                    /[<>:"/\\|?*]/.test(item.name) ||
                    [...item.name].some((char) => char.charCodeAt(0) < 32) ||
                    /[. ]$/.test(item.name) ||
                    /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i.test(item.name)
                ) {
                    throw new Error(`Remote entry cannot be represented as a Windows filename: ${relativeName}`)
                }
                remoteNames.push(item.name)
            }
            await verifyWindowsDownloadNames(localPath, remoteNames, deadline, signal)
        }
        remainingSftpTimeout(deadline, signal)
        checkingRootEntries = false
        validateLocalPathAgainstAllowList(localPath)
        if (fs.existsSync(localPath)) {
            if (!fs.statSync(localPath).isDirectory()) {
                throw new Error(`Local path exists and is not a directory: ${localPath}`)
            }
        } else if (!traversal.preview) {
            fs.mkdirSync(localPath, { recursive: true })
            onDispatch?.()
        }
        // 分类：文件并发下载,目录串行递归
        const fileItems: typeof items = []
        const dirItems: typeof items = []
        const symlinkItems: typeof items = []
        for (const item of items) {
            if (traversal.preview) {
                remainingSftpTimeout(deadline, signal)
            }
            const itemRelativePath = relativeBase ? `${relativeBase}/${item.name}` : item.name
            if (matchesDirectoryExclude(itemRelativePath, exclude, item.isDirectory)) {
                continue
            }
            if (item.isDirectory) {
                dirItems.push(item)
            } else if (item.isFile) {
                if (traversal.preview) {
                    const target = path.join(localPath, item.name)
                    validateLocalPathAgainstAllowList(target)
                    await existingDownloadTargetMode(target)
                }
                recordSftpFile(traversal, item.size, depth, item.path, itemRelativePath)
                fileItems.push(item)
            } else if (item.isSymlink) {
                symlinkItems.push(item)
            } else {
                accumulator.addSkippedUnsupported(itemRelativePath)
            }
        }

        if (!traversal.preview) {
            await runWithConcurrency(fileItems, SFTP_PARALLEL_LIMIT, async (item) => {
                const itemLocalPath = path.join(localPath, item.name)
                const existed = fs.existsSync(itemLocalPath)
                try {
                    const { size } = await downloadFile(
                        alias,
                        item.path,
                        itemLocalPath,
                        onProgress,
                        sftp,
                        signal,
                        remainingSftpTimeout(deadline, signal),
                        limitSftpPayload(traversal, item.path, throttle),
                        onDispatch
                    )
                    accumulator.addFile(size, existed)
                } catch (error) {
                    accumulator.addFailed()
                    throw error
                }
            })
        }

        for (const item of dirItems) {
            const itemLocalPath = path.join(localPath, item.name)
            await downloadDirectory(
                alias,
                item.path,
                itemLocalPath,
                exclude,
                sftp,
                traversal,
                depth + 1,
                signal,
                relativeBase ? `${relativeBase}/${item.name}` : item.name,
                style,
                accumulator,
                deadline,
                onProgress,
                throttle,
                onDispatch
            )
        }

        for (const item of symlinkItems) {
            if (!traversal.preview) {
                console.warn(`[ssh_sync] skipping remote symlink: ${item.path}`)
            }
            accumulator.addSkippedSymlink()
        }
    } catch (error) {
        if (!checkingRootEntries) {
            throw error
        }
        throw syncPreflightError(error)
    } finally {
        ownedSftp?.end()
    }

    return accumulator.toResult()
}
