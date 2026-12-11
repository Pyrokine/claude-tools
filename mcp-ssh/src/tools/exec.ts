/**
 * 命令执行工具组
 *
 * ssh_exec, ssh_exec_as_user, ssh_exec_sudo,
 * ssh_exec_batch, ssh_quick_exec, ssh_exec_parallel
 */

import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import type { RequestHandlerExtra } from '@modelcontextprotocol/sdk/shared/protocol.js'
import type { ServerNotification, ServerRequest } from '@modelcontextprotocol/sdk/types.js'
import { randomUUID } from 'crypto'
import { posix } from 'node:path'
import { z } from 'zod'
import { classifyCommandRisk, type CommandRisk } from '../command-risk.js'
import * as fileOps from '../file-ops.js'
import { OpenSshError } from '../openssh.js'
import { encodedPowershell, quotePowershell, sftpPath } from '../remote-platform.js'
import { sessionManager } from '../session-manager.js'
import { sftpOperationOutcome } from '../sftp-timeout.js'
import {
    DEFAULT_EXEC_MAX_OUTPUT_SIZE,
    DEFAULT_EXEC_TIMEOUT_MS,
    type ExecResult,
    HARD_EXEC_MAX_OUTPUT_SIZE,
} from '../types.js'
import { utf8SafeEnd } from '../utf8.js'
import { windowsTemporaryPathScript } from '../windows-acl.js'
import { operationTimeoutSchema, sshPortSchema } from './schema.js'
import { escapeShellArg, formatError, formatResult } from './utils.js' // ========== Schemas ==========

// ========== Schemas ==========

const maxOutputSizeSchema = z
    .number()
    .int()
    .positive()
    .max(HARD_EXEC_MAX_OUTPUT_SIZE)
    .optional()
    .describe('stdout/stderr 各自的 UTF-8 字节上限，超过后截断并返回提示')

const stdinSchema = z
    .string()
    .optional()
    .describe('以 UTF-8 写入执行通道的标准输入并发送 EOF；省略时保持原行为，输入独立于命令和脚本内容')

const execSchema = z.object({
    stdin: stdinSchema,
    alias: z.string().describe('连接别名'),
    command: z.string().describe('要执行的命令'),
    timeout: z
        .number()
        .optional()
        .describe(
            '超时（毫秒），默认 30000；尚未启动且无需 PTY 或 stdin 的长命令可用 ssh_operation_start 跟踪，交互命令可用 ssh_pty_start'
        ),
    cwd: z.string().optional().describe('工作目录（可选）'),
    env: z.record(z.string(), z.string()).optional().describe('额外环境变量'),
    pty: z.boolean().optional().describe('是否使用 PTY 模式（用于 top 等交互式命令）'),
    maxOutputSize: maxOutputSizeSchema,
    runAs: z.string().optional().describe('本次命令使用的目标用户，覆盖连接级 runAs'),
    useLoginUser: z.boolean().optional().describe('设为 true 时跳过连接级 runAs，直接以登录用户执行'),
    loadProfile: z.boolean().optional().describe('runAs 执行时是否加载目标用户 shell 配置，默认 true'),
})

const execAsUserSchema = z.object({
    alias: z.string().describe('连接别名'),
    command: z.string().describe('要执行的命令'),
    targetUser: z.string().optional().describe('目标用户名，不传时使用连接级 runAs'),
    timeout: z.number().optional().describe('超时（毫秒）'),
    cwd: z.string().optional().describe('工作目录（可选）'),
    env: z.record(z.string(), z.string()).optional().describe('额外环境变量'),
    maxOutputSize: maxOutputSizeSchema,
    loadProfile: z
        .boolean()
        .optional()
        .describe('是否加载目标用户的 shell 配置（默认 true），profile 加载慢导致超时时设为 false'),
})

const execSudoSchema = z.object({
    alias: z.string().describe('连接别名'),
    command: z.string().describe('要执行的命令'),
    sudoPassword: z.string().optional().describe('sudo 密码（如果需要）'),
    timeout: z.number().optional().describe('超时（毫秒）'),
    maxOutputSize: maxOutputSizeSchema,
    runAs: z.string().optional().describe('本次命令使用的目标用户，覆盖连接级 runAs'),
    useLoginUser: z.boolean().optional().describe('设为 true 时跳过连接级 runAs，直接以登录用户执行'),
    loadProfile: z.boolean().optional().describe('runAs 执行时是否加载目标用户 shell 配置，默认 true'),
})

const execBatchSchema = z.object({
    alias: z.string().describe('连接别名'),
    commands: z.array(z.string()).describe('命令列表'),
    stopOnError: z.boolean().optional().describe('遇到错误是否停止，默认 true'),
    timeout: z.number().optional().describe('每条命令的超时（毫秒）'),
})

const quickExecSchema = z.object({
    host: z.string().describe('服务器地址'),
    user: z.string().describe('用户名'),
    command: z.string().describe('要执行的命令'),
    password: z.string().optional().describe('密码'),
    keyPath: z.string().optional().describe('密钥路径'),
    agent: z.string().optional().describe('SSH agent socket 或 Windows named pipe'),
    remotePlatform: z.enum(['posix', 'windows']).optional().describe('远端平台，默认 posix'),
    commandShell: z.enum(['posix', 'cmd', 'powershell']).optional().describe('远端命令 shell'),
    port: sshPortSchema.optional().describe('SSH 端口，默认 22'),
    readyTimeout: z.number().int().positive().max(600000).optional().describe('等待 SSH ready 的超时，默认 30000'),
    timeout: z.number().optional().describe('命令执行超时（毫秒），默认 30000'),
})

const EXEC_PARALLEL_MAX_ALIASES = 32
const EXEC_PARALLEL_DEFAULT_CONCURRENCY = 4
const EXEC_PARALLEL_MAX_CONCURRENCY = 8

const execParallelSchema = z.object({
    aliases: z.array(z.string()).min(1).max(EXEC_PARALLEL_MAX_ALIASES).describe('连接别名列表'),
    command: z.string().describe('要执行的命令'),
    timeout: z.number().optional().describe('每个命令的超时（毫秒），默认 30000'),
    maxOutputSize: maxOutputSizeSchema,
    maxConcurrency: z
        .number()
        .int()
        .positive()
        .max(EXEC_PARALLEL_MAX_CONCURRENCY)
        .optional()
        .describe('最大并发执行数，默认 4，最大 8'),
})

const execScriptSchema = z.object({
    alias: z.string().describe('连接别名'),
    script: z.string().describe('脚本内容'),
    stdin: stdinSchema,
    interpreter: z.string().optional().describe('解释器可执行文件名或路径，POSIX 默认 bash，Windows 默认连接 shell'),
    interpreterArgs: z
        .array(z.string().refine((value) => !value.includes('\0'), '解释器参数不能包含 NUL'))
        .optional()
        .describe('解释器参数数组，默认空数组，例如 python3 配合 ["-I"]；每项作为独立参数传递'),
    targetUser: z.string().optional().describe('目标用户名，优先级高于 runAs'),
    runAs: z.string().optional().describe('本次脚本使用的目标用户'),
    cwd: z.string().optional().describe('工作目录（可选）'),
    remoteTempDir: z
        .string()
        .min(1)
        .refine((value) => !/[\r\n\0]/.test(value), '暂存目录不能包含 NUL 或换行')
        .optional()
        .describe('已存在的可信远端暂存目录绝对路径，与 cwd 独立；默认 POSIX /tmp 或 Windows 系统临时目录'),
    env: z.record(z.string(), z.string()).optional().describe('额外环境变量'),
    timeout: operationTimeoutSchema
        .optional()
        .describe(
            '上传、准备、执行各阶段的独立超时，最大 3600000 ms；清理独立计时，使用该值与 30000 ms 中的较小值，省略时为 30000 ms；未传时命令默认 30000 ms、SFTP 默认 600000 ms；宿主请求期限单独生效，长任务用 ssh_operation_start'
        ),
    keepScript: z.boolean().optional().describe('是否保留远端临时脚本，默认 false'),
    maxOutputSize: maxOutputSizeSchema,
})

// ========== Handlers ==========

async function handleExec(
    args: z.infer<typeof execSchema>,
    extra?: RequestHandlerExtra<ServerRequest, ServerNotification>
) {
    try {
        const result = await sessionManager.exec(args.alias, args.command, {
            stdin: args.stdin,
            signal: extra?.signal,
            timeout: args.timeout,
            cwd: args.cwd,
            env: args.env,
            pty: args.pty,
            maxOutputSize: args.maxOutputSize,
            runAs: args.runAs,
            useLoginUser: args.useLoginUser,
            loadProfile: args.loadProfile,
        })
        return formatResult({
            ...result,
            commandRisk: classifyCommandRisk(args.command, args.timeout ?? DEFAULT_EXEC_TIMEOUT_MS, result.shell),
        })
    } catch (error) {
        return formatError(error)
    }
}

async function handleExecAsUser(
    args: z.infer<typeof execAsUserSchema>,
    extra?: RequestHandlerExtra<ServerRequest, ServerNotification>
) {
    try {
        sessionManager.requirePosixPrivilege(args.alias)
        if (args.targetUser) {
            const result = await sessionManager.execAsUser(args.alias, args.command, args.targetUser, {
                timeout: args.timeout,
                signal: extra?.signal,
                cwd: args.cwd,
                env: args.env,
                maxOutputSize: args.maxOutputSize,
                loadProfile: args.loadProfile,
            })
            return formatResult({
                ...result,
                commandRisk: classifyCommandRisk(args.command, args.timeout ?? DEFAULT_EXEC_TIMEOUT_MS, result.shell),
            })
        }
        const result = await sessionManager.exec(args.alias, args.command, {
            timeout: args.timeout,
            signal: extra?.signal,
            cwd: args.cwd,
            env: args.env,
            maxOutputSize: args.maxOutputSize,
            loadProfile: args.loadProfile,
        })
        return formatResult({
            ...result,
            commandRisk: classifyCommandRisk(args.command, args.timeout ?? DEFAULT_EXEC_TIMEOUT_MS, result.shell),
        })
    } catch (error) {
        return formatError(error)
    }
}

async function handleExecSudo(
    args: z.infer<typeof execSudoSchema>,
    extra?: RequestHandlerExtra<ServerRequest, ServerNotification>
) {
    try {
        const result = await sessionManager.execSudo(args.alias, args.command, args.sudoPassword, {
            timeout: args.timeout,
            signal: extra?.signal,
            maxOutputSize: args.maxOutputSize,
            runAs: args.runAs,
            useLoginUser: args.useLoginUser,
            loadProfile: args.loadProfile,
        })
        return formatResult(result)
    } catch (error) {
        return formatError(error)
    }
}

const REQUEST_OUTPUT_LIMIT = 16 * 1024 * 1024

type RequestOutputBudget = { remaining: number; truncated: boolean }

function boundExecOutput<T extends Partial<ExecResult>>(result: T, budget: RequestOutputBudget): T {
    const bounded = { ...result }
    budget.truncated ||= result.stdoutTruncated === true || result.stderrTruncated === true
    for (const field of ['stdout', 'stderr', 'stdoutHead', 'stdoutTail', 'stderrHead', 'stderrTail'] as const) {
        const value = bounded[field]
        if (value === undefined) {
            continue
        }
        const bytes = Buffer.from(value)
        const end = utf8SafeEnd(
            bytes,
            0,
            Math.min(bytes.length, budget.remaining),
            field,
            budget.remaining < bytes.length,
            true
        )
        bounded[field] = bytes.subarray(0, end).toString('utf8')
        budget.remaining -= end
        if (end < bytes.length) {
            budget.truncated = true
            if (field.startsWith('stdout')) {
                bounded.stdoutTruncated = true
            } else {
                bounded.stderrTruncated = true
            }
        }
    }
    return bounded
}

function executionFailure(error: unknown): Partial<ExecResult> & { success: false; error: string } {
    const details = error && typeof error === 'object' && 'details' in error ? error.details : undefined
    return {
        ...(details && typeof details === 'object' ? details : {}),
        success: false,
        error: error instanceof Error ? error.message : String(error),
    }
}

async function handleExecBatch(
    args: z.infer<typeof execBatchSchema>,
    extra?: RequestHandlerExtra<ServerRequest, ServerNotification>
) {
    try {
        const stopOnError = args.stopOnError !== false
        type BatchEntry = { index: number; commandRedacted: true; commandRisk?: CommandRisk } & Partial<ExecResult>
        const results: BatchEntry[] = []
        const budget = { remaining: REQUEST_OUTPUT_LIMIT, truncated: false }

        for (let i = 0; i < args.commands.length; i++) {
            extra?.signal.throwIfAborted()
            try {
                const execResult = await sessionManager.exec(args.alias, args.commands[i], {
                    timeout: args.timeout,
                    signal: extra?.signal,
                    maxOutputSize: Math.max(1, Math.min(DEFAULT_EXEC_MAX_OUTPUT_SIZE, budget.remaining)),
                })
                results.push({
                    index: i,
                    commandRedacted: true,
                    commandRisk: classifyCommandRisk(
                        args.commands[i],
                        args.timeout ?? DEFAULT_EXEC_TIMEOUT_MS,
                        execResult.shell
                    ),
                    ...boundExecOutput(execResult, budget),
                })
                if (!execResult.success && stopOnError) {
                    break
                }
            } catch (err) {
                const failure = executionFailure(err)
                results.push({
                    index: i,
                    commandRedacted: true,
                    commandRisk: failure.shell
                        ? classifyCommandRisk(args.commands[i], args.timeout ?? DEFAULT_EXEC_TIMEOUT_MS, failure.shell)
                        : undefined,
                    ...boundExecOutput(failure, budget),
                })
                if (stopOnError || extra?.signal.aborted) {
                    break
                }
            }
        }

        return formatResult({
            success: results.every((r) => r.success),
            total: args.commands.length,
            executed: results.length,
            results,
            maxOutputBytes: REQUEST_OUTPUT_LIMIT,
            outputBytes: REQUEST_OUTPUT_LIMIT - budget.remaining,
            outputTruncated: budget.truncated || undefined,
        })
    } catch (error) {
        return formatError(error)
    }
}

async function handleQuickExec(
    args: z.infer<typeof quickExecSchema>,
    extra?: RequestHandlerExtra<ServerRequest, ServerNotification>
) {
    const tempAlias = `_quick_${randomUUID()}`
    try {
        extra?.signal.throwIfAborted()
        await sessionManager.connect(
            {
                host: args.host,
                port: args.port ?? 22,
                username: args.user,
                password: args.password,
                privateKeyPath: args.keyPath,
                agent: args.agent,
                remotePlatform: args.remotePlatform,
                commandShell: args.commandShell,
                alias: tempAlias,
                readyTimeout: args.readyTimeout,
            },
            undefined,
            extra?.signal
        )
        extra?.signal.throwIfAborted()
        const result = await sessionManager.exec(tempAlias, args.command, {
            timeout: args.timeout,
            signal: extra?.signal,
        })
        return formatResult(result)
    } catch (error) {
        return formatError(error)
    } finally {
        sessionManager.disconnect(tempAlias)
    }
}

async function mapWithConcurrency<T, R>(
    items: T[],
    limit: number,
    worker: (item: T, index: number) => Promise<R>,
    signal?: AbortSignal
): Promise<R[]> {
    const results = new Array<R>(items.length)
    let nextIndex = 0
    const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
        while (nextIndex < items.length) {
            signal?.throwIfAborted()
            const index = nextIndex++
            results[index] = await worker(items[index], index)
        }
    })
    await Promise.all(runners)
    return results
}

async function handleExecParallel(
    args: z.infer<typeof execParallelSchema>,
    extra?: RequestHandlerExtra<ServerRequest, ServerNotification>
) {
    try {
        const concurrency = Math.min(args.maxConcurrency ?? EXEC_PARALLEL_DEFAULT_CONCURRENCY, args.aliases.length)
        const budget = { remaining: REQUEST_OUTPUT_LIMIT, truncated: false }
        const results = await mapWithConcurrency(
            args.aliases,
            concurrency,
            async (alias) => {
                try {
                    const execResult = await sessionManager.exec(alias, args.command, {
                        timeout: args.timeout,
                        signal: extra?.signal,
                        maxOutputSize: Math.max(
                            1,
                            Math.min(args.maxOutputSize ?? DEFAULT_EXEC_MAX_OUTPUT_SIZE, budget.remaining)
                        ),
                    })
                    return { alias, ...boundExecOutput(execResult, budget) }
                } catch (err) {
                    return { alias, ...boundExecOutput(executionFailure(err), budget) }
                }
            },
            extra?.signal
        )

        return formatResult({
            success: results.every((r) => r.success),
            total: args.aliases.length,
            concurrency,
            results,
            maxOutputBytes: REQUEST_OUTPUT_LIMIT,
            outputBytes: REQUEST_OUTPUT_LIMIT - budget.remaining,
            outputTruncated: budget.truncated || undefined,
        })
    } catch (error) {
        return formatError(error)
    }
}

async function cleanupRemoteScript(
    cleanup: (timeout?: number) => Promise<void>,
    timeout?: number
): Promise<string | undefined> {
    try {
        await cleanup(Math.min(timeout ?? DEFAULT_EXEC_TIMEOUT_MS, DEFAULT_EXEC_TIMEOUT_MS))
        return undefined
    } catch (error) {
        return error instanceof Error ? error.message : String(error)
    }
}

function validateScriptUser(username: string | undefined): void {
    if (username !== undefined && !/^[a-zA-Z_][a-zA-Z0-9_-]*$/.test(username)) {
        throw new Error(`Invalid username: ${username}`)
    }
}

function resolveScriptUsers(args: z.infer<typeof execScriptSchema>): { effectiveUser?: string; loginUser?: string } {
    const session = sessionManager.listSessionDetails().find((item) => item.alias === args.alias)
    return {
        effectiveUser: args.targetUser ?? args.runAs ?? session?.runAs,
        loginUser: session?.username,
    }
}

export function windowsScriptContent(script: string, interpreter: string): string {
    const bom = String.fromCharCode(65279)
    if (interpreter.toLowerCase().startsWith('cmd')) {
        return `@chcp 65001>nul || exit /b 1\r\n${script.startsWith(bom) ? script.slice(1) : script}`
    }
    return script.startsWith(bom) ? script : bom + script
}

async function prepareRemoteScript(
    alias: string,
    remotePath: string,
    effectiveUser: string | undefined,
    loginUser: string | undefined,
    timeout: number | undefined,
    signal?: AbortSignal
): Promise<void> {
    const quotedPath = escapeShellArg(remotePath)
    const ownershipCommand =
        effectiveUser && effectiveUser !== loginUser ? `chown ${escapeShellArg(effectiveUser)} ${quotedPath} && ` : ''
    const result = await sessionManager.exec(alias, `${ownershipCommand}chmod 700 ${quotedPath}`, {
        timeout,
        signal,
        useLoginUser: true,
        maxOutputSize: 4096,
    })
    if (!result.success) {
        const reason = result.stderr || result.stdout || `exit code ${result.exitCode}`
        throw new Error(`prepare remote script failed: ${reason}`)
    }
}

function posixScriptTempCommand(directory?: string): string {
    if (directory === undefined) {
        return 'mktemp /tmp/mcp-ssh-script.XXXXXX'
    }
    const template = escapeShellArg(posix.join(directory, 'mcp-ssh-script.XXXXXX'))
    const path = escapeShellArg(directory)
    return (
        `directory=${path}; uid=$(id -u) || exit 1; check="$directory"; ` +
        'while :; do ' +
        '  if [ -z "$(find "$check" -prune -type d \\( -user "$uid" -o -user 0 \\) ' +
        '\\( -perm -1000 -o \\( ! -perm -0020 ! -perm -0002 \\) \\) -print)" ]; then ' +
        "    printf '%s\\n' 'Remote script temporary directory is missing or not trusted' >&2; exit 1; " +
        '  fi; [ "$check" = / ] && break; check=${check%/*}; check=${check:-/}; ' +
        `done; mktemp ${template}`
    )
}

const SCRIPT_TRACKING_HINT =
    '同步脚本的远端进程状态未知；要跟踪尚未启动的长任务，请用 ssh_operation_start 执行命令或调用已暂存的脚本'

async function handleExecScript(
    args: z.infer<typeof execScriptSchema>,
    extra?: RequestHandlerExtra<ServerRequest, ServerNotification>
) {
    let remotePath: string | undefined
    let remoteSftpPath: string | undefined
    const assertCurrentSession = fileOps.bindRemoteSession(args.alias)
    const cleanup = fileOps.bindRemoteFileCleanup(args.alias, () => remoteSftpPath!)
    let ownsRemotePath = false
    let executionStarted = false
    try {
        extra?.signal.throwIfAborted()
        if (sessionManager.getOpenSshConnection(args.alias)) {
            return formatError(
                new OpenSshError(
                    'The OpenSSH backend does not support temporary script uploads; use ssh_exec for inline commands',
                    {
                        code: 'unsupported_backend',
                        backend: 'openssh',
                        capability: 'script_upload',
                        retryable: false,
                    }
                )
            )
        }
        const windows = sessionManager.getRemotePlatform(args.alias) === 'windows'
        const tempDir = args.remoteTempDir
        if (
            tempDir !== undefined &&
            (!(windows ? /^[a-z]:[\\/]/i : /^\/(?!\/)/).test(tempDir) ||
                tempDir.split(windows ? /[\\/]/ : '/').some((part) => part === '.' || part === '..'))
        ) {
            return formatError(new Error('remoteTempDir must be an absolute remote directory without dot segments'))
        }
        const posixTempDir =
            !windows && tempDir !== undefined ? posix.normalize(tempDir).replace(/\/$/, '') || '/' : undefined
        const interpreter = args.interpreter ?? (windows ? sessionManager.getCommandShell(args.alias) : 'bash')
        const interpreterArgs = args.interpreterArgs ?? []
        const { effectiveUser, loginUser } = resolveScriptUsers(args)
        if (windows && (args.targetUser || args.runAs || effectiveUser)) {
            sessionManager.requirePosixPrivilege(args.alias)
        }
        validateScriptUser(effectiveUser)
        if (windows && !['powershell', 'powershell.exe', 'cmd', 'cmd.exe'].includes(interpreter.toLowerCase())) {
            return formatError(new Error('Windows script interpreter must be cmd or powershell'))
        }
        if (windows) {
            const suffix = interpreter.toLowerCase().startsWith('cmd') ? '.cmd' : '.ps1'
            const name = `mcp-ssh-script-${randomUUID()}${suffix}`
            const tempResult = await sessionManager.execWindowsControl(
                args.alias,
                windowsTemporaryPathScript(name, tempDir),
                {
                    timeout: args.timeout,
                    signal: extra?.signal,
                    maxOutputSize: 4096,
                }
            )
            if (!tempResult.success) {
                return formatError(
                    new Error(
                        tempResult.stderr.includes('privacy_not_enforced_on_windows')
                            ? 'privacy_not_enforced_on_windows: remote temporary directory ACL was not verified'
                            : 'Remote Windows temporary directory lookup failed: ' +
                                  (tempResult.stderr || tempResult.stdout)
                    )
                )
            }
            remotePath = tempResult.stdout.trim()
            if (
                !remotePath ||
                /[\r\n\0]/.test(remotePath) ||
                !(remotePath.endsWith(`\\${name}`) || remotePath.endsWith(`/${name}`))
            ) {
                return formatError(new Error('Remote Windows temporary directory lookup failed'))
            }
            assertCurrentSession()
            remoteSftpPath = sftpPath(remotePath, sessionManager.getRemotePathStyle(args.alias))
            await fileOps.prepareWindowsRemotePrivateFile(
                args.alias,
                remoteSftpPath,
                args.timeout ?? DEFAULT_EXEC_TIMEOUT_MS,
                remotePath,
                extra?.signal
            )
            ownsRemotePath = true
        } else {
            const tempResult = await sessionManager.exec(args.alias, posixScriptTempCommand(posixTempDir), {
                timeout: args.timeout,
                signal: extra?.signal,
                useLoginUser: true,
                maxOutputSize: 4096,
            })
            remotePath = tempResult.stdout.trim()
            if (!tempResult.success || !remotePath || /[\r\n\0]/.test(remotePath)) {
                return formatError(new Error(tempResult.stderr || 'Remote temporary script creation failed'), {
                    failureStage: 'remote_prepare',
                    ...(tempDir !== undefined ? { remoteTempDir: tempDir } : {}),
                    actionExecuted: false,
                })
            }
            if (
                posixTempDir !== undefined &&
                (posix.dirname(remotePath) !== posixTempDir ||
                    !/^mcp-ssh-script\.[a-z0-9]{6}$/i.test(posix.basename(remotePath)))
            ) {
                return formatError(new Error('Remote temporary script was not created in remoteTempDir'), {
                    failureStage: 'remote_prepare',
                    remoteTempDir: tempDir,
                    actionExecuted: false,
                })
            }
            ownsRemotePath = true
            remoteSftpPath = remotePath
        }

        if (!remoteSftpPath) {
            return formatError(new Error('Remote temporary script path was not created'))
        }
        assertCurrentSession()
        await fileOps.writeFile(
            args.alias,
            remoteSftpPath,
            windows ? windowsScriptContent(args.script, interpreter) : args.script,
            false,
            args.timeout,
            extra?.signal
        )
        extra?.signal.throwIfAborted()
        assertCurrentSession()
        if (!windows) {
            await prepareRemoteScript(args.alias, remotePath, effectiveUser, loginUser, args.timeout, extra?.signal)
        }

        let command: string
        if (windows) {
            const launch = [interpreter, ...interpreterArgs].map(quotePowershell).join(' ')
            // cmd /S would strip the quotes that protect spaces in the script path.
            const fileArgs = interpreter.toLowerCase().startsWith('cmd')
                ? `/D /V:OFF /C ${quotePowershell(`"${remotePath}"`)}`
                : `${interpreterArgs.length === 0 ? '-NoProfile -NonInteractive ' : ''}-File ${quotePowershell(remotePath)}`
            const runner = `& ${launch} ${fileArgs}; exit $LASTEXITCODE`
            command = sessionManager.getCommandShell(args.alias) === 'cmd' ? encodedPowershell(runner) : runner
        } else {
            command = [interpreter, ...interpreterArgs, remotePath].map(escapeShellArg).join(' ')
        }
        const execOptions = {
            stdin: args.stdin,
            timeout: args.timeout,
            signal: extra?.signal,
            cwd: args.cwd,
            env: args.env,
            maxOutputSize: args.maxOutputSize,
            runAs: args.targetUser ?? args.runAs,
        }
        extra?.signal.throwIfAborted()
        assertCurrentSession()
        // noinspection JSUnusedAssignment -- read by the failure cleanup path
        executionStarted = true
        const result = args.targetUser
            ? await sessionManager.execAsUser(args.alias, command, args.targetUser, execOptions)
            : await sessionManager.exec(args.alias, command, execOptions)
        const cleanupWarning =
            remoteSftpPath && ownsRemotePath && args.keepScript !== true
                ? await cleanupRemoteScript(cleanup, args.timeout)
                : undefined

        return formatResult({
            ...result,
            remotePath: args.keepScript ? remotePath : undefined,
            kept: args.keepScript === true,
            cleanupWarning,
            ...(result.operationStatus === 'unknown'
                ? { remoteProcessKnown: false, trackingHint: SCRIPT_TRACKING_HINT }
                : {}),
        })
    } catch (error) {
        const cleanupWarning =
            remoteSftpPath && ownsRemotePath && (args.keepScript !== true || !executionStarted)
                ? await cleanupRemoteScript(cleanup, args.timeout)
                : undefined
        const outcome = sftpOperationOutcome(error)
        const processUnknown =
            executionStarted && (outcome.operationStatus === 'unknown' || executionFailure(error).timedOut === true)
        return formatError(error, {
            ...outcome,
            ...(args.remoteTempDir !== undefined ? { remoteTempDir: args.remoteTempDir } : {}),
            ...(!executionStarted ? { actionExecuted: false } : {}),
            cleanupWarning,
            ...(processUnknown
                ? { operationStatus: 'unknown', remoteProcessKnown: false, trackingHint: SCRIPT_TRACKING_HINT }
                : {}),
        })
    }
}

// ========== Register ==========

export function registerExecTools(server: McpServer): void {
    server.registerTool(
        'ssh_exec',
        {
            description:
                '在远程服务器执行命令，返回 stdout、stderr、exitCode 和 duration\n' +
                '超时后原命令的远端状态未知；要跟踪尚未启动且无需 PTY 或 stdin 的长命令，请用 ssh_operation_start',
            inputSchema: execSchema,
        },
        (args, extra) => handleExec(args, extra)
    )

    server.registerTool(
        'ssh_exec_as_user',
        {
            description: `以其他用户身份执行命令（通过 su 切换）

适用场景: SSH 以管理员账号登录，但需要以应用用户执行命令

默认加载目标用户的 shell 配置以获取环境变量，如果 profile 加载耗时过长导致超时，设 loadProfile=false 跳过
支持 bash(.bashrc)、zsh(.zshrc) 及其他 shell(.profile)

示例: ssh_exec_as_user(alias="server", command="whoami", targetUser="appuser")`,
            inputSchema: execAsUserSchema,
        },
        (args, extra) => handleExecAsUser(args, extra)
    )

    server.registerTool(
        'ssh_exec_sudo',
        {
            description: '使用 sudo 执行命令。runAs、useLoginUser 与 loadProfile 的身份优先级与 ssh_exec 相同。',
            inputSchema: execSudoSchema,
        },
        (args, extra) => handleExecSudo(args, extra)
    )

    server.registerTool(
        'ssh_exec_batch',
        {
            description: `批量执行多条命令，每条命令在独立 SSH channel 中执行，环境变量不共享

如需命令间共享环境（如 export 变量），用分号拼接为单条命令通过 ssh_exec 执行`,
            inputSchema: execBatchSchema,
        },
        (args, extra) => handleExecBatch(args, extra)
    )

    server.registerTool(
        'ssh_quick_exec',
        {
            description:
                '一次性执行命令（自动连接、执行、断开）。readyTimeout 只限制建立 SSH 连接，timeout 只限制命令执行，适用于单次命令。',
            inputSchema: quickExecSchema,
        },
        (args, extra) => handleQuickExec(args, extra)
    )

    server.registerTool(
        'ssh_exec_parallel',
        {
            description: `在多个已连接的会话上并行执行同一命令

示例：
- ssh_exec_parallel(aliases=["server1", "server2"], command="uptime")

返回每个主机的执行结果`,
            inputSchema: execParallelSchema,
        },
        (args, extra) => handleExecParallel(args, extra)
    )

    server.registerTool(
        'ssh_exec_script',
        {
            description:
                '上传远端临时脚本并执行，默认执行后清理脚本；remoteTempDir 只设置暂存位置，cwd 只设置运行目录；' +
                'timeout 分别限制上传、准备和执行阶段，最大 3600000 ms；' +
                '清理独立计时，使用请求值与 30000 ms 中的较小值，省略时为 30000 ms；' +
                '上传失败时返回 SFTP failureStage、acknowledgedBytes 和可用的 sftpStatusCode；' +
                '宿主中止后远端进程停止状态未知，长任务用 ssh_operation_start/status/read/cancel',
            inputSchema: execScriptSchema,
        },
        (args, extra) => handleExecScript(args, extra)
    )
}
