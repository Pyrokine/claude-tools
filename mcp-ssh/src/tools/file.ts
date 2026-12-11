/**
 * 文件操作工具组
 *
 * ssh_upload, ssh_download, ssh_read_file, ssh_write_file,
 * ssh_list_dir, ssh_file_info, ssh_mkdir, ssh_sync
 */

import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import type { RequestHandlerExtra } from '@modelcontextprotocol/sdk/shared/protocol.js'
import type { ServerNotification, ServerRequest } from '@modelcontextprotocol/sdk/types.js'
import { randomBytes } from 'crypto'
import * as fs from 'fs'
import * as path from 'path'
import { z } from 'zod'
import {
    compareDirectoryManifests,
    createEmptyDirectoryManifest,
    createLocalDirectoryManifest,
    createOpenSshDirectoryManifest,
    createRemoteDirectoryManifest,
    DIRECTORY_VERIFY_DEFAULT_MAX_FILE_BYTES,
    DIRECTORY_VERIFY_DEFAULT_MAX_TOTAL_BYTES,
    DIRECTORY_VERIFY_MAX_ENTRIES,
    DIRECTORY_VERIFY_MAX_FILE_BYTES,
    DIRECTORY_VERIFY_MAX_TOTAL_BYTES,
    type DirectoryManifest,
    type DirectoryVerificationControl,
    type DirectoryVerifyRequest,
    matchesDirectoryExclude,
    remainingVerificationTimeout,
} from '../directory-verification.js'
import { FILE_CREATE_MODE_MASK, formatFileMode, parseExpectedFileMode } from '../file-mode.js'
import * as fileOps from '../file-ops.js'
import { quotePowershell, remoteDirname, remoteJoin, remoteShellPath, sftpPath } from '../remote-platform.js'
import { SessionChangedError, sessionManager } from '../session-manager.js'
import {
    normalizeSftpOperationTimeout,
    sftpOperationOutcome,
    SftpOperationTimeoutError,
    withSftpOperationTimeout,
} from '../sftp-timeout.js'
import { buildTransferOutcome } from '../transfer-outcome.js'
import type { RemotePathStyle, SyncOperationResult, TransferProgress } from '../types.js'
import { operationTimeoutSchema } from './schema.js'
import { errorResult, escapeShellArg, formatError, formatResult } from './utils.js'

// ========== Schemas ==========

const uploadSchema = z.object({
    alias: z.string().describe('连接别名'),
    localPath: z.string().describe('本地文件路径'),
    remotePath: z.string().describe('远程目标路径'),
    atomic: z.boolean().optional().describe('是否先上传到同目录临时文件，校验后 rename 到目标路径'),
    verifyOwner: z.union([z.string(), z.number()]).optional().describe('上传后校验远端 owner（用户名或 uid）'),
    verifyMode: z.string().optional().describe('上传后校验远端权限，例如 0644、4755 或 -rwsr-xr-x'),
    verifyMd5: z.boolean().optional().describe('上传后比对本地和远端 MD5'),
    verifySize: z.boolean().optional().describe('上传后校验文件大小'),
    verifyMtime: z.boolean().optional().describe('上传后返回并比较本地和远端 mtime'),
    timeout: operationTimeoutSchema.optional(),
})

const downloadSchema = z.object({
    alias: z.string().describe('连接别名'),
    remotePath: z.string().describe('远程文件路径'),
    localPath: z.string().describe('本地保存路径'),
    timeout: operationTimeoutSchema.optional(),
})

const readFileSchema = z.object({
    alias: z.string().describe('连接别名'),
    remotePath: z.string().describe('远程文件路径'),
    maxBytes: z
        .number()
        .int()
        .positive()
        .max(fileOps.HARD_READ_FILE_MAX_BYTES)
        .optional()
        .describe('最大读取字节数，默认 1MB，最大 16MB'),
    offset: z
        .number()
        .int()
        .nonnegative()
        .optional()
        .describe('从 UTF-8 或 UTF-16 字符边界的字节偏移读取，与 tail/lineRange 互斥；使用上次返回的 next_offset'),
    tail: z.boolean().optional().describe('读取文件尾部 maxBytes 字节，与 offset/lineRange 互斥'),
    lineRange: z
        .string()
        .optional()
        .describe('通过 SFTP 按行号读取，格式为 "start-end" 或 "start"，与 offset/tail 互斥'),
    encoding: z
        .enum(['auto', 'utf8', 'utf16le', 'utf16be', 'gbk'])
        .optional()
        .describe('文本编码；auto 在文件起始处检测 UTF-16 BOM，否则用 UTF-8'),
    binary: z.boolean().optional().describe('无损 base64 输出，不执行文本解码'),
    timeout: operationTimeoutSchema
        .optional()
        .describe('每个 SFTP 操作的超时（毫秒），默认 600000；返回 failureStage=sftp_acquisition、stat 或 read'),
})

const writeFileSchema = z.object({
    alias: z.string().describe('连接别名'),
    remotePath: z.string().describe('远程文件路径'),
    content: z.string().describe('要写入的内容'),
    append: z.boolean().optional().describe('是否追加模式，默认覆盖'),
    mode: z
        .string()
        .regex(/^0?[0-7]{3}$/, 'mode must be a three- or four-digit octal value between 0000 and 0777')
        .optional()
        .describe('仅限 POSIX 新文件，例如 0600；已有目标或 append=true 会被拒绝，权限核实后才写入内容'),
    timeout: operationTimeoutSchema.optional(),
})

function compareDirectoryTimes(left: string, right: string): number {
    const milliseconds = Date.parse(left) - Date.parse(right)
    if (milliseconds !== 0) {
        return milliseconds
    }
    // 保留 ISO 8601 的亚毫秒部分，避免 Date.parse 截断时间边界
    const [leftFraction, rightFraction] = [left, right].map((value) =>
        (value.match(/\.(?<fraction>\d+)/)?.groups?.fraction.slice(3) ?? '').replace(/0+$/, '')
    )
    return leftFraction < rightFraction ? -1 : leftFraction > rightFraction ? 1 : 0
}

const listDirSchema = z
    .object({
        alias: z.string().describe('连接别名'),
        remotePath: z.string().describe('远程目录路径'),
        showHidden: z.boolean().optional().describe('是否显示隐藏文件'),
        namePattern: z.string().optional().describe('名称通配模式，复用同步 exclude 的 * 和 ? 规则，区分大小写'),
        modifiedAfter: z.iso
            .datetime({ offset: true })
            .optional()
            .describe('修改时间下界，包含；使用带时区的 ISO 8601 时间'),
        modifiedBefore: z.iso
            .datetime({ offset: true })
            .optional()
            .describe('修改时间上界，不包含；使用带时区的 ISO 8601 时间'),
        offset: z.number().int().nonnegative().optional().describe('筛选并排序后的条目偏移，默认 0'),
        limit: z.number().int().positive().optional().describe('单页最多条数，使用任一新参数时默认 100'),
        maxBytes: z
            .number()
            .int()
            .positive()
            .optional()
            .describe('响应 JSON 文本的 UTF-8 字节预算，包含分页元数据；使用任一新参数时默认 65536'),
        timeout: operationTimeoutSchema.optional(),
    })
    .refine(
        (args) =>
            args.modifiedAfter === undefined ||
            args.modifiedBefore === undefined ||
            compareDirectoryTimes(args.modifiedAfter, args.modifiedBefore) <= 0,
        { message: 'modifiedAfter must be at or before modifiedBefore', path: ['modifiedAfter'] }
    )

const fileInfoSchema = z.object({
    alias: z.string().describe('连接别名'),
    remotePath: z.string().describe('远程路径'),
    timeout: operationTimeoutSchema.optional(),
})

const mkdirSchema = z.object({
    alias: z.string().describe('连接别名'),
    remotePath: z.string().describe('远程目录路径'),
    recursive: z.boolean().optional().describe('是否递归创建，默认 false'),
    timeout: operationTimeoutSchema.optional(),
})

const syncSchema = z.object({
    alias: z.string().describe('连接别名'),
    localPath: z.string().describe('本地路径'),
    remotePath: z.string().describe('远程路径'),
    direction: z.enum(['upload', 'download']).describe('同步方向：upload（本地到远程）或 download（远程到本地）'),
    delete: z.boolean().optional().describe('删除目标端多余文件（类似 rsync --delete）'),
    dryRun: z
        .boolean()
        .optional()
        .describe('只读预览；SFTP 目录预览返回匹配文件、预计字节及当次服务端上限 preview.maxFiles 和 preview.maxBytes'),
    background: z.boolean().optional().describe('显式启动后台同步并返回 operationId，省略时等待同步完成'),
    preserveOwnerGroup: z.boolean().optional().describe('rsync 默认保留源属主和属组，设为 false 使用目标端归属规则'),
    exclude: z.array(z.string()).optional().describe('排除模式列表（支持 * 和 ? 通配符）'),
    recursive: z.boolean().optional().describe('递归同步目录，默认 true'),
    followSymlinks: z
        .boolean()
        .optional()
        .describe('upload 时是否跟随本地 symlink，默认 false（跳过 symlink 并 warn，避免上传链接目标内容）'),
    preflightTimeout: z.number().int().positive().max(60000).optional().describe('传输能力预检超时，默认 10000ms'),
    connectTimeout: z.number().int().positive().max(120000).optional().describe('rsync SSH 连接超时，默认 30000ms'),
    operationTimeout: z
        .number()
        .int()
        .positive()
        .max(3600000)
        .optional()
        .describe('同步总期限（含预检、传输、校验），默认 600000 ms；宿主请求期限独立生效'),
    bandwidthLimitKiBps: z
        .number()
        .int()
        .positive()
        .optional()
        .describe('本次同步的总传输速率上限，单位 KiB/s（1 KiB = 1024 bytes），适用于 rsync/SFTP，默认不限速'),
    verifyOwner: z
        .union([z.string(), z.number()])
        .optional()
        .describe('仅非 dryRun 单文件 upload 校验远端 owner（用户名或 uid），目录用 verify.owner'),
    verifyMode: z
        .string()
        .optional()
        .describe('仅非 dryRun 单文件 upload 校验远端权限，例如 0644、4755 或 -rwsr-xr-x，目录用 verify.mode'),
    verify: z
        .object({
            count: z.boolean().optional().describe('校验目录条目数'),
            sha256: z
                .boolean()
                .optional()
                .describe('显式启用文件 SHA-256 或目录 SHA-256 root manifest 校验，默认 false'),
            sha256Method: z
                .literal('remote')
                .optional()
                .describe('单文件 SHA-256 在 POSIX 远端计算，只传回摘要；Shell 和 SFTP 必须看到同一绝对路径'),
            owner: z.boolean().optional().describe('逐项校验 owner'),
            mode: z.boolean().optional().describe('逐项校验 POSIX mode；Windows 不支持'),
            aclSddl: z
                .string()
                .min(1)
                .max(8192)
                .optional()
                .describe('Windows 远端文件或目录根路径的预期 DACL SDDL，独立于 POSIX mode/owner'),
            deletions: z.boolean().optional().describe('校验请求删除后没有额外条目'),
            staleFiles: z.boolean().optional().describe('校验没有旧文件残留'),
            maxEntries: z
                .number()
                .int()
                .positive()
                .max(DIRECTORY_VERIFY_MAX_ENTRIES)
                .optional()
                .describe('目录校验最大条目数，默认 10000，最大 50000'),
            maxFileBytes: z
                .number()
                .int()
                .positive()
                .max(DIRECTORY_VERIFY_MAX_FILE_BYTES)
                .optional()
                .describe('SHA-256 校验的单文件字节上限，默认 256MB，最大 4GB'),
            maxTotalBytes: z
                .number()
                .int()
                .positive()
                .max(DIRECTORY_VERIFY_MAX_TOTAL_BYTES)
                .optional()
                .describe('SHA-256 校验的总字节上限，默认 1GB，最大 16GB'),
        })
        .optional()
        .describe('有界文件或目录校验；count/deletions/staleFiles 仅适用于目录，未传时不执行额外远端扫描'),
})

// ========== Handlers ==========

const LARGE_UPLOAD_THRESHOLD = 100 * 1024 * 1024

type LocalPathProbe = ReturnType<typeof fileOps.probeLocalPath>
type VerificationFailureStage =
    | 'verification_timeout'
    | 'verification_cancelled'
    | 'verification_session_changed'
    | 'remote_probe'
    | 'remote_hash'
    | 'remote_manifest_command'
    | 'remote_manifest_output'
    | 'remote_manifest_parse'
    | 'local_manifest'

class VerificationStageError extends Error {
    constructor(
        readonly failureStage: VerificationFailureStage,
        message: string,
        readonly retryable: boolean,
        readonly details?: Record<string, unknown>
    ) {
        super(message)
        this.name = 'VerificationStageError'
    }
}

function formatFileOperationError(error: unknown) {
    const operationOutcome = sftpOperationOutcome(error)
    if (Object.keys(operationOutcome).length === 0) {
        return formatError(error)
    }
    return {
        ...formatResult({
            success: false,
            ...operationOutcome,
            error: error instanceof Error ? error.message : String(error),
        }),
        isError: true,
    }
}

function verificationErrorDetails(error: unknown): Record<string, unknown> {
    if (error instanceof VerificationStageError) {
        return {
            kind: 'error',
            failureStage: error.failureStage,
            error: error.message,
            retryable: error.retryable,
            ...error.details,
        }
    }
    return {
        kind: 'error',
        failureStage: 'remote_probe',
        error: error instanceof Error ? error.message : String(error),
        retryable: false,
    }
}

function syncInterruption(error: unknown, control: DirectoryVerificationControl) {
    const { signal, deadline } = control
    const reason = signal.aborted ? signal.reason : error
    const timedOut =
        reason instanceof SftpOperationTimeoutError ||
        typeof sftpOperationOutcome(reason).timeout === 'number' ||
        (!signal.aborted && Date.now() >= deadline)
    return {
        cancelled: (signal.aborted && !timedOut && !(reason instanceof SessionChangedError)) || undefined,
        timedOut: timedOut || undefined,
    }
}

function syncVerificationError(error: unknown, control: DirectoryVerificationControl): unknown {
    const interruption = syncInterruption(error, control)
    if (interruption.timedOut) {
        return new VerificationStageError(
            'verification_timeout',
            'Sync verification exceeded the operation timeout',
            true,
            {
                status: 'unknown',
                timedOut: true,
                cause: error instanceof Error ? error.message : String(error),
            }
        )
    }
    if (interruption.cancelled) {
        return new VerificationStageError('verification_cancelled', 'Sync verification was cancelled', false, {
            status: 'unknown',
            cancelled: true,
        })
    }
    if (control.signal.reason instanceof SessionChangedError) {
        return new VerificationStageError('verification_session_changed', control.signal.reason.message, false, {
            status: 'unknown',
        })
    }
    return error
}

function summarizeLocalPathProbe(probe: LocalPathProbe): Record<string, unknown> {
    const summary: Record<string, unknown> = {
        exists: probe.exists,
        allowList: probe.allowList,
    }
    if ('size' in probe) {
        summary.size = probe.size
    }
    if ('mode' in probe) {
        summary.mode = probe.mode
    }
    if ('modeValue' in probe) {
        summary.modeValue = probe.modeValue
    }
    if ('mtimeMs' in probe) {
        summary.mtimeMs = probe.mtimeMs
    }
    if ('isSymlink' in probe) {
        summary.isSymlink = probe.isSymlink
    }
    if ('isDirectory' in probe) {
        summary.isDirectory = probe.isDirectory
    }
    if ('isFile' in probe) {
        summary.isFile = probe.isFile
    }
    return summary
}

function uploadPathError(code: string, message: string, diagnostics: Record<string, unknown>) {
    return formatResult({
        success: false,
        code,
        error: message,
        diagnostics,
    })
}

function normalizeRemotePath(alias: string, remotePath: string): string {
    return sftpPath(remotePath, sessionManager.getRemotePathStyle(alias))
}

async function probeRemoteParent(alias: string, remotePath: string, timeout?: number, signal?: AbortSignal) {
    const parent = remoteDirname(sessionManager.getRemotePathStyle(alias), remotePath)
    const probeMethod = sessionManager.getOpenSshConnection(alias) ? ('openssh' as const) : ('sftp' as const)
    try {
        const result = await probeRemoteFile(alias, parent, timeout, signal)
        return {
            exists: result.exists,
            isDirectory: result.exists ? result.isDirectory : false,
            probeMethod,
        }
    } catch (error) {
        return { error: error instanceof Error ? error.message : String(error), probeMethod }
    }
}

function boundedDiagnostic(
    value: string,
    maxBytes: number = 2048
): { text: string; bytes: number; truncated: boolean } {
    const buffer = Buffer.from(value, 'utf8')
    if (buffer.length <= maxBytes) {
        return { text: value, bytes: buffer.length, truncated: false }
    }
    return {
        text: buffer.subarray(0, maxBytes).toString('utf8'),
        bytes: buffer.length,
        truncated: true,
    }
}

function commandFailureDetails(result: Awaited<ReturnType<typeof sessionManager.exec>>): Record<string, unknown> {
    const stderr = boundedDiagnostic(result.stderr)
    const stdout = boundedDiagnostic(result.stdout)
    return {
        exitCode: result.exitCode,
        failureKind: result.failureKind,
        timedOut: result.timedOut,
        stdout: stdout.text || undefined,
        stdoutBytes: result.stdoutBytes ?? stdout.bytes,
        stdoutTruncated: result.stdoutTruncated || stdout.truncated || undefined,
        stderr: stderr.text || undefined,
        stderrBytes: result.stderrBytes ?? stderr.bytes,
        stderrTruncated: result.stderrTruncated || stderr.truncated || undefined,
    }
}

async function readVerificationDigests(
    readLocal: (signal: AbortSignal) => Promise<string>,
    readRemote: (signal: AbortSignal) => Promise<string>,
    parentSignal?: AbortSignal
): Promise<[string, string]> {
    const controller = new AbortController()
    const signal = parentSignal ? AbortSignal.any([parentSignal, controller.signal]) : controller.signal
    const reads = [
        Promise.resolve().then(() => readLocal(signal)),
        Promise.resolve().then(() => readRemote(signal)),
    ] as const
    try {
        return await Promise.all(reads)
    } catch (error) {
        controller.abort(error)
        await Promise.allSettled(reads)
        throw error
    }
}

async function hashRemoteFileMd5(
    alias: string,
    remotePath: string,
    timeout?: number,
    signal?: AbortSignal
): Promise<string> {
    try {
        return await fileOps.hashRemoteFileDigest(alias, remotePath, 'md5', timeout, undefined, signal)
    } catch (error) {
        throw new VerificationStageError(
            'remote_probe',
            `Remote SFTP MD5 read failed: ${error instanceof Error ? error.message : String(error)}`,
            true,
            { operation: 'md5', probeMethod: 'sftp' }
        )
    }
}

async function resolveExpectedOwnerId(
    alias: string,
    owner: string | number,
    timeout: number = 10_000,
    signal?: AbortSignal
): Promise<string> {
    const ownerText = String(owner)
    if (/^\d+$/.test(ownerText)) {
        return ownerText
    }
    signal?.throwIfAborted()
    const result = await sessionManager.exec(alias, `id -u ${escapeShellArg(ownerText)}`, {
        timeout,
        signal,
        useLoginUser: true,
        maxOutputSize: 4096,
    })
    const ownerId = result.stdout.trim()
    if (!result.success || !/^\d+$/.test(ownerId)) {
        const detail = result.stderr.trim() || result.stdout.trim() || `exit code ${result.exitCode}`
        throw new VerificationStageError('remote_probe', `Remote owner lookup failed: ${detail}`, true, {
            operation: 'owner_lookup',
            ...commandFailureDetails(result),
        })
    }
    return ownerId
}

function isRemoteMissingError(error: unknown): boolean {
    if (!error || typeof error !== 'object') {
        return false
    }
    const code = 'code' in error ? (error as { code?: unknown }).code : undefined
    const message = error instanceof Error ? error.message : String(error)
    return code === 2 || code === 'ENOENT' || /no such file|^(?:file |remote path )?not found$/i.test(message)
}

async function probeRemoteFile(alias: string, remotePath: string, timeout: number = 10000, signal?: AbortSignal) {
    const probeMethod = sessionManager.getOpenSshConnection(alias) ? ('openssh' as const) : ('sftp' as const)
    let info: Awaited<ReturnType<typeof fileOps.getFileInfo>>
    try {
        info = await fileOps.getFileInfo(alias, remotePath, timeout, undefined, signal)
    } catch (error) {
        if (isRemoteMissingError(error)) {
            return { exists: false as const, remotePath, probeMethod }
        }
        throw new VerificationStageError(
            'remote_probe',
            `Remote file stat failed: ${error instanceof Error ? error.message : String(error)}`,
            true,
            { operation: 'stat', probeMethod, ...sftpOperationOutcome(error) }
        )
    }
    return {
        exists: true as const,
        remotePath,
        probeMethod,
        ownerName: undefined,
        ownerId: info.owner,
        groupName: undefined,
        groupId: info.group,
        mode: formatFileMode(info.mode),
        modeValue: info.mode,
        permissions: info.permissions,
        size: info.size,
        mtimeMs: info.mtime.getTime(),
        fileType: info.isDirectory
            ? 'directory'
            : info.isFile
              ? 'regular file'
              : info.isSymlink
                ? 'symbolic link'
                : 'other',
        isDirectory: info.isDirectory,
        isFile: info.isFile,
    }
}

async function buildUploadVerification(
    args: z.infer<typeof uploadSchema>,
    local: LocalPathProbe,
    verificationRemotePath: string,
    signal?: AbortSignal
): Promise<Record<string, unknown>> {
    signal?.throwIfAborted()
    const remote = await probeRemoteFile(args.alias, verificationRemotePath, args.timeout, signal)
    const checks: Record<string, unknown> = {}
    if (args.verifySize) {
        checks.size = local.exists && remote.exists ? local.size === remote.size : false
    }
    if (args.verifyMtime) {
        const mtimeDelta =
            local.exists && remote.exists ? Math.abs((local.mtimeMs ?? 0) - (remote.mtimeMs ?? 0)) : undefined
        checks.mtime = mtimeDelta !== undefined ? mtimeDelta < 2000 : false
    }
    if (args.verifyMode) {
        const expectedMode = normalizeExpectedMode(args.verifyMode)
        checks.mode = remote.exists && expectedMode !== undefined && remote.modeValue === expectedMode
    }
    if (args.verifyOwner !== undefined) {
        const expectedOwnerId = await resolveExpectedOwnerId(args.alias, args.verifyOwner, args.timeout, signal)
        checks.owner = remote.exists && String(remote.ownerId) === expectedOwnerId
    }
    if (args.verifyMd5 && local.exists) {
        signal?.throwIfAborted()
        const [localMd5, remoteMd5] = await readVerificationDigests(
            (digestSignal) => fileOps.hashLocalFile(local.resolvedPath, 'md5', args.timeout, undefined, digestSignal),
            (digestSignal) => hashRemoteFileMd5(args.alias, verificationRemotePath, args.timeout, digestSignal),
            signal
        )
        checks.md5 = remoteMd5 ? localMd5 === remoteMd5 : undefined
        return {
            expected: {
                owner: args.verifyOwner,
                mode: args.verifyMode ? displayExpectedMode(args.verifyMode) : undefined,
                size: args.verifySize && local.exists ? local.size : undefined,
                mtimeMs: args.verifyMtime && local.exists ? local.mtimeMs : undefined,
                md5: localMd5,
            },
            actual: { ...remote, md5: remoteMd5 },
            local: { ...summarizeLocalPathProbe(local), md5: localMd5 },
            remote: { ...remote, md5: remoteMd5 },
            checks,
        }
    }
    return {
        expected: {
            owner: args.verifyOwner,
            mode: args.verifyMode ? displayExpectedMode(args.verifyMode) : undefined,
            size: args.verifySize && local.exists ? local.size : undefined,
            mtimeMs: args.verifyMtime && local.exists ? local.mtimeMs : undefined,
        },
        actual: remote,
        local: summarizeLocalPathProbe(local),
        remote,
        checks,
    }
}

function normalizeExpectedMode(mode: string): number | undefined {
    return parseExpectedFileMode(mode)
}

function displayExpectedMode(mode: string): string | undefined {
    const parsed = normalizeExpectedMode(mode)
    return parsed === undefined ? undefined : formatFileMode(parsed)
}

async function buildSyncVerificationChecks(
    args: z.infer<typeof syncSchema>,
    remote: Awaited<ReturnType<typeof probeRemoteFile>>,
    timeout: number,
    signal?: AbortSignal
): Promise<Record<string, boolean>> {
    const checks: Record<string, boolean> = {}
    if (args.verifyOwner !== undefined) {
        const expectedOwnerId = await resolveExpectedOwnerId(args.alias, args.verifyOwner, timeout, signal)
        checks.owner = remote.exists && String(remote.ownerId) === expectedOwnerId
    }
    if (args.verifyMode !== undefined) {
        const expectedMode = normalizeExpectedMode(args.verifyMode)
        checks.mode = remote.exists && expectedMode !== undefined && remote.modeValue === expectedMode
    }
    return checks
}

async function resolveSyncUploadVerificationPath(
    args: z.infer<typeof syncSchema>,
    local: ReturnType<typeof fileOps.probeLocalPath>,
    timeout: number,
    signal?: AbortSignal
): Promise<string> {
    const requestedRemote = await probeRemoteFile(args.alias, args.remotePath, timeout, signal)
    if (requestedRemote.exists && requestedRemote.isDirectory) {
        return remoteJoin(
            sessionManager.getRemotePathStyle(args.alias),
            args.remotePath,
            path.basename(local.expandedPath)
        )
    }
    if (!requestedRemote.exists && args.remotePath.endsWith('/')) {
        return remoteJoin(
            sessionManager.getRemotePathStyle(args.alias),
            args.remotePath,
            path.basename(local.expandedPath)
        )
    }
    return args.remotePath
}

async function buildSyncUploadVerification(
    args: z.infer<typeof syncSchema>,
    local: ReturnType<typeof fileOps.probeLocalPath>,
    control: DirectoryVerificationControl
): Promise<Record<string, unknown> | undefined> {
    if (args.verifyOwner === undefined && args.verifyMode === undefined) {
        return undefined
    }
    if (args.direction !== 'upload' || args.dryRun) {
        return {
            kind: 'owner_mode',
            skipped: true,
            reason: 'verifyOwner/verifyMode 只在非 dryRun 的 upload 场景校验远端 owner/mode',
        }
    }
    if (!local.exists || !local.isFile) {
        return {
            kind: 'owner_mode',
            skipped: true,
            reason: 'verifyOwner/verifyMode 只对单文件 upload 做后置校验，目录同步不会递归扫描远端权限',
            suggestion: '目录权限校验请使用 verify.owner 或 verify.mode',
        }
    }
    const verificationRemotePath = await resolveSyncUploadVerificationPath(
        args,
        local,
        remainingVerificationTimeout(control),
        control.signal
    )
    const remote = await probeRemoteFile(
        args.alias,
        verificationRemotePath,
        remainingVerificationTimeout(control),
        control.signal
    )
    const checks = await buildSyncVerificationChecks(
        args,
        remote,
        remainingVerificationTimeout(control),
        control.signal
    )
    remainingVerificationTimeout(control)
    const matched = Object.values(checks).every(Boolean)
    return {
        kind: 'owner_mode',
        matched,
        expected: {
            owner: args.verifyOwner,
            mode: args.verifyMode,
            normalizedMode: args.verifyMode ? displayExpectedMode(args.verifyMode) : undefined,
        },
        requestedRemotePath: args.remotePath,
        remote,
        checks,
        suggestion: matched
            ? undefined
            : '同步已完成，但远端 owner/mode 与期望不一致；工具不会自动 chown/chmod，请按需用 ssh_exec 显式处理权限',
    }
}

async function captureRemoteDirectoryManifest(
    alias: string,
    remotePath: string,
    request: DirectoryVerifyRequest,
    exclude: string[] | undefined,
    followSymlinks: boolean | undefined,
    control: DirectoryVerificationControl
): Promise<DirectoryManifest> {
    const timeout = remainingVerificationTimeout(control)
    const connection = sessionManager.getOpenSshConnection(alias)
    if (connection) {
        return createOpenSshDirectoryManifest(
            connection,
            remotePath,
            request,
            timeout,
            exclude,
            followSymlinks,
            control
        )
    }
    const requestSftp = sessionManager.getSftp(alias)
    const sftp = await withSftpOperationTimeout(
        requestSftp,
        timeout,
        () => {
            void requestSftp.then(
                (late) => late.end(),
                () => undefined
            )
        },
        control.signal
    )
    try {
        const remaining = remainingVerificationTimeout(control)
        return await withSftpOperationTimeout(
            createRemoteDirectoryManifest(
                sftp,
                remotePath,
                request,
                exclude,
                followSymlinks,
                sessionManager.getRemotePathStyle(alias),
                control
            ),
            remaining,
            () => sftp.end(),
            control.signal
        )
    } catch (error) {
        throw new VerificationStageError(
            'remote_manifest_output',
            error instanceof Error ? error.message : String(error),
            true
        )
    } finally {
        sftp.end()
    }
}

function directoryVerificationFollowsSymlinks(args: z.infer<typeof syncSchema>): boolean {
    return args.direction === 'upload' && args.followSymlinks === true
}

function deletionManifestRequest(request: DirectoryVerifyRequest): DirectoryVerifyRequest {
    return {
        ...request,
        count: false,
        sha256: false,
        owner: false,
        mode: false,
        deletions: false,
        staleFiles: false,
    }
}

async function captureDeletionBaseline(
    args: z.infer<typeof syncSchema>,
    control: DirectoryVerificationControl
): Promise<DirectoryManifest | undefined> {
    if (!args.verify?.deletions || args.dryRun) {
        return undefined
    }
    remainingVerificationTimeout(control)
    const request = deletionManifestRequest(args.verify)
    if (args.direction === 'upload') {
        const remote = await probeRemoteFile(
            args.alias,
            args.remotePath,
            remainingVerificationTimeout(control),
            control.signal
        )
        if (!remote.exists) {
            return createEmptyDirectoryManifest()
        }
        if (!remote.isDirectory) {
            throw new VerificationStageError(
                'remote_probe',
                'deletion verification requires the remote destination to be a directory',
                false,
                { remotePath: args.remotePath, fileType: remote.fileType }
            )
        }
        return captureRemoteDirectoryManifest(
            args.alias,
            args.remotePath,
            request,
            args.exclude,
            directoryVerificationFollowsSymlinks(args),
            control
        )
    }

    const local = fileOps.probeLocalPath(args.localPath)
    if (!local.exists) {
        return createEmptyDirectoryManifest()
    }
    if (!local.isDirectory) {
        throw new VerificationStageError(
            'local_manifest',
            'deletion verification requires the local destination to be a directory',
            false,
            { localPath: args.localPath }
        )
    }
    try {
        return await createLocalDirectoryManifest(
            local.resolvedPath,
            request,
            args.exclude,
            directoryVerificationFollowsSymlinks(args),
            control
        )
    } catch (error) {
        throw new VerificationStageError(
            'local_manifest',
            error instanceof Error ? error.message : String(error),
            false
        )
    }
}

async function computeRemoteSha256(
    alias: string,
    remotePath: string,
    size: number,
    control: DirectoryVerificationControl
): Promise<string> {
    const timeout = remainingVerificationTimeout(control)
    const readCompleted = 'mcp-ssh:sha256-read-complete'
    // 分别确认有界读取与摘要计算完成，管道末端的成功不能替代读取结果
    const command =
        `{ head -c ${size + 1} && printf '%s\\n' ${escapeShellArg(readCompleted)} >&2; } ` +
        `< ${escapeShellArg(remotePath)} | sha256sum`
    const result = await sessionManager.exec(alias, command, {
        useLoginUser: true,
        skipSessionEnv: true,
        timeout,
        signal: control.signal,
        maxOutputSize: 512,
    })
    if (result.timedOut || result.failureKind === 'timeout') {
        throw new SftpOperationTimeoutError(timeout)
    }
    remainingVerificationTimeout(control)
    const digest = /^(?<digest>[0-9a-f]{64})[ \t]+-$/u.exec(result.stdout.trim())?.groups?.digest
    if (
        !result.success ||
        result.stdoutTruncated ||
        result.stderrTruncated ||
        !digest ||
        result.stderr.trim() !== readCompleted
    ) {
        throw new VerificationStageError(
            'remote_hash',
            'Remote SHA-256 requires a readable file, head -c and sha256sum',
            false
        )
    }
    return digest
}

async function buildSingleFileSyncVerification(
    args: z.infer<typeof syncSchema>,
    local: LocalPathProbe,
    control: DirectoryVerificationControl
): Promise<Record<string, unknown> | undefined> {
    if (!args.verify) {
        return undefined
    }
    if (args.dryRun) {
        return { kind: 'single_file', skipped: true, reason: 'file verification is not executed during dryRun' }
    }
    if (!local.exists || !local.isFile) {
        throw new VerificationStageError(
            'local_manifest',
            'File verification requires the transferred local file',
            false
        )
    }
    const remaining = (): number => remainingVerificationTimeout(control)
    const remotePath =
        args.direction === 'upload'
            ? await resolveSyncUploadVerificationPath(args, local, remaining(), control.signal)
            : args.remotePath
    const remote = await probeRemoteFile(args.alias, remotePath, remaining(), control.signal)
    const checks: Record<string, boolean> = {
        file: remote.exists && remote.isFile,
        size: remote.exists && remote.size === local.size,
    }
    if (args.verify.owner) {
        checks.owner = remote.exists && String(remote.ownerId) === String(fs.statSync(local.resolvedPath).uid)
    }
    if (args.verify.mode) {
        checks.mode = remote.exists && remote.modeValue === local.modeValue
    }
    let localSha256: string | undefined
    let remoteSha256: string | undefined
    if (args.verify.sha256 && remote.exists && remote.isFile && checks.size) {
        const maxBytes = Math.min(
            args.verify.maxFileBytes ?? DIRECTORY_VERIFY_DEFAULT_MAX_FILE_BYTES,
            args.verify.maxTotalBytes ?? DIRECTORY_VERIFY_DEFAULT_MAX_TOTAL_BYTES
        )
        if (local.size > maxBytes || remote.size > maxBytes) {
            return { kind: 'single_file', skipped: true, reason: 'file verification byte budget exceeded', maxBytes }
        }
        ;[localSha256, remoteSha256] = await readVerificationDigests(
            (signal) =>
                fileOps.hashLocalFile(
                    local.resolvedPath,
                    'sha256',
                    remaining(),
                    { maxBytes, expectedSize: local.size },
                    signal
                ),
            (signal) =>
                args.verify?.sha256Method === 'remote'
                    ? computeRemoteSha256(args.alias, remotePath, remote.size, { deadline: control.deadline, signal })
                    : fileOps.hashRemoteFileDigest(
                          args.alias,
                          remotePath,
                          'sha256',
                          remaining(),
                          { maxBytes, expectedSize: remote.size },
                          signal
                      ),
            control.signal
        )
        checks.sha256 = localSha256 === remoteSha256
        const after = await probeRemoteFile(args.alias, remotePath, remaining(), control.signal)
        if (
            !after.exists ||
            after.size !== remote.size ||
            after.mtimeMs !== remote.mtimeMs ||
            after.modeValue !== remote.modeValue ||
            after.ownerId !== remote.ownerId
        ) {
            throw new VerificationStageError('remote_probe', 'Remote file changed during sync verification', true)
        }
    } else if (args.verify.sha256 && !checks.file) {
        checks.sha256 = false
    }
    if (args.verify.aclSddl) {
        const script =
            '$acl = Get-Acl -LiteralPath ' +
            `${quotePowershell(remoteShellPath(remotePath, sessionManager.getRemotePathStyle(args.alias)))}` +
            '; $acl.GetSecurityDescriptorSddlForm([System.Security.AccessControl.Acce' +
            'ssControlSections]::Access)'
        const result = await sessionManager.execWindowsControl(args.alias, script, {
            timeout: remaining(),
            signal: control.signal,
            maxOutputSize: 8192,
        })
        if (!result.success || result.stdoutTruncated) {
            throw new VerificationStageError('remote_probe', 'Windows remote ACL could not be verified', true)
        }
        checks.acl = result.stdout.trim() === args.verify.aclSddl
    }
    remaining()
    return {
        kind: 'single_file',
        matched: Object.values(checks).every(Boolean),
        checks,
        direction: args.direction,
        remotePath,
        localPath: local.expandedPath,
        local: { ...summarizeLocalPathProbe(local), sha256: localSha256 },
        remote: {
            ...remote,
            sha256: remoteSha256,
            sha256Method: remoteSha256 === undefined ? undefined : args.verify.sha256Method,
        },
    }
}

async function buildDirectorySyncVerification(
    args: z.infer<typeof syncSchema>,
    local: ReturnType<typeof fileOps.probeLocalPath>,
    control: DirectoryVerificationControl,
    deletionBaseline?: DirectoryManifest
): Promise<Record<string, unknown> | undefined> {
    if (!args.verify) {
        return undefined
    }
    if (args.dryRun) {
        return { kind: 'directory', skipped: true, reason: 'directory verification is not executed during dryRun' }
    }
    if (!local.exists || !local.isDirectory) {
        return { kind: 'directory', skipped: true, reason: 'bounded directory verification requires a local directory' }
    }
    remainingVerificationTimeout(control)
    const request: DirectoryVerifyRequest = args.verify
    const remoteManifest = await captureRemoteDirectoryManifest(
        args.alias,
        args.remotePath,
        request,
        args.exclude,
        directoryVerificationFollowsSymlinks(args),
        control
    )
    let localManifest: Awaited<ReturnType<typeof createLocalDirectoryManifest>>
    try {
        localManifest = await createLocalDirectoryManifest(
            local.resolvedPath,
            request,
            args.exclude,
            directoryVerificationFollowsSymlinks(args),
            control
        )
    } catch (error) {
        throw new VerificationStageError(
            'local_manifest',
            error instanceof Error ? error.message : String(error),
            false
        )
    }
    const comparison =
        args.direction === 'upload'
            ? compareDirectoryManifests(localManifest, remoteManifest, request, deletionBaseline)
            : compareDirectoryManifests(remoteManifest, localManifest, request, deletionBaseline)
    if (
        remoteManifest.skippedSymlinks > 0 ||
        localManifest.skippedSymlinks > 0 ||
        (deletionBaseline?.skippedSymlinks ?? 0) > 0
    ) {
        comparison.suggestion =
            args.direction === 'upload' && !args.followSymlinks
                ? '排除符号链接后重新同步和校验，或显式设置 followSymlinks=true 上传并校验链接目标'
                : '排除符号链接后重新同步和校验；download 保持跳过链接目标，followSymlinks 仅适用于 upload'
    }
    if (request.aclSddl && !('skipped' in comparison)) {
        const script =
            '$acl = Get-Acl -LiteralPath ' +
            `${quotePowershell(remoteShellPath(args.remotePath, sessionManager.getRemotePathStyle(args.alias)))}` +
            '; $acl.GetSecurityDescriptorSddlForm([System.Security.AccessControl.Acce' +
            'ssControlSections]::Access)'
        const result = await sessionManager.execWindowsControl(args.alias, script, {
            timeout: remainingVerificationTimeout(control),
            signal: control.signal,
            maxOutputSize: 8192,
        })
        if (!result.success || result.stdoutTruncated) {
            throw new VerificationStageError('remote_probe', 'Windows remote ACL could not be verified', true)
        }
        const aclMatch = result.stdout.trim() === request.aclSddl
        const checks = comparison.checks as Record<string, boolean>
        checks.acl = aclMatch
        comparison.matched = comparison.matched === true && aclMatch
        comparison.acl = { matched: aclMatch, expected: request.aclSddl, actual: result.stdout.trim() }
    }
    remainingVerificationTimeout(control)
    return comparison
}

function mergeSyncVerification(
    existing: Record<string, unknown> | undefined,
    ownerMode: Record<string, unknown> | undefined,
    content: Record<string, unknown> | undefined
): Record<string, unknown> | undefined {
    const parts = [existing, ownerMode, content].filter((part): part is Record<string, unknown> => Boolean(part))
    if (parts.length === 0) {
        return undefined
    }
    if (parts.length === 1) {
        return parts[0]
    }
    return {
        transport: existing,
        ownerMode,
        directory: content?.kind === 'directory' ? content : undefined,
        singleFile: content?.kind === 'single_file' ? content : undefined,
    }
}

export function createAtomicUploadPath(remotePath: string): string {
    return `${remotePath}.mcp-tmp-${process.pid}-${randomBytes(12).toString('hex')}`
}

function uploadPathDetails(
    args: z.infer<typeof uploadSchema>,
    verificationRemotePath: string,
    verification?: Record<string, unknown>
): Record<string, unknown> {
    return {
        finalRemotePath: args.remotePath,
        verifiedRemotePath: verification ? verificationRemotePath : undefined,
        verifiedTempRemotePath: verification && args.atomic ? verificationRemotePath : undefined,
    }
}

function addUploadVerificationPaths(
    verification: Record<string, unknown> | undefined,
    args: z.infer<typeof uploadSchema>,
    verificationRemotePath: string
): Record<string, unknown> | undefined {
    if (!verification) {
        return undefined
    }
    return {
        ...verification,
        ...uploadPathDetails(args, verificationRemotePath, verification),
    }
}

function runFileTransfer(
    alias: string,
    signal: AbortSignal | undefined,
    run: (signal: AbortSignal) => Promise<ReturnType<typeof formatResult>>
) {
    return sessionManager
        .withFileTransfer(alias, (sessionSignal) =>
            run(signal ? AbortSignal.any([signal, sessionSignal]) : sessionSignal)
        )
        .catch((error: unknown) => formatError(error))
}

async function handleUpload(args: z.infer<typeof uploadSchema>, signal: AbortSignal) {
    const cancellation = () => (signal?.aborted ? { cancelled: true, retryable: false } : {})
    try {
        signal?.throwIfAborted()
        args.remotePath = normalizeRemotePath(args.alias, args.remotePath)
        if (
            sessionManager.getRemotePlatform(args.alias) === 'windows' &&
            (args.verifyOwner !== undefined || args.verifyMode !== undefined)
        ) {
            return formatResult({
                success: false,
                code: 'unsupported_remote_platform',
                error:
                    'Windows SFTP owner/mode metadata cannot verify POSIX permissions; use ' +
                    'Windows ACL verification',
            })
        }
    } catch (error) {
        return formatError(error, {
            ...cancellation(),
            ...(signal?.aborted ? { operationStatus: 'failed', failureStage: 'preflight', acknowledgedBytes: 0 } : {}),
        })
    }
    let local: LocalPathProbe
    try {
        fileOps.validateUploadFileSource(args.localPath)
        local = fileOps.probeLocalPath(args.localPath)
    } catch (error) {
        local = fileOps.probeLocalPath(args.localPath)
        if (local.exists && local.isDirectory) {
            return uploadPathError('UPLOAD_PATH_IS_DIRECTORY', 'localPath is a directory', {
                local: summarizeLocalPathProbe(local),
                suggestion: '使用 ssh_sync 上传目录，或把 localPath 指向具体文件',
            })
        }
        return formatResult({
            success: false,
            error: error instanceof Error ? error.message : String(error),
            diagnostics: { local: summarizeLocalPathProbe(local) },
        })
    }

    const largeFileSuggestion =
        local.exists && typeof local.size === 'number' && local.size >= LARGE_UPLOAD_THRESHOLD
            ? '大文件优先使用 ssh_sync，让 rsync 做增量传输'
            : undefined
    const recommendedSync =
        largeFileSuggestion && local.exists
            ? [
                  `ssh_sync(alias=${JSON.stringify(args.alias)}`,
                  `localPath=${JSON.stringify(args.localPath)}`,
                  `remotePath=${JSON.stringify(args.remotePath)}`,
                  'direction="upload")',
              ].join(', ')
            : undefined
    let remoteParent: Awaited<ReturnType<typeof probeRemoteParent>> | undefined
    let remoteBefore: Awaited<ReturnType<typeof probeRemoteFile>>
    try {
        remoteParent = await probeRemoteParent(args.alias, args.remotePath, args.timeout, signal)
        signal?.throwIfAborted()
        remoteBefore = await probeRemoteFile(args.alias, args.remotePath, args.timeout, signal)
        signal?.throwIfAborted()
    } catch (error) {
        return formatError(error, {
            ...sftpOperationOutcome(error),
            ...cancellation(),
            operationStatus: 'failed',
            failureStage: 'preflight',
            acknowledgedBytes: 0,
            diagnostics: {
                local: summarizeLocalPathProbe(local),
                remoteParent,
                remoteProbe: verificationErrorDetails(error),
                atomic: args.atomic === true,
            },
        })
    }
    let atomicReplaceSupported: boolean | null = null
    if (args.atomic && remoteBefore.exists) {
        try {
            const capability = await fileOps.atomicReplaceCapability(args.alias, args.timeout, signal)
            atomicReplaceSupported = capability.atomicReplaceSupported
            if (!capability.atomicReplaceSupported) {
                return formatResult({
                    success: false,
                    code: 'atomic_replace_unsupported',
                    atomicReplaceSupported: false,
                    targetReplaced: false,
                    error: capability.reason,
                })
            }
        } catch (error) {
            return formatError(error, {
                ...sftpOperationOutcome(error),
                ...cancellation(),
                operationStatus: 'failed',
                failureStage: 'preflight',
                acknowledgedBytes: 0,
                code: 'atomic_replace_unverified',
                atomicReplaceSupported: null,
                targetReplaced: false,
            })
        }
    }
    const sourceMode =
        local.exists && 'modeValue' in local && typeof local.modeValue === 'number'
            ? local.modeValue & FILE_CREATE_MODE_MASK
            : undefined
    const existingMode = remoteBefore.exists ? remoteBefore.modeValue & FILE_CREATE_MODE_MASK : undefined
    const createMode = args.atomic && existingMode !== undefined ? existingMode : sourceMode
    const tempRemotePath = args.atomic ? createAtomicUploadPath(args.remotePath) : args.remotePath
    const verificationRequested = Boolean(
        args.verifyOwner !== undefined ||
        args.verifyMode !== undefined ||
        args.verifyMd5 ||
        args.verifySize ||
        args.verifyMtime
    )

    const cleanup = args.atomic ? fileOps.bindRemoteFileCleanup(args.alias, tempRemotePath) : undefined
    const cleanupTemporaryUpload = async (): Promise<string | undefined> => {
        try {
            await cleanup?.(signal?.aborted ? Math.min(args.timeout ?? 30_000, 30_000) : args.timeout)
        } catch (error) {
            return `Temporary remote file cleanup failed: ${error instanceof Error ? error.message : String(error)}`
        }
        return undefined
    }
    let windowsTemporaryFile = false
    let ownsTemporaryPath = false
    try {
        signal?.throwIfAborted()
        windowsTemporaryFile = args.atomic === true && sessionManager.getRemotePlatform(args.alias) === 'windows'
        if (windowsTemporaryFile) {
            const shellPath = remoteShellPath(tempRemotePath, sessionManager.getRemotePathStyle(args.alias))
            await fileOps.prepareWindowsRemotePrivateFile(args.alias, tempRemotePath, args.timeout, shellPath, signal)
            // noinspection JSUnusedAssignment -- the failure path removes the prepared file
            ownsTemporaryPath = true
            signal?.throwIfAborted()
        }
        const uploadResult = await fileOps.uploadFile(
            args.alias,
            args.localPath,
            tempRemotePath,
            undefined,
            undefined,
            createMode,
            signal,
            false,
            args.atomic === true && !windowsTemporaryFile,
            args.timeout
        )
        // noinspection JSUnusedAssignment -- read by the failure cleanup path
        ownsTemporaryPath = args.atomic === true
        let verification: Record<string, unknown> | undefined
        let verificationError: unknown
        if (verificationRequested) {
            try {
                verification = await buildUploadVerification(args, local, tempRemotePath, signal)
            } catch (error) {
                verificationError = signal?.aborted
                    ? new VerificationStageError('verification_cancelled', 'Upload verification was cancelled', false)
                    : error
                verification = verificationErrorDetails(verificationError)
            }
        }
        const verificationCancelled =
            verificationError instanceof VerificationStageError &&
            verificationError.failureStage === 'verification_cancelled'
        verification = addUploadVerificationPaths(verification, args, tempRemotePath)
        const outcome = buildTransferOutcome(
            uploadResult.success,
            verificationRequested,
            verification,
            verificationError
        )
        const pathDetails = uploadPathDetails(args, tempRemotePath, verification)

        if (args.atomic && !outcome.success) {
            const cleanupWarning = await cleanupTemporaryUpload()
            const verificationMessage =
                verificationError instanceof Error ? verificationError.message : String(verificationError)
            return formatResult({
                ...uploadResult,
                ...outcome,
                ...(verificationCancelled
                    ? {
                          cancelled: true,
                          retryable: false,
                          operationStatus: 'failed',
                          acknowledgedBytes: uploadResult.size,
                          targetReplacementStatus: 'not_replaced',
                      }
                    : {}),
                message: `Atomic upload verification failed; existing target preserved: ${args.remotePath}`,
                error:
                    verificationError === undefined
                        ? `Atomic upload verification failed: ${args.remotePath}`
                        : `Atomic upload verification failed: ${verificationMessage}`,
                cleanupWarning,
                atomic: true,
                atomicReplaceSupported,
                targetReplaced: false,
                ...pathDetails,
                createMode: uploadResult.createMode,
                existingTargetModePreserved: remoteBefore.exists,
                suggestion: largeFileSuggestion,
                recommendedSync,
                diagnostics: {
                    local: summarizeLocalPathProbe(local),
                    remoteParent,
                    atomic: true,
                    tempRemotePath,
                },
                verification,
            })
        }

        if (args.atomic) {
            try {
                await fileOps.renameRemoteFile(
                    args.alias,
                    tempRemotePath,
                    args.remotePath,
                    remoteBefore.exists,
                    args.timeout,
                    signal
                )
            } catch (error) {
                const renameOutcome = sftpOperationOutcome(error)
                const notReplaced = renameOutcome.operationStatus === 'failed'
                const renameError = error instanceof Error ? error.message : String(error)
                const cancelled = signal?.aborted || undefined
                const cleanupWarning = notReplaced
                    ? await cleanupTemporaryUpload()
                    : 'Temporary file cleanup skipped while the rename outcome is unknown'
                return formatResult({
                    success: false,
                    transferSuccess: true,
                    ...renameOutcome,
                    cancelled,
                    acknowledgedBytes: uploadResult.size,
                    operationStatus: notReplaced ? 'failed' : 'unknown',
                    retryable: false,
                    error: notReplaced
                        ? `Atomic SFTP rename did not replace the target: ${renameError}`
                        : `Atomic SFTP rename outcome is unknown: ${renameError}`,
                    cleanupWarning,
                    atomic: true,
                    atomicReplaceSupported,
                    targetReplaced: notReplaced ? false : null,
                    targetReplacementStatus: notReplaced ? 'not_replaced' : 'unknown',
                    ...pathDetails,
                    diagnostics: {
                        local: summarizeLocalPathProbe(local),
                        remoteParent,
                        atomic: true,
                        tempRemotePath,
                    },
                    verification,
                })
            }
        }

        const verificationMessage =
            verificationError instanceof Error ? verificationError.message : String(verificationError)
        return formatResult({
            ...uploadResult,
            ...outcome,
            ...(verificationCancelled
                ? {
                      cancelled: true,
                      retryable: false,
                      operationStatus: 'completed',
                      acknowledgedBytes: uploadResult.size,
                  }
                : {}),
            message: outcome.success
                ? `Uploaded to ${args.remotePath}`
                : `Uploaded but verification failed: ${args.remotePath}`,
            error:
                verificationError === undefined
                    ? undefined
                    : `Upload completed, but verification failed: ${verificationMessage}`,
            atomic: args.atomic === true,
            atomicReplaceSupported,
            targetReplaced: args.atomic ? true : undefined,
            ...pathDetails,
            createMode: uploadResult.createMode,
            existingTargetModePreserved: remoteBefore.exists,
            suggestion: largeFileSuggestion,
            recommendedSync,
            diagnostics: {
                local: summarizeLocalPathProbe(local),
                remoteParent,
                atomic: args.atomic === true,
                tempRemotePath: args.atomic ? tempRemotePath : undefined,
            },
            verification,
        })
    } catch (error) {
        const cancelled = cancellation()
        const outcome = sftpOperationOutcome(error)
        const ownsTemp =
            ownsTemporaryPath ||
            (!windowsTemporaryFile && error instanceof fileOps.UploadFileError && error.remoteCreated)
        let cleanupWarning: string | undefined
        if (args.atomic && ownsTemp) {
            cleanupWarning =
                outcome.operationStatus === 'unknown' && outcome.failureStage === 'open'
                    ? 'Temporary file cleanup skipped while the open outcome is unknown'
                    : await cleanupTemporaryUpload()
        }
        return formatError(error, {
            operationStatus: cancelled.cancelled ? 'failed' : undefined,
            ...outcome,
            ...cancelled,
            cleanupWarning,
            targetReplaced: args.atomic ? false : undefined,
            atomicReplaceSupported,
            finalRemotePath: args.remotePath,
            diagnostics: {
                local: summarizeLocalPathProbe(local),
                remoteParent,
                remoteBefore,
                atomic: args.atomic === true,
                tempRemotePath: args.atomic ? tempRemotePath : undefined,
            },
        })
    }
}

async function handleDownload(args: z.infer<typeof downloadSchema>, signal: AbortSignal) {
    const deadline = Date.now() + normalizeSftpOperationTimeout(args.timeout)
    try {
        signal.throwIfAborted()
        args.remotePath = normalizeRemotePath(args.alias, args.remotePath)
        const remaining = deadline - Date.now()
        if (remaining <= 0) {
            // noinspection ExceptionCaughtLocallyJS — 超时经统一错误响应返回并共享剩余诊断期限
            throw new SftpOperationTimeoutError(args.timeout ?? 600_000)
        }
        const downloadResult = await fileOps.downloadFile(
            args.alias,
            args.remotePath,
            args.localPath,
            undefined,
            undefined,
            signal,
            remaining
        )
        return formatResult({ ...downloadResult, message: `Downloaded to ${args.localPath}` })
    } catch (error) {
        const outcome = sftpOperationOutcome(error)
        const local = summarizeLocalPathProbe(fileOps.probeLocalPath(args.localPath))
        const localParent = summarizeLocalPathProbe(fileOps.probeLocalPath(path.dirname(args.localPath)))
        const remaining = deadline - Date.now()
        const remoteParent =
            !signal.aborted && typeof outcome.timeout !== 'number' && remaining > 0
                ? await probeRemoteParent(args.alias, args.remotePath, remaining, signal)
                : undefined
        return formatError(error, {
            ...outcome,
            operationStatus: 'failed',
            targetReplaced: false,
            diagnostics: { local, localParent, remoteParent },
        })
    }
}

async function handleReadFile(args: z.infer<typeof readFileSchema>) {
    try {
        args.remotePath = normalizeRemotePath(args.alias, args.remotePath)
        const readResult = await fileOps.readFile(args.alias, args.remotePath, {
            maxBytes: args.maxBytes,
            offset: args.offset,
            tail: args.tail,
            lineRange: args.lineRange,
            encoding: args.encoding,
            binary: args.binary,
            timeout: args.timeout,
        })
        return formatResult({ success: true, ...readResult })
    } catch (error) {
        return formatFileOperationError(error)
    }
}

async function handleWriteFile(
    args: z.infer<typeof writeFileSchema>,
    extra?: RequestHandlerExtra<ServerRequest, ServerNotification>
) {
    try {
        args.remotePath = normalizeRemotePath(args.alias, args.remotePath)
        const result = await fileOps.writeFile(
            args.alias,
            args.remotePath,
            args.content,
            args.append,
            args.timeout,
            extra?.signal,
            args.mode === undefined ? undefined : Number.parseInt(args.mode, 8)
        )
        return formatResult(result)
    } catch (error) {
        return formatFileOperationError(error)
    }
}

async function handleListDir(args: z.infer<typeof listDirSchema>) {
    try {
        args.remotePath = normalizeRemotePath(args.alias, args.remotePath)
        const files = await fileOps.listDir(
            args.alias,
            args.remotePath,
            args.showHidden,
            undefined,
            args.timeout,
            sessionManager.getRemotePathStyle(args.alias)
        )
        const bounded = [
            args.namePattern,
            args.modifiedAfter,
            args.modifiedBefore,
            args.offset,
            args.limit,
            args.maxBytes,
        ].some((value) => value !== undefined)
        if (!bounded) {
            return formatResult({ success: true, path: args.remotePath, count: files.length, files })
        }
        const patterns = args.namePattern === undefined ? undefined : [args.namePattern]
        const matching = files.filter(
            (file) =>
                (patterns === undefined || matchesDirectoryExclude(file.name, patterns)) &&
                (args.modifiedAfter === undefined ||
                    compareDirectoryTimes(file.mtime.toISOString(), args.modifiedAfter) >= 0) &&
                (args.modifiedBefore === undefined ||
                    compareDirectoryTimes(file.mtime.toISOString(), args.modifiedBefore) < 0)
        )
        const offset = args.offset ?? 0
        const limit = args.limit ?? 100
        const maxBytes = args.maxBytes ?? 65536
        const page = (count: number) =>
            formatResult({
                success: true,
                path: args.remotePath,
                count,
                files: matching.slice(offset, offset + count),
                total_count: matching.length,
                offset,
                has_more: offset + count < matching.length,
                next_offset: offset + count,
            })
        let lower = 0
        let upper = Math.min(limit, Math.max(0, matching.length - offset))
        let response = page(0)
        while (lower < upper) {
            const count = Math.ceil((lower + upper) / 2)
            const candidate = page(count)
            if (Buffer.byteLength(candidate.content[0].text, 'utf8') <= maxBytes) {
                lower = count
                response = candidate
            } else {
                upper = count - 1
            }
        }
        if (
            Buffer.byteLength(response.content[0].text, 'utf8') > maxBytes ||
            (lower === 0 && offset < matching.length)
        ) {
            const minimum = page(offset < matching.length ? 1 : 0)
            return {
                ...formatResult({
                    success: false,
                    code: 'LIST_DIR_MAX_BYTES_TOO_SMALL',
                    error: 'maxBytes is too small for directory page metadata and the next complete ' + 'entry, if any',
                    offset,
                    next_offset: offset,
                    maxBytes,
                    requiredBytes: Buffer.byteLength(minimum.content[0].text, 'utf8'),
                }),
                isError: true,
            }
        }
        return response
    } catch (error) {
        return formatFileOperationError(error)
    }
}

async function handleFileInfo(args: z.infer<typeof fileInfoSchema>) {
    try {
        args.remotePath = normalizeRemotePath(args.alias, args.remotePath)
        const info = await fileOps.getFileInfo(
            args.alias,
            args.remotePath,
            args.timeout,
            sessionManager.getRemotePathStyle(args.alias)
        )
        return formatResult({ success: true, ...info })
    } catch (error) {
        return formatFileOperationError(error)
    }
}

async function handleMkdir(args: z.infer<typeof mkdirSchema>, signal?: AbortSignal) {
    try {
        signal?.throwIfAborted()
        const style = sessionManager.getRemotePathStyle(args.alias)
        args.remotePath = sftpPath(args.remotePath, style)
        const success = await fileOps.mkdir(
            args.alias,
            args.remotePath,
            args.recursive,
            undefined,
            args.timeout,
            style,
            signal
        )
        const session = sessionManager.listSessionDetails().find((item) => item.alias === args.alias)
        const result = {
            success,
            path: args.remotePath,
            loginUser: session?.username,
            runAs: session?.runAs,
            creationIdentity: 'sftp_login',
        }
        try {
            signal?.throwIfAborted()
            const info = await fileOps.getFileInfo(args.alias, args.remotePath, args.timeout, style, signal)
            return formatResult({
                ...result,
                owner: info.owner,
                group: info.group,
                mode: info.mode,
                permissions: info.permissions,
            })
        } catch (error) {
            return formatResult({
                ...result,
                operationStatus: 'completed',
                retryable: false,
                cancelled: signal?.aborted || undefined,
                metadataStatus: 'unavailable',
                metadataError: JSON.parse(formatFileOperationError(error).content[0].text),
            })
        }
    } catch (error) {
        if (signal?.aborted) {
            const outcome = sftpOperationOutcome(error)
            return formatError(error, {
                ...outcome,
                operationStatus: outcome.failureStage === 'mkdir' ? outcome.operationStatus : 'failed',
                cancelled: true,
                retryable: false,
            })
        }
        return formatFileOperationError(error)
    }
}

type SyncToolResult = SyncOperationResult & { isToolError?: true }

type SyncProgress = {
    signal: AbortSignal
    onProgress: (progress: TransferProgress) => void
    onDispatch: () => void
}

async function runSync(
    args: z.infer<typeof syncSchema>,
    extra?: RequestHandlerExtra<ServerRequest, ServerNotification>,
    background?: SyncProgress
): Promise<SyncToolResult> {
    try {
        return await sessionManager.withFileTransfer(args.alias, (sessionSignal) =>
            syncOnSession(args, sessionSignal, extra, background)
        )
    } catch (error) {
        return { ...errorResult(error), isToolError: true }
    }
}

async function syncOnSession(
    args: z.infer<typeof syncSchema>,
    sessionSignal: AbortSignal,
    extra?: RequestHandlerExtra<ServerRequest, ServerNotification>,
    background?: SyncProgress
): Promise<SyncToolResult> {
    const startedAt = Date.now()
    const requestSignal = background?.signal ?? extra?.signal
    const signal = requestSignal ? AbortSignal.any([requestSignal, sessionSignal]) : sessionSignal
    let remotePathStyle: RemotePathStyle
    try {
        signal.throwIfAborted()
        remotePathStyle = sessionManager.getRemotePathStyle(args.alias)
        args.remotePath = sftpPath(args.remotePath, remotePathStyle)
        const windows = sessionManager.getRemotePlatform(args.alias) === 'windows'
        if (
            args.verify?.sha256Method === 'remote' &&
            (!args.verify.sha256 ||
                args.dryRun ||
                windows ||
                remotePathStyle !== 'posix' ||
                !args.remotePath.startsWith('/') ||
                sessionManager.getCommandShell(args.alias) !== 'posix')
        ) {
            return {
                success: false,
                transferSuccess: false,
                code: 'UNSUPPORTED_SYNC_VERIFICATION',
                error: 'verify.sha256Method="remote" requires sha256, a POSIX shell, an absolute remote path and a real transfer',
            }
        }
        if (
            windows &&
            (args.verifyOwner !== undefined || args.verifyMode !== undefined || args.verify?.owner || args.verify?.mode)
        ) {
            return {
                success: false,
                code: 'unsupported_remote_platform',
                error: 'Windows SFTP owner/mode metadata cannot verify POSIX permissions; use verify.aclSddl',
            }
        }
        if (!windows && args.verify?.aclSddl) {
            return {
                success: false,
                code: 'unsupported_remote_platform',
                error: 'verify.aclSddl requires a Windows remote platform',
            }
        }
    } catch (error) {
        const cancelled = requestSignal?.aborted || undefined
        return { ...errorResult(error), cancelled, isToolError: true }
    }
    const ownerModeRequested = args.verifyOwner !== undefined || args.verifyMode !== undefined
    if (ownerModeRequested && (args.direction !== 'upload' || args.dryRun)) {
        return {
            success: false,
            transferSuccess: false,
            code: 'UNSUPPORTED_SYNC_VERIFICATION',
            error:
                'verifyOwner/verifyMode require a non-dryRun single-file upload; ' +
                'use verify.owner/verify.mode for directory or download verification',
        }
    }
    if (args.verify?.deletions && args.delete !== true) {
        return {
            success: false,
            code: 'DELETION_VERIFICATION_REQUIRES_DELETE',
            error: 'verify.deletions=true requires delete=true',
        }
    }
    const operationTimeout = args.operationTimeout ?? 600_000
    const deadline = startedAt + operationTimeout
    const remainingTimeout = (): number => deadline - Date.now()
    try {
        if (args.direction === 'upload') {
            fileOps.validateSyncUploadSource(args.localPath, args.followSymlinks === true)
        } else {
            fileOps.validateLocalPathPolicy(args.localPath)
        }
    } catch (error) {
        return {
            success: false,
            error: error instanceof Error ? error.message : String(error),
            diagnostics: {
                localBefore: summarizeLocalPathProbe(
                    fileOps.probeLocalPath(args.localPath, args.direction === 'upload' && args.followSymlinks === true)
                ),
            },
        }
    }
    const localBefore = fileOps.probeLocalPath(
        args.localPath,
        args.direction === 'upload' && args.followSymlinks === true
    )
    const diagnostics: Record<string, unknown> = { localBefore: summarizeLocalPathProbe(localBefore) }
    if (ownerModeRequested && localBefore.exists && localBefore.isDirectory) {
        return {
            success: false,
            transferSuccess: false,
            code: 'UNSUPPORTED_SYNC_VERIFICATION',
            error:
                'verifyOwner/verifyMode require a single-file upload; ' +
                'use verify.owner/verify.mode for directory verification',
            diagnostics,
        }
    }
    const controller = new AbortController()
    const control: DirectoryVerificationControl = {
        deadline,
        signal: AbortSignal.any([controller.signal, signal]),
    }
    let dispatched = false
    let transportResult: Awaited<ReturnType<typeof fileOps.syncFiles>> | undefined
    let progressWarning: string | undefined
    let lastProgressAt = -Infinity
    let progress = 0
    let progressPending = false
    const progressToken = extra?._meta?.progressToken
    const onProgress =
        background?.onProgress ??
        (progressToken === undefined
            ? undefined
            : (update: TransferProgress): void => {
                  if (
                      control.signal?.aborted ||
                      progressPending ||
                      progressWarning ||
                      Date.now() - lastProgressAt < 1000
                  ) {
                      return
                  }
                  lastProgressAt = Date.now()
                  progressPending = true
                  const current = ++progress
                  void Promise.resolve()
                      .then(() =>
                          control.signal?.aborted
                              ? undefined
                              : extra!.sendNotification({
                                    method: 'notifications/progress',
                                    params: {
                                        progressToken,
                                        progress: current,
                                        message:
                                            `${args.direction === 'upload' ? '上传' : '下载'}：` +
                                            `${update.transferred} bytes，` +
                                            `${update.percent}%` +
                                            (update.total > 0 ? `，当前文件共 ${update.total} bytes` : ''),
                                    },
                                })
                      )
                      .catch((error: unknown) => {
                          progressWarning =
                              'MCP progress notification failed: ' +
                              (error instanceof Error ? error.message : String(error))
                          console.warn(`[ssh_sync] ${progressWarning}`)
                      })
                      .finally(() => {
                          progressPending = false
                      })
              })
    const timer = setTimeout(
        () => controller.abort(new SftpOperationTimeoutError(operationTimeout)),
        Math.max(0, remainingTimeout())
    )
    try {
        diagnostics.remoteParent = await probeRemoteParent(
            args.alias,
            args.remotePath,
            remainingVerificationTimeout(control),
            control.signal
        )
        if (syncInterruption(undefined, control).timedOut) {
            // noinspection ExceptionCaughtLocallyJS — 此时尚未开始传输
            throw new Error('sync operation timeout was exhausted before transfer started')
        }
        remainingVerificationTimeout(control)
        const remoteSource =
            args.direction === 'download'
                ? await fileOps.getFileInfo(
                      args.alias,
                      args.remotePath,
                      remainingVerificationTimeout(control),
                      remotePathStyle,
                      control.signal
                  )
                : undefined
        const sourceIsDirectory =
            args.direction === 'upload' ? localBefore.exists && localBefore.isDirectory : remoteSource!.isDirectory
        const remoteParent = diagnostics.remoteParent as { exists?: boolean; isDirectory?: boolean }
        if (
            args.direction === 'upload' &&
            !sourceIsDirectory &&
            !args.dryRun &&
            (remoteParent.exists === false || (remoteParent.exists === true && remoteParent.isDirectory === false))
        ) {
            return {
                success: false,
                transferSuccess: false,
                operationStatus: 'failed',
                failureStage: 'remote_prepare',
                code: !remoteParent.exists ? 'REMOTE_PARENT_NOT_FOUND' : 'REMOTE_PARENT_NOT_DIRECTORY',
                error: !remoteParent.exists
                    ? '远端父目录不存在，请先用 ssh_mkdir 创建后重新上传'
                    : '远端父路径是文件，请改用目录作为父路径',
                diagnostics,
            }
        }
        if (sourceIsDirectory && args.verify?.sha256Method === 'remote') {
            return {
                success: false,
                transferSuccess: false,
                code: 'UNSUPPORTED_SYNC_VERIFICATION',
                error: 'verify.sha256Method="remote" requires a single-file source',
            }
        }
        if (!sourceIsDirectory && (args.verify?.count || args.verify?.deletions || args.verify?.staleFiles)) {
            return {
                success: false,
                transferSuccess: false,
                code: 'DIRECTORY_VERIFICATION_REQUIRES_DIRECTORY',
                error: 'verify.count, verify.deletions and verify.staleFiles require a directory source',
            }
        }
        const sourceSize = args.direction === 'upload' && localBefore.exists ? localBefore.size : remoteSource?.size
        const maxFileBytes = Math.min(
            args.verify?.maxFileBytes ?? DIRECTORY_VERIFY_DEFAULT_MAX_FILE_BYTES,
            args.verify?.maxTotalBytes ?? DIRECTORY_VERIFY_DEFAULT_MAX_TOTAL_BYTES
        )
        if (!sourceIsDirectory && args.verify?.sha256 && sourceSize !== undefined && sourceSize > maxFileBytes) {
            return {
                success: false,
                transferSuccess: false,
                verificationRequested: true,
                verificationSuccess: false,
                verificationStatus: 'skipped',
                code: 'VERIFICATION_BYTE_LIMIT',
                error: 'file verification byte budget exceeded before transfer',
                sourceSize,
                maxBytes: maxFileBytes,
            }
        }
        let deletionBaseline: DirectoryManifest | undefined
        try {
            deletionBaseline = await captureDeletionBaseline(args, control)
            if (deletionBaseline) {
                diagnostics.deletionBaseline = {
                    count: deletionBaseline.count,
                    limited: deletionBaseline.limited,
                    limitReason: deletionBaseline.limitReason,
                    skippedSymlinks: deletionBaseline.skippedSymlinks,
                    skippedUnsupported: deletionBaseline.skippedUnsupported,
                    unsupportedSamples: deletionBaseline.unsupportedSamples,
                }
            }
        } catch (error) {
            const failure = syncVerificationError(error, control)
            const verification = verificationErrorDetails(failure)
            return {
                success: false,
                transferSuccess: false,
                verificationRequested: true,
                verificationSuccess: false,
                verificationStatus: 'error',
                failedChecks: ['deletions'],
                ...syncInterruption(error, control),
                error:
                    'Deletion baseline capture failed: ' +
                    `${failure instanceof Error ? failure.message : String(failure)}`,
                verification,
                diagnostics,
            }
        }

        const transferTimeout = remainingVerificationTimeout(control)
        const syncResult = await fileOps.syncFiles(args.alias, args.localPath, args.remotePath, args.direction, {
            delete: args.delete,
            dryRun: args.dryRun,
            preserveOwnerGroup: args.preserveOwnerGroup,
            exclude: args.exclude,
            recursive: args.recursive,
            followSymlinks: args.followSymlinks,
            // 工具层负责带预算和文件稳定性检查的摘要，传输层只返回元数据
            verifySha256: false,
            bandwidthLimitKiBps: args.bandwidthLimitKiBps,
            preflightTimeout: args.preflightTimeout,
            connectTimeout: args.connectTimeout,
            operationTimeout: transferTimeout,
            deadline,
            signal: control.signal,
            sessionSignal,
            remotePathStyle,
            onProgress,
            onDispatch: () => {
                dispatched = true
                background?.onDispatch()
            },
        })
        // noinspection JSUnusedAssignment -- retain the transfer result if later verification fails
        transportResult = syncResult
        const localAfter = fileOps.probeLocalPath(
            args.localPath,
            args.direction === 'upload' && args.followSymlinks === true
        )
        diagnostics.localAfter = summarizeLocalPathProbe(localAfter)
        const verificationRequested = Boolean(
            args.verifyOwner !== undefined || args.verifyMode !== undefined || args.verify !== undefined
        )
        let verification: Record<string, unknown> | undefined
        let verificationError: unknown
        let contentVerification: Record<string, unknown> | undefined
        const verificationStartedAt = Date.now()
        if (verificationRequested && syncResult.success) {
            try {
                remainingVerificationTimeout(control)
                const transferredLocal =
                    remoteSource && !sourceIsDirectory && localAfter.exists && localAfter.isDirectory
                        ? fileOps.probeLocalPath(path.join(localAfter.expandedPath, remoteSource.name))
                        : localAfter
                const ownerModeVerification = await buildSyncUploadVerification(
                    args,
                    args.direction === 'upload' ? localBefore : localAfter,
                    control
                )
                contentVerification = sourceIsDirectory
                    ? await buildDirectorySyncVerification(
                          args,
                          args.direction === 'upload' ? localBefore : localAfter,
                          control,
                          deletionBaseline
                      )
                    : await buildSingleFileSyncVerification(
                          args,
                          args.direction === 'upload' ? localBefore : transferredLocal,
                          control
                      )
                remainingVerificationTimeout(control)
                verification = mergeSyncVerification(undefined, ownerModeVerification, contentVerification)
            } catch (error) {
                verificationError = syncVerificationError(error, control)
                verification = mergeSyncVerification(undefined, verificationErrorDetails(verificationError), undefined)
            }
        }
        const outcome = buildTransferOutcome(syncResult.success, verificationRequested, verification, verificationError)
        if (syncResult.verification && args.verify?.sha256) {
            const local = contentVerification?.local as { sha256?: string } | undefined
            const remote = contentVerification?.remote as { sha256?: string } | undefined
            syncResult.verification = {
                ...syncResult.verification,
                status: verificationError ? 'error' : contentVerification?.skipped ? 'skipped' : 'completed',
                hashAlgorithm: 'sha256',
                hashMatch: (contentVerification?.checks as Record<string, boolean> | undefined)?.sha256,
                local:
                    local?.sha256 === undefined
                        ? syncResult.verification.local
                        : { ...(syncResult.verification.local as object), sha256: local.sha256 },
                remote:
                    remote?.sha256 === undefined
                        ? syncResult.verification.remote
                        : { ...(syncResult.verification.remote as object), sha256: remote.sha256 },
                ...(verificationError ? verificationErrorDetails(verificationError) : {}),
            }
        }
        const verificationMessage =
            verificationError instanceof Error ? verificationError.message : String(verificationError)
        return {
            ...syncResult,
            ...outcome,
            cancelled:
                syncResult.cancelled ||
                (verificationError instanceof VerificationStageError &&
                    verificationError.failureStage === 'verification_cancelled') ||
                undefined,
            phaseStatus: { ...syncResult.phaseStatus, verification: outcome.verificationStatus },
            phaseDurations: {
                ...syncResult.phaseDurations,
                verification:
                    verificationRequested && syncResult.success && !args.dryRun
                        ? Date.now() - verificationStartedAt
                        : undefined,
                total: Date.now() - startedAt,
            },
            timedOut:
                syncResult.timedOut ||
                (verificationError instanceof VerificationStageError &&
                    verificationError.failureStage === 'verification_timeout') ||
                undefined,
            error:
                verificationError === undefined
                    ? undefined
                    : `Sync completed, but verification failed: ${verificationMessage}`,
            transportVerification: syncResult.verification,
            verification,
            direction: args.direction,
            localPath: args.localPath,
            remotePath: args.remotePath,
            diagnostics,
            ...(progressWarning ? { progressWarning } : {}),
        }
    } catch (error) {
        const outcome = sftpOperationOutcome(error)
        const phaseDurations = outcome.phaseDurations
        const operationStatus = transportResult?.operationStatus ?? (dispatched ? 'unknown' : 'failed')
        const failure = errorResult(error, {
            ...outcome,
            ...(phaseDurations && typeof phaseDurations === 'object'
                ? { phaseDurations: { ...phaseDurations, total: Date.now() - startedAt } }
                : {}),
            operationStatus,
            transferSuccess: transportResult?.success ?? false,
            ...(!dispatched && !transportResult ? { failureStage: outcome.failureStage ?? 'preflight' } : {}),
            ...syncInterruption(error, control),
            diagnostics,
            ...(progressWarning ? { progressWarning } : {}),
        })
        if (failure.details && typeof failure.details === 'object' && 'operationStatus' in failure.details) {
            failure.details = { ...failure.details, operationStatus }
        }
        return { ...transportResult, ...failure, isToolError: true }
    } finally {
        clearTimeout(timer)
    }
}

function startBackgroundSync(args: z.infer<typeof syncSchema>, signal?: AbortSignal) {
    try {
        signal?.throwIfAborted()
        const operation = sessionManager.startSyncOperation(args.alias, async (syncSignal, onProgress, onDispatch) => {
            const { isToolError: _isToolError, ...result } = await runSync(args, undefined, {
                signal: syncSignal,
                onProgress,
                onDispatch,
            })
            return result
        })
        return formatResult({ success: true, ...operation })
    } catch (error) {
        return formatError(error)
    }
}

// ========== Register ==========

export function registerFileTools(server: McpServer): void {
    server.registerTool(
        'ssh_upload',
        {
            description:
                '上传本地文件到远程服务器；timeout 限制单个 SFTP 操作。取消后停止后续传输、校验和提交；' +
                '已派发但结果未确认的写入或 rename 返回 operationStatus=unknown',
            inputSchema: uploadSchema,
        },
        (args, extra) => runFileTransfer(args.alias, extra?.signal, (signal) => handleUpload(args, signal))
    )

    server.registerTool(
        'ssh_download',
        {
            description:
                '从远程服务器原子下载文件。新文件使用 0600，替换普通文件时保留其 rwx 权限；symlink、目录和其他非普通目标会被拒绝。timeout ' +
                '限制下载与失败诊断的总期限，取消或超期后停止远端探测。',
            inputSchema: downloadSchema,
        },
        (args, extra) => runFileTransfer(args.alias, extra?.signal, (signal) => handleDownload(args, signal))
    )

    server.registerTool(
        'ssh_read_file',
        {
            description:
                '读取远程文件内容，文本页只返回完整字符；使用 next_offset 续读；' +
                '遇到 invalid_text_encoding 时指定文件编码，或用 binary=true 读取原始字节。',
            inputSchema: readFileSchema,
        },
        (args) => handleReadFile(args)
    )

    server.registerTool(
        'ssh_write_file',
        {
            description: '写入远程文件；mode 仅用于 POSIX 新文件，权限校验通过才写入，超时后远端写入状态可能未知',
            inputSchema: writeFileSchema,
        },
        (args, extra) => handleWriteFile(args, extra)
    )

    server.registerTool(
        'ssh_list_dir',
        {
            description:
                '列出远程目录内容，返回数值 mode 和 permissions 文本；名称与修改时间条件取交集，使用筛选或分页参数时默认最多 100 ' +
                '条、65536 UTF-8 字节，使用 next_offset 续查；完整 readdir 后分页，目录变化时不保证快照一致性',
            inputSchema: listDirSchema,
        },
        (args) => handleListDir(args)
    )

    server.registerTool(
        'ssh_file_info',
        {
            description: '获取远程文件信息（大小、数值 mode、权限文本、修改时间等）',
            inputSchema: fileInfoSchema,
        },
        (args) => handleFileInfo(args)
    )

    server.registerTool(
        'ssh_mkdir',
        {
            description:
                '以 SFTP 登录身份创建远程目录，连接 runAs 仅影响命令执行；返回实际 owner、group 和 mode，不自动修改权限；' +
                '取消后停止创建后续目录和读取元信息；创建已确认后元信息不可用时保持 success=true，metadataStatus=unavailable；' +
                '已派发但结果未确认时返回 operationStatus=unknown 和 mkdirPath，可用 ssh_file_info 检查',
            inputSchema: mkdirSchema,
        },
        (args, extra) => handleMkdir(args, extra?.signal)
    )

    server.registerTool(
        'ssh_sync',
        {
            description:
                '智能文件同步（支持目录递归）\n' +
                '\n' +
                '复用 OpenSSH 主连接时只使用 rsync；本机或远端能力预检超时返回 timedOut=true 和阶段耗时\n' +
                '其他会话中，仅直连且使用已校验 key path 或可用 SSH agent 的会话探测 rsync；' +
                '本地、远端均可用 rsync 时使用 rsync，其余情况使用 SFTP\n' +
                'rsync 可实现增量传输，对大目录同步效率更高\n' +
                'SFTP 目录传输和预览共用服务端字节预算（SSH_MCP_SFTP_MAX_BYTES，默认 10 GiB），与 verify 校验预算独立；' +
                '超限返回 code=SFTP_SYNC_BYTE_LIMIT 和实际 maxBytes\n' +
                'background=true 返回 operationId；使用 ssh_operation_status 查询，使用 ssh_operation_read 读取结果\n' +
                '\n' +
                '用途：\n' +
                '- 同步本地目录到远程\n' +
                '- 从远程同步目录到本地\n' +
                '- 支持排除特定文件/目录\n' +
                '\n' +
                '示例：\n' +
                '- 上传目录: ssh_sync(alias="server", localPath="/local/dir", ' +
                'remotePath="/remote/dir", direction="upload")\n' +
                '- 下载目录: ssh_sync(alias="server", localPath="/local/dir", ' +
                'remotePath="/remote/dir", direction="download")\n' +
                '- 排除文件: ssh_sync(..., exclude=["*.log", "node_modules"])',
            inputSchema: syncSchema,
        },
        async (args, extra) => {
            if (args.background) {
                return startBackgroundSync(args, extra?.signal)
            }
            const { isToolError, ...result } = await runSync(args, extra)
            return { ...formatResult(result), ...(isToolError ? { isError: true } : {}) }
        }
    )
}
