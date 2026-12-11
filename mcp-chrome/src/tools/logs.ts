/**
 * logs 工具
 *
 * 浏览器日志：
 * - console: 控制台日志
 * - network: 网络请求日志
 */

import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { stat } from 'fs/promises'
import { z } from 'zod'
import { CDPError, StructuredToolError } from '../core/errors.js'
import {
    DEFAULT_TIMEOUT,
    formatErrorResponse,
    formatResponse,
    getSession,
    getUnifiedSession,
    resolveScopedOutputPath,
    writePrivateFile,
} from '../core/index.js'
import { browserEventResponse } from './browser-event-output.js'
import { sanitizeUrlRecord, sanitizeUrlRecords, sanitizeUrlsInText } from './network-sanitizer.js'
import { withPageContext } from './page-context.js'
import { pageTargetIdSchema, resolvePageTargetId, scopedPathDescription } from './schema.js'

/**
 * logs 参数 schema
 */
const logsSchema = z.object({
    type: z.enum(['console', 'network', 'dialog', 'download']).describe('日志类型'),
    view: z
        .enum(['summary', 'details', 'requestBody', 'responseBody', 'stream', 'paused', 'auth'])
        .optional()
        .describe('requestBody 读取发出的正文，responseBody 读取收到的正文；两项由 Chrome 分别提供'),
    ref: z.string().min(1).optional(),
    level: z.enum(['all', 'error', 'warning', 'info', 'debug']).optional().describe('日志级别过滤（console）'),
    urlPattern: z.string().optional().describe('URL 模式过滤（network），支持通配符'),
    limit: z.number().int().positive().max(1000).optional().describe('最大返回条数，1 至 1000'),
    clear: z.boolean().optional().describe('获取后清除日志'),
    output: z.string().optional().describe(`输出文件路径；${scopedPathDescription}，以响应返回的路径为准`),
    targetId: pageTargetIdSchema.describe('目标页面 ID（Extension 或 CDP），优先于默认操作目标'),
    tabId: pageTargetIdSchema.describe('旧版目标 Tab ID，与 targetId 相同语义，保留兼容'),
})

const DEFAULT_LOG_LIMIT = 100
const INLINE_NETWORK_URL_MAX_LENGTH = 2048

type PublicConsoleLevel = 'error' | 'warning' | 'info' | 'debug'

export function normalizeConsoleLogLevel(level: string): PublicConsoleLevel {
    switch (level.toLowerCase()) {
        case 'error':
        case 'assert':
            return 'error'
        case 'warning':
        case 'warn':
            return 'warning'
        case 'debug':
        case 'trace':
            return 'debug'
        default:
            return 'info'
    }
}

export function normalizeConsoleLog<T extends { level: string }>(
    log: T
): Omit<T, 'level'> & { level: PublicConsoleLevel } {
    return { ...log, level: normalizeConsoleLogLevel(log.level) }
}

export function boundInlineNetworkRequest<T extends { url: string }>(
    request: T
): T & {
    urlRedacted?: true
    urlOriginalLength?: number
    redactedQueryParameters?: string[]
    urlLength?: number
    urlTruncated?: true
} {
    const sanitized = sanitizeUrlRecord(request)
    if (sanitized.url.length <= INLINE_NETWORK_URL_MAX_LENGTH) {
        return sanitized
    }
    return {
        ...sanitized,
        url: sanitized.url.slice(0, INLINE_NETWORK_URL_MAX_LENGTH),
        urlLength: sanitized.urlOriginalLength ?? request.url.length,
        urlTruncated: true,
    }
}

function boundInlineNetworkSummary(logs: unknown): unknown {
    return Array.isArray(logs)
        ? logs.map((entry) => (typeof entry?.url === 'string' ? boundInlineNetworkRequest(entry) : entry))
        : logs
}

function networkBodyReadError(error: unknown, view: 'requestBody' | 'responseBody', ref?: string): unknown {
    const requestBody = view === 'requestBody'
    const method = requestBody ? 'Network.getRequestPostData' : 'Network.getResponseBody'
    let nativeMessage: unknown
    if (error instanceof CDPError) {
        if (error.context.method === method && error.context.nativeCode === -32000) {
            nativeMessage = error.message.slice(method.length + 2)
        }
    } else if (error instanceof Error) {
        try {
            const native = JSON.parse(error.message) as { code?: unknown; message?: unknown } | null
            if (native?.code === -32000) {
                nativeMessage = native.message
            }
        } catch {
            return error
        }
    }
    if (
        nativeMessage !== 'No resource with given id was found' &&
        nativeMessage !== (requestBody ? 'No post data available' : 'No data found for resource with given identifier')
    ) {
        return error
    }
    return new StructuredToolError(
        'NETWORK_BODY_UNAVAILABLE',
        requestBody ? 'Chrome 未提供该请求的请求正文' : 'Chrome 未提供该请求的响应正文',
        requestBody
            ? '请在 details 查询请求方法及 hasPostData；responseBody 可独立读取'
            : '请在 details 查询请求状态；requestBody 可独立读取',
        { ref, view, method, nativeMessage }
    )
}

function latestItems<T>(items: T[], limit: number): T[] {
    return items.slice(-limit)
}

function sampleKind(hasOutput: boolean, hasExplicitLimit: boolean): 'all' | 'latest' {
    if (!hasOutput) {
        return 'latest'
    }
    return hasExplicitLimit ? 'latest' : 'all'
}

async function writeLogsOutput(
    output: string,
    type: 'console' | 'network',
    logs: unknown[],
    metadata: Record<string, unknown>,
    assertActive: () => void
): Promise<{ output: string; manifest: string; bytes: number }> {
    assertActive()
    const outputPath = (await resolveScopedOutputPath(output, 'mcp-chrome')).absolutePath
    await writePrivateFile(outputPath, JSON.stringify(logs, null, 2), 'utf-8', assertActive)
    const manifestPath = outputPath.replace(/\.[^/\\.]+$/, '') + '_manifest.json'
    const bytes = (await stat(outputPath)).size
    await writePrivateFile(
        manifestPath,
        JSON.stringify(
            {
                schema: 'mcp-chrome.logs.v1',
                type,
                outputPath,
                bytes,
                lines: logs.length,
                complete: metadata.sample_kind === 'all',
                ...metadata,
            },
            null,
            2
        ),
        'utf-8',
        assertActive
    )
    return { output: outputPath, manifest: manifestPath, bytes }
}

/**
 * logs 工具处理器
 */
async function handleLogs(
    args: z.infer<typeof logsSchema>,
    signal?: AbortSignal
): Promise<{
    content: Array<{ type: 'text'; text: string }>
    isError?: boolean
}> {
    try {
        signal?.throwIfAborted()
        const unifiedSession = getUnifiedSession()
        const deadline = Date.now() + DEFAULT_TIMEOUT
        const assertActive = () => unifiedSession.assertRequestActive({ signal, deadline })
        const responseLimit = args.limit ?? DEFAULT_LOG_LIMIT
        if (args.type === 'dialog' || args.type === 'download' || args.view !== undefined || args.ref !== undefined) {
            if (args.type === 'console') {
                return formatErrorResponse(new Error('Console logs do not accept event view/ref'))
            }
            if (args.type !== 'network' && args.view !== undefined) {
                return formatErrorResponse(new Error('Network view is only valid for network logs'))
            }
            if (args.level !== undefined) {
                return formatErrorResponse(new Error('Event logs do not accept console level'))
            }
            const result = await unifiedSession.browserEvents(
                'read',
                {
                    type: args.type,
                    view: args.view,
                    ref: args.ref,
                    limit: args.limit,
                    clear: args.clear,
                    urlPattern: args.urlPattern,
                },
                resolvePageTargetId(args),
                DEFAULT_TIMEOUT,
                signal,
                deadline
            )
            const networkSummary = args.type === 'network' && (args.view ?? 'summary') === 'summary'
            if (networkSummary && !args.output) {
                result.logs = boundInlineNetworkSummary(result.logs)
            }
            if (args.view === 'requestBody' || args.view === 'responseBody') {
                result.view = args.view
            }
            return await browserEventResponse(result, args.output, assertActive, networkSummary)
        }

        return await withPageContext(
            unifiedSession,
            resolvePageTargetId(args),
            async () => {
                const mode = unifiedSession.getMode()
                switch (args.type) {
                    case 'console': {
                        let logs: Array<{
                            source?: string
                            level: string
                            text: string
                            timestamp?: number
                            url?: string
                            lineNumber?: number
                        }>

                        await unifiedSession.enableConsole()
                        if (mode === 'extension') {
                            // Extension 模式：使用 debugger API 获取控制台日志
                            logs = await unifiedSession.getConsoleLogs({ clear: args.clear })
                        } else {
                            // CDP 模式
                            const session = getSession()
                            logs = await session.getConsoleLogs({ clear: args.clear })
                        }

                        logs = sanitizeUrlRecords(logs.map(normalizeConsoleLog))
                        if (args.level && args.level !== 'all') {
                            logs = logs.filter((log) => log.level === args.level)
                        }

                        const hasExplicitLimit = args.limit !== undefined
                        const selectedLogs = args.output && !hasExplicitLimit ? logs : latestItems(logs, responseLimit)
                        const kind = sampleKind(Boolean(args.output), hasExplicitLimit)
                        if (args.output) {
                            const written = await writeLogsOutput(
                                args.output,
                                'console',
                                selectedLogs,
                                {
                                    sample_kind: kind,
                                    limit_applied: hasExplicitLimit ? responseLimit : null,
                                    total_buffered: logs.length,
                                    level: args.level ?? 'all',
                                    mode,
                                },
                                assertActive
                            )
                            return formatResponse({
                                success: true,
                                type: 'console',
                                output: written.output,
                                manifest: written.manifest,
                                count: selectedLogs.length,
                                totalBuffered: logs.length,
                                sample_kind: kind,
                                bytes: written.bytes,
                                mode,
                            })
                        }

                        return formatResponse({
                            success: true,
                            type: 'console',
                            logs: selectedLogs,
                            count: selectedLogs.length,
                            totalBuffered: logs.length,
                            sample_kind: kind,
                            limit: responseLimit,
                            mode,
                        })
                    }

                    case 'network': {
                        let requests: Array<{
                            url: string
                            method: string
                            status?: number
                            type: string
                            timestamp: number
                            duration?: number
                        }>

                        if (mode === 'extension') {
                            // Extension 模式：使用 debugger API 获取网络日志
                            await unifiedSession.enableNetwork()
                            requests = await unifiedSession.getNetworkRequests({
                                urlPattern: args.urlPattern,
                                clear: args.clear,
                            })
                        } else {
                            // CDP 模式
                            const session = getSession()
                            requests = await session.getNetworkRequests({
                                urlPattern: args.urlPattern,
                                clear: args.clear,
                            })
                        }

                        const events = unifiedSession.hasBrowserEventObservation()
                            ? await unifiedSession.browserEvents('read', {
                                  type: 'network',
                                  view: 'summary',
                                  limit: args.limit,
                                  urlPattern: args.urlPattern,
                                  clear: args.clear,
                              })
                            : { logs: [], dropped: 0, evicted: 0 }
                        const hasExplicitLimit = args.limit !== undefined
                        const selectedRequests =
                            args.output && !hasExplicitLimit ? requests : latestItems(requests, responseLimit)
                        const kind = sampleKind(Boolean(args.output), hasExplicitLimit)
                        if (args.output) {
                            const written = await writeLogsOutput(
                                args.output,
                                'network',
                                sanitizeUrlRecords(selectedRequests),
                                {
                                    sample_kind: kind,
                                    limit_applied: hasExplicitLimit ? responseLimit : null,
                                    total_buffered: requests.length,
                                    urlPattern:
                                        args.urlPattern === undefined ? undefined : sanitizeUrlsInText(args.urlPattern),
                                    mode,
                                },
                                assertActive
                            )
                            return formatResponse({
                                success: true,
                                type: 'network',
                                output: written.output,
                                manifest: written.manifest,
                                count: selectedRequests.length,
                                totalBuffered: requests.length,
                                sample_kind: kind,
                                bytes: written.bytes,
                                mode,
                            })
                        }

                        return formatResponse({
                            success: true,
                            type: 'network',
                            requests: selectedRequests.map(boundInlineNetworkRequest),
                            eventReferences: boundInlineNetworkSummary(events.logs),
                            dropped: events.dropped,
                            evicted: events.evicted,
                            count: selectedRequests.length,
                            totalBuffered: requests.length,
                            sample_kind: kind,
                            limit: responseLimit,
                            mode,
                        })
                    }

                    default:
                        return {
                            content: [
                                {
                                    type: 'text',
                                    text: JSON.stringify({
                                        error: {
                                            code: 'INVALID_ARGUMENT',
                                            message: `未知日志类型: ${args.type}`,
                                        },
                                    }),
                                },
                            ],
                            isError: true,
                        }
                }
            },
            deadline,
            signal
        ) // withTabId
    } catch (error) {
        const view = args.view
        return formatErrorResponse(
            view === 'requestBody' || view === 'responseBody' ? networkBodyReadError(error, view, args.ref) : error
        )
    }
}

/**
 * 注册 logs 工具
 */
export function registerLogsTool(server: McpServer): void {
    server.registerTool(
        'logs',
        {
            description:
                '读取控制台、网络、对话框和下载状态；network view 可按 ref 读取原请求详情、正文、WebSocket/SSE 消息、暂停请求或认证状态；正文 output 保存原始字节',
            inputSchema: logsSchema,
        },
        (args, extra) => handleLogs(args, extra?.signal)
    )
}
