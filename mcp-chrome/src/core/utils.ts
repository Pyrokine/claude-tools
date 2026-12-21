import { execFile } from 'child_process'
import { randomUUID } from 'crypto'
import { chmod, lstat, mkdir, open, opendir, readFile, realpath, rename, rm } from 'fs/promises'
import { tmpdir } from 'os'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'path'
import { promisify } from 'util'
import { formatErrorResponse, StructuredToolError, TimeoutError } from './errors.js'

type BudgetKind = 'navigation' | 'read'

function navigationBudgetExpired(kind: BudgetKind): TimeoutError {
    return new TimeoutError(`${kind} timeout: request budget exhausted`, {
        actionExecuted: kind === 'read' ? false : 'unknown',
        actionStatus: kind === 'read' ? 'failed' : 'unknown',
        retryable: false,
    })
}

export function remainingNavigationTimeout(deadline: number, kind: BudgetKind = 'navigation'): number {
    const remaining = deadline - Date.now()
    if (remaining <= 0) {
        throw navigationBudgetExpired(kind)
    }
    return remaining
}

export async function withNavigationBudget<T>(
    operation: () => Promise<T>,
    deadline?: number,
    signal?: AbortSignal,
    kind: BudgetKind = 'navigation'
): Promise<T> {
    signal?.throwIfAborted()
    if (deadline === undefined && signal === undefined) {
        return operation()
    }
    const remaining = deadline === undefined ? undefined : remainingNavigationTimeout(deadline, kind)
    let timer: ReturnType<typeof setTimeout> | undefined
    let onAbort: (() => void) | undefined
    try {
        const result = await Promise.race([
            new Promise<never>((_resolve, reject) => {
                if (remaining !== undefined) {
                    timer = setTimeout(() => reject(navigationBudgetExpired(kind)), remaining)
                }
                onAbort = () => reject(signal?.reason ?? new Error('Request cancelled'))
                signal?.addEventListener('abort', onAbort, { once: true })
                if (signal?.aborted) {
                    onAbort()
                }
            }),
            operation(),
        ])
        signal?.throwIfAborted()
        if (deadline !== undefined) {
            remainingNavigationTimeout(deadline, kind)
        }
        return result
    } finally {
        clearTimeout(timer)
        if (onAbort) {
            signal?.removeEventListener('abort', onAbort)
        }
    }
}

export async function withNavigationMetadata<T>(operation: () => Promise<T>): Promise<T> {
    try {
        return await operation()
    } catch (error) {
        const { error: detail } = JSON.parse(formatErrorResponse(error).content[0]!.text) as {
            error: { code: string; message: string; context?: Record<string, unknown> }
        }
        throw new StructuredToolError(detail.code, detail.message, '导航已完成，请读取当前页面核验结果，勿重复导航', {
            ...detail.context,
            actionExecuted: true,
            actionStatus: 'completed',
            failureStage: 'metadata',
            retryable: false,
        })
    }
}

export async function waitForNavigationQueue(
    previous: Promise<void>,
    deadline?: number,
    signal?: AbortSignal
): Promise<void> {
    signal?.throwIfAborted()
    if (deadline === undefined && signal === undefined) {
        return previous
    }
    const expired = () =>
        new StructuredToolError('TIMEOUT', 'navigation timeout while waiting for an operation', '请回读页面状态', {
            actionExecuted: false,
            actionStatus: 'failed',
            failureStage: 'queue',
            retryable: false,
        })
    const remaining = deadline === undefined ? undefined : deadline - Date.now()
    if (remaining !== undefined && remaining <= 0) {
        throw expired()
    }
    let timer: ReturnType<typeof setTimeout> | undefined
    let onAbort: (() => void) | undefined
    try {
        await new Promise<void>((resolve, reject) => {
            if (remaining !== undefined) {
                timer = setTimeout(() => reject(expired()), remaining)
            }
            onAbort = () => reject(signal?.reason ?? new Error('Request cancelled'))
            signal?.addEventListener('abort', onAbort, { once: true })
            if (signal?.aborted) {
                onAbort()
            }
            previous.then(resolve, reject)
        })
        signal?.throwIfAborted()
        if (deadline !== undefined && Date.now() >= deadline) {
            throw expired()
        }
    } finally {
        clearTimeout(timer)
        if (onAbort) {
            signal?.removeEventListener('abort', onAbort)
        }
    }
}

export const TMP_PATH_PREFIX = 'tmp:'
export const CWD_PATH_PREFIX = 'cwd:'

export type ScopedPathScope = 'tmp' | 'cwd'

export interface ResolvedScopedPath {
    absolutePath: string
    scope: ScopedPathScope
    root: string
}

const TEMP_SESSION_MARKER = '.mcp-chrome-session'
const TEMP_SESSION_TTL_MS = 24 * 60 * 60 * 1000
export const TEMP_OUTPUT_RETENTION =
    '受控临时会话超过 24 小时、所属进程退出后，后续启动时会清理；长期保留请使用 cwd: 输出'
const TEMP_MAX_ENTRIES = 256
const TEMP_MAX_BYTES = 128 * 1024 * 1024
const tempRoots = new Map<string, Promise<string>>()
const activeTempRoots = new Set<string>()
const writeLocks = new Map<string, Promise<void>>()
const execFileAsync = promisify(execFile)

/**
 * 转义 XPath 字符串字面量（处理包含引号的值）
 *
 * @example
 * ```ts
 * escapeXPathString(`It's a "test"`) // concat('It', "'", 's a "test"')
 * ```
 */
export function escapeXPathString(str: string): string {
    if (!str.includes("'")) {
        return `'${str}'`
    }
    if (!str.includes('"')) {
        return `"${str}"`
    }
    // 同时包含单双引号，使用 concat() 拼接
    const parts: string[] = []
    let current = ''
    for (const char of str) {
        if (char === "'") {
            if (current) {
                parts.push(`'${current}'`)
                current = ''
            }
            parts.push(`"'"`)
        } else {
            current += char
        }
    }
    if (current) {
        parts.push(`'${current}'`)
    }
    return `concat(${parts.join(', ')})`
}

export function getWindowsPowerShellEnv(): NodeJS.ProcessEnv {
    return Object.fromEntries(Object.entries(process.env).filter(([name]) => name.toLowerCase() !== 'psmodulepath'))
}

async function restrictPrivatePath(path: string, directory: boolean): Promise<void> {
    if (process.platform !== 'win32') {
        await chmod(path, directory ? 0o700 : 0o600)
        return
    }
    const script = `
$ErrorActionPreference = 'Stop'
$p = $env:MCP_CHROME_PRIVATE_PATH
$current = [System.Security.Principal.WindowsIdentity]::GetCurrent().User
$system = [System.Security.Principal.SecurityIdentifier]::new('S-1-5-18')
$admins = [System.Security.Principal.SecurityIdentifier]::new('S-1-5-32-544')
$allowed = @($current.Value, $system.Value, $admins.Value)
$acl = ${directory ? '[IO.Directory]' : '[IO.File]'}::GetAccessControl($p)
if ($acl.GetOwner([System.Security.Principal.SecurityIdentifier]).Value -ne $current.Value) { throw 'unexpected owner' }
$acl.SetAccessRuleProtection($true, $false)
foreach ($rule in @($acl.GetAccessRules($true, $true, [System.Security.Principal.SecurityIdentifier]))) {
    [void]$acl.RemoveAccessRuleSpecific($rule)
}
$inherit = if (${directory ? '$true' : '$false'}) {
    [System.Security.AccessControl.InheritanceFlags]'ContainerInherit,ObjectInherit'
} else {
    [System.Security.AccessControl.InheritanceFlags]::None
}
foreach ($sid in @($current, $system, $admins)) {
    $rule = [System.Security.AccessControl.FileSystemAccessRule]::new(
        $sid, [System.Security.AccessControl.FileSystemRights]::FullControl, $inherit,
        [System.Security.AccessControl.PropagationFlags]::None,
        [System.Security.AccessControl.AccessControlType]::Allow)
    [void]$acl.AddAccessRule($rule)
}
# Persist the modified DACL without requesting permission to write audit rules.
if (${directory ? '$true' : '$false'}) {
    [IO.Directory]::SetAccessControl($p, $acl)
} else {
    [IO.File]::SetAccessControl($p, $acl)
}
$actual = ${directory ? '[IO.Directory]' : '[IO.File]'}::GetAccessControl($p)
if (-not $actual.AreAccessRulesProtected -or
    $actual.GetOwner([System.Security.Principal.SecurityIdentifier]).Value -ne $current.Value) {
    throw 'private ACL not applied'
}
$ownerAllowed = $false
foreach ($rule in $actual.GetAccessRules($true, $true, [System.Security.Principal.SecurityIdentifier])) {
    if ($rule.IsInherited -or $rule.AccessControlType -ne 'Allow' -or
        $allowed -notcontains $rule.IdentityReference.Value) { throw 'unexpected ACL entry' }
    if ($rule.IdentityReference.Value -eq $current.Value -and
        ($rule.FileSystemRights -band [System.Security.AccessControl.FileSystemRights]::FullControl) -eq
        [System.Security.AccessControl.FileSystemRights]::FullControl) { $ownerAllowed = $true }
}
if (-not $ownerAllowed) { throw 'owner cannot read private output' }
[Console]::WriteLine('usable')`
    try {
        const result = await execFileAsync(
            'powershell.exe',
            ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')],
            {
                env: { ...getWindowsPowerShellEnv(), MCP_CHROME_PRIVATE_PATH: path },
                timeout: 10_000,
                windowsHide: true,
                maxBuffer: 16_384,
            }
        )
        if (result.stdout.trim() === 'usable') {
            return
        }
    } catch (error) {
        const reason =
            (error as NodeJS.ErrnoException).code === 'ENOENT'
                ? '找不到 PowerShell，无法验证私有文件权限'
                : error instanceof Error && error.message.includes('unexpected owner')
                  ? '输出路径的所有者与当前用户不一致'
                  : 'PowerShell 无法设置或验证私有文件权限'
        throw new Error(`privacy_not_enforced_on_windows: ${reason}`, { cause: error })
    }
    throw new Error('privacy_not_enforced_on_windows: 私有 DACL 未通过验证')
}

async function assertRealDirectory(path: string): Promise<void> {
    const info = await lstat(path)
    if (!info.isDirectory() || info.isSymbolicLink() || (process.getuid && info.uid !== process.getuid())) {
        throw new Error(`受控临时目录不属于当前用户或不是普通目录: ${path}`)
    }
}

async function assertCurrentSession(root: string): Promise<void> {
    await assertRealDirectory(root)
    const markerPath = join(root, TEMP_SESSION_MARKER)
    const info = await lstat(markerPath)
    if (!info.isFile() || info.isSymbolicLink() || info.size > 256) {
        throw new Error('受控临时会话归属标记无效，拒绝写入')
    }
    const marker = await readFile(markerPath, 'utf8')
    if (marker !== JSON.stringify({ version: 1, session: basename(root), pid: process.pid })) {
        throw new Error('受控临时会话归属标记已变化，拒绝写入')
    }
}

async function cleanupExpiredSessions(root: string): Promise<void> {
    const entries = await opendir(root)
    const scan = async (): Promise<void> => {
        const started = Date.now()
        for (let inspected = 0; inspected < 128 && Date.now() - started <= 200; ++inspected) {
            const entry = await entries.read()
            if (!entry) {
                await entries.close()
                return
            }
            if (!entry.isDirectory() || !entry.name.startsWith('session-')) {
                continue
            }
            const path = join(root, entry.name)
            try {
                await assertRealDirectory(path)
                const markerPath = join(path, TEMP_SESSION_MARKER)
                const info = await lstat(markerPath)
                if (!info.isFile() || info.isSymbolicLink() || info.size > 256) {
                    continue
                }
                const marker: unknown = JSON.parse(await readFile(markerPath, 'utf8'))
                if (
                    !marker ||
                    typeof marker !== 'object' ||
                    !('session' in marker) ||
                    marker.session !== entry.name ||
                    !('pid' in marker) ||
                    typeof marker.pid !== 'number' ||
                    !Number.isSafeInteger(marker.pid) ||
                    marker.pid < 1 ||
                    !('version' in marker) ||
                    marker.version !== 1
                ) {
                    continue
                }
                const stats = await lstat(path)
                if (Date.now() - stats.mtimeMs <= TEMP_SESSION_TTL_MS) {
                    continue
                }
                try {
                    process.kill(marker.pid, 0)
                    continue
                } catch (error) {
                    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') {
                        continue
                    }
                }
                await rm(path, { recursive: true })
            } catch (error) {
                if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
                    console.warn('[mcp-chrome] 受控临时会话清理失败:', error)
                }
            }
        }
        setImmediate(() => {
            void scan().catch(async (error: unknown) => {
                console.warn('[mcp-chrome] 受控临时会话扫描失败:', error)
                await entries.close().catch(() => undefined)
            })
        })
    }
    try {
        await scan()
    } catch (error) {
        await entries.close().catch(() => undefined)
        throw error
    }
}

export async function getControlledTempRoot(serverName: string): Promise<string> {
    const cached = tempRoots.get(serverName)
    if (cached) {
        const session = await cached
        await assertCurrentSession(session)
        return session
    }
    const initialize = (async () => {
        const root = join(tmpdir(), 'claude-tools', serverName)
        await mkdir(root, { recursive: true, mode: 0o700 })
        await assertRealDirectory(dirname(root))
        await assertRealDirectory(root)
        await restrictPrivatePath(root, true)
        await cleanupExpiredSessions(root)

        const name = `session-${randomUUID()}`
        const session = join(root, name)
        await mkdir(session, { mode: 0o700 })
        try {
            await restrictPrivatePath(session, true)
            const markerPath = join(session, TEMP_SESSION_MARKER)
            const handle = await open(markerPath, 'wx', 0o600)
            try {
                await restrictPrivatePath(markerPath, false)
                await handle.writeFile(JSON.stringify({ version: 1, session: name, pid: process.pid }))
            } finally {
                await handle.close()
            }
            const canonical = await realpath(session)
            activeTempRoots.add(canonical)
            return canonical
        } catch (error) {
            await rm(session, { recursive: true }).catch(() => undefined)
            throw error
        }
    })()
    tempRoots.set(serverName, initialize)
    try {
        return await initialize
    } catch (error) {
        tempRoots.delete(serverName)
        throw error
    }
}

export async function resolveScopedInputPath(rawPath: string, serverName: string): Promise<ResolvedScopedPath> {
    return resolveScopedPath(rawPath, serverName)
}

export async function resolveScopedOutputPath(rawPath: string, serverName: string): Promise<ResolvedScopedPath> {
    return resolveScopedPath(rawPath, serverName)
}

export async function ensureParentDir(path: string): Promise<void> {
    const parent = dirname(path)
    const managedRoot = [...activeTempRoots].find((root) => isWithinRoot(resolve(path), root))
    if (managedRoot) {
        await assertCurrentSession(managedRoot)
    }
    await mkdir(parent, { recursive: true, mode: 0o700 })
    if (managedRoot) {
        const canonicalParent = await realpath(parent)
        assertWithinRoot(canonicalParent, managedRoot)
        await restrictPrivatePath(canonicalParent, true)
    }
}

async function countMissingDirectories(root: string, parent: string): Promise<number> {
    let current = resolve(parent)
    let missing = 0
    while (current !== root) {
        if (!isWithinRoot(current, root)) {
            throw new Error('受控临时会话输出路径超出目录范围')
        }
        if (missing > TEMP_MAX_ENTRIES) {
            return missing
        }
        try {
            const info = await lstat(current)
            if (!info.isDirectory() || info.isSymbolicLink()) {
                // noinspection ExceptionCaughtLocallyJS -- Report failure
                throw new Error(`输出父路径不是普通目录: ${current}`)
            }
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
                throw error
            }
            ++missing
        }
        current = dirname(current)
    }
    return missing
}

async function checkTempQuota(root: string, path: string, dataSize: number, additionalDirs: number): Promise<void> {
    let entries = 0
    let bytes = 0
    const rejectQuota = (dimension: string, complete: boolean, replacedBytes = 0, extraEntry = 1): never => {
        throw new StructuredToolError(
            'TEMP_OUTPUT_QUOTA_EXCEEDED',
            `受控临时会话超过 ${TEMP_MAX_ENTRIES} 项或 ${TEMP_MAX_BYTES} 字节上限`,
            '使用 cwd: 指定仓库内路径保存后续输出；已有输出保留，勿自动重放已执行脚本',
            {
                scope: 'tmp',
                dimension,
                limits: { entries: TEMP_MAX_ENTRIES, bytes: TEMP_MAX_BYTES },
                usage: { entries, bytes, complete },
                remaining: complete
                    ? { entries: Math.max(0, TEMP_MAX_ENTRIES - entries), bytes: Math.max(0, TEMP_MAX_BYTES - bytes) }
                    : null,
                requested: {
                    bytes: dataSize,
                    additionalDirectories: additionalDirs,
                    additionalDirectoriesExact: additionalDirs <= TEMP_MAX_ENTRIES,
                    additionalEntries: extraEntry,
                    replacedBytes,
                },
                projected: complete
                    ? {
                          entries: entries + additionalDirs + extraEntry,
                          bytes: bytes - replacedBytes + dataSize + additionalDirs * 4096,
                      }
                    : null,
            }
        )
    }
    if (dataSize > TEMP_MAX_BYTES) {
        rejectQuota('single_file_bytes', false)
    }
    const pending = [root]
    while (pending.length > 0) {
        const directory = pending.pop()!
        const files = await opendir(directory)
        for await (const entry of files) {
            const item = join(directory, entry.name)
            const stats = await lstat(item)
            if (stats.isSymbolicLink() || (!stats.isDirectory() && !stats.isFile())) {
                throw new Error('受控临时会话包含无法计入配额的文件类型')
            }
            ++entries
            bytes += stats.size
            if (entries > TEMP_MAX_ENTRIES) {
                rejectQuota('entries', false)
            }
            if (bytes > TEMP_MAX_BYTES) {
                rejectQuota('bytes', false)
            }
            if (stats.isDirectory()) {
                pending.push(item)
            }
        }
    }
    let previousSize = 0
    let extraEntry = 1
    try {
        const existing = await lstat(path)
        if (!existing.isFile() || existing.isSymbolicLink()) {
            // noinspection ExceptionCaughtLocallyJS -- Report failure
            throw new Error(`不能覆盖非普通文件: ${path}`)
        }
        previousSize = existing.size
        extraEntry = 0
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
            throw error
        }
    }
    if (entries + additionalDirs + extraEntry > TEMP_MAX_ENTRIES) {
        rejectQuota('entries', true, previousSize, extraEntry)
    }
    if (bytes - previousSize + dataSize + additionalDirs * 4096 > TEMP_MAX_BYTES) {
        rejectQuota('bytes', true, previousSize, extraEntry)
    }
}

export function isControlledTempOutput(path: string): boolean {
    return [...activeTempRoots].some((root) => isWithinRoot(resolve(path), root))
}

export async function writePrivateFile(
    path: string,
    data: string | Buffer,
    encoding?: BufferEncoding,
    assertActive?: () => void,
    beforePublish?: () => Promise<void>
): Promise<void> {
    return writePrivateFiles([{ path, data, encoding }], assertActive, beforePublish)
}

export async function writePrivateFiles(
    files: Array<{ path: string; data: string | Buffer; encoding?: BufferEncoding }>,
    assertActive?: () => void,
    beforePublish?: () => Promise<void>,
    onPublished?: (path: string) => void
): Promise<void> {
    const entries = files.map((file) => ({
        ...file,
        root: [...activeTempRoots].find((item) => isWithinRoot(resolve(file.path), item)),
    }))
    if (new Set(entries.map(({ path }) => resolve(path))).size !== entries.length) {
        throw new Error('输出文件路径重复')
    }
    const roots = [...new Set(entries.flatMap(({ root }) => (root ? [root] : [])))].sort()
    const write = async (): Promise<void> => {
        const staged: Array<{ path: string; tempPath: string }> = []
        try {
            for (const { path, data, encoding, root } of entries) {
                assertActive?.()
                if (root) {
                    const missing = await countMissingDirectories(root, dirname(path))
                    await checkTempQuota(
                        root,
                        path,
                        Buffer.isBuffer(data) ? data.length : Buffer.byteLength(data, encoding),
                        missing
                    )
                }
                assertActive?.()
                await ensureParentDir(path)
                assertActive?.()
                const tempPath = join(dirname(path), `.${basename(path)}.tmp-${randomUUID()}`)
                const handle = await open(tempPath, 'wx', 0o600)
                staged.push({ path, tempPath })
                let closed = false
                try {
                    await restrictPrivatePath(tempPath, false)
                    assertActive?.()
                    await handle.writeFile(data, encoding)
                    await handle.close()
                    closed = true
                } finally {
                    if (!closed) {
                        await handle.close().catch(() => undefined)
                    }
                }
                assertActive?.()
            }
            for (const entry of staged) {
                assertActive?.()
                if (beforePublish) {
                    await beforePublish()
                    assertActive?.()
                }
                await rename(entry.tempPath, entry.path)
                entry.tempPath = ''
                onPublished?.(entry.path)
            }
        } finally {
            for (const { tempPath } of staged) {
                if (tempPath) {
                    await rm(tempPath, { force: true }).catch(() => undefined)
                }
            }
        }
    }
    const lock = async (index: number): Promise<void> => {
        if (index === roots.length) {
            return write()
        }
        const root = roots[index]!
        // noinspection ES6MissingAwait -- 登记后续写入前需要保留队列中的 Promise
        const previous = writeLocks.get(root) ?? Promise.resolve()
        const next = previous.catch(() => undefined).then(() => lock(index + 1))
        writeLocks.set(root, next)
        try {
            await next
        } finally {
            if (writeLocks.get(root) === next) {
                writeLocks.delete(root)
            }
        }
    }
    return lock(0)
}

function pathArgumentError(rawPath: string, message: string): StructuredToolError {
    return new StructuredToolError(
        'INVALID_ARGUMENT',
        message,
        '使用 tmp: 或 cwd: 指定允许目录内的相对路径，不包含 .. 组件',
        { path: rawPath, cwd: process.cwd() }
    )
}

function validatePortableOutputPath(rawPath: string): void {
    if (
        rawPath !== rawPath.trim() ||
        /[<>"|?*]/.test(rawPath) ||
        [...rawPath].some((character) => character.charCodeAt(0) < 32) ||
        /^[/\\]{2}[.?][/\\]/.test(rawPath)
    ) {
        throw pathArgumentError(rawPath, '路径包含 Windows 不支持的字符或设备前缀')
    }
    const prefixed = rawPath.startsWith(TMP_PATH_PREFIX) || rawPath.startsWith(CWD_PATH_PREFIX)
    const value = rawPath.replace(/^(?:tmp:|cwd:)/, '')
    const drive = !prefixed && isAbsolute(value) && /^[a-zA-Z]:[\\/]/.test(value)
    const components = value.split(/[\\/]+/).filter(Boolean)
    if (components.includes('..')) {
        throw pathArgumentError(rawPath, '路径不允许包含 .. 组件')
    }
    for (let i = 0; i < components.length; i++) {
        const part = components[i]
        if (part === '.' || (i === 0 && drive && /^[a-zA-Z]:$/.test(part))) {
            continue
        }
        if (part.endsWith(' ') || part.endsWith('.') || part.includes(':')) {
            throw pathArgumentError(rawPath, `路径包含 Windows 不支持的组件: ${part}`)
        }
        const base = part.split('.')[0].toUpperCase()
        if (/^(?:CON|PRN|AUX|NUL|CONIN\$|CONOUT\$)$/.test(base) || /^(?:COM|LPT)[1-9¹²³]$/.test(base)) {
            throw pathArgumentError(rawPath, `路径包含 Windows 保留设备名: ${part}`)
        }
    }
}

async function resolveScopedPath(rawPath: string, serverName: string): Promise<ResolvedScopedPath> {
    validatePortableOutputPath(rawPath)
    if (!rawPath) {
        throw pathArgumentError(rawPath, '路径不能为空')
    }
    const cwdRoot = await realpath(process.cwd())
    if (rawPath.startsWith(CWD_PATH_PREFIX)) {
        return resolveRelativeScopedPath(rawPath.slice(CWD_PATH_PREFIX.length), cwdRoot, 'cwd', 'cwd:')
    }
    const tempRoot = await getControlledTempRoot(serverName)
    if (rawPath.startsWith(TMP_PATH_PREFIX)) {
        return resolveRelativeScopedPath(rawPath.slice(TMP_PATH_PREFIX.length), tempRoot, 'tmp', 'tmp:')
    }
    if (isAbsolute(rawPath)) {
        return resolveAbsoluteScopedPath(rawPath, cwdRoot, tempRoot)
    }
    return resolveRelativeScopedPath(rawPath, tempRoot, 'tmp')
}

async function resolveRelativeScopedPath(
    relativePath: string,
    root: string,
    scope: ScopedPathScope,
    prefix?: 'cwd:' | 'tmp:'
): Promise<ResolvedScopedPath> {
    const rawPath = `${prefix ?? ''}${relativePath}`
    if (!relativePath) {
        throw pathArgumentError(rawPath, prefix ? `${prefix} 后面必须跟相对路径` : '路径不能为空')
    }
    if (isAbsolute(relativePath)) {
        throw pathArgumentError(rawPath, prefix ? `${prefix} 只接受相对路径` : '相对路径不能是绝对路径')
    }
    if (relativePath.split(/[\\/]+/).some((segment) => segment === '..')) {
        throw pathArgumentError(rawPath, prefix ? `${prefix} 路径不允许包含 .. 组件` : '相对路径不允许包含 .. 组件')
    }

    const candidate = resolve(root, relativePath)
    const canonicalCandidate = await canonicalizeOrAncestor(candidate)
    assertWithinRoot(canonicalCandidate, root)
    return { absolutePath: candidate, scope, root }
}

async function resolveAbsoluteScopedPath(
    absolutePath: string,
    cwdRoot: string,
    tempRoot: string
): Promise<ResolvedScopedPath> {
    const canonicalCandidate = await canonicalizeOrAncestor(absolutePath)
    if (isWithinRoot(canonicalCandidate, tempRoot)) {
        return { absolutePath, scope: 'tmp', root: tempRoot }
    }
    if (isWithinRoot(canonicalCandidate, cwdRoot)) {
        return { absolutePath, scope: 'cwd', root: cwdRoot }
    }
    throw new StructuredToolError(
        'PATH_NOT_ALLOWED',
        `路径超出允许范围: ${absolutePath}，仅允许受控临时目录或当前工作目录`,
        '使用 tmp: 或 cwd: 指定允许目录内的相对路径；允许根目录见 error.context',
        { path: absolutePath, cwd: cwdRoot, allowedRoots: [cwdRoot, tempRoot] }
    )
}

async function canonicalizeOrAncestor(path: string): Promise<string> {
    try {
        return await realpath(path)
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
            throw error
        }
        const tail: string[] = []
        let current = resolve(path)
        while (true) {
            const parent = dirname(current)
            if (parent === current) {
                throw new Error(`无法解析路径: ${path}`, { cause: error })
            }
            tail.unshift(basename(current))
            current = parent
            try {
                return resolve(await realpath(current), ...tail)
            } catch (ancestorError) {
                if ((ancestorError as NodeJS.ErrnoException).code !== 'ENOENT') {
                    throw ancestorError
                }
            }
        }
    }
}

function assertWithinRoot(path: string, root: string): void {
    if (!isWithinRoot(path, root)) {
        throw new StructuredToolError(
            'PATH_NOT_ALLOWED',
            `路径超出允许范围: ${path}，仅允许受控临时目录或当前工作目录`,
            '使用 tmp: 或 cwd: 指定允许目录内的相对路径；允许根目录见 error.context',
            { path, cwd: process.cwd(), allowedRoots: [root] }
        )
    }
}

function isWithinRoot(path: string, root: string): boolean {
    const pathFromRoot = relative(root, path)
    if (pathFromRoot === '') {
        return true
    }
    if (isAbsolute(pathFromRoot)) {
        return false
    }
    return !pathFromRoot.split(/[\\/]+/).some((segment) => segment === '..')
}
