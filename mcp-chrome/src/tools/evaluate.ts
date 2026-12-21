/**
 * evaluate 工具
 *
 * 在页面上下文执行 JavaScript
 */

import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { readFile } from 'fs/promises'
import { z } from 'zod'
import { DriverCapabilityError, type StaleContextRetryPolicy } from '../core/browser-driver.js'
import {
    BrowserError,
    CDPError,
    formatErrorResponse,
    formatResponse,
    getErrorPageContext,
    getErrorSource,
    getUnifiedSession,
    isNativeExecutionResultUnknown,
    resolveScopedInputPath,
    resolveScopedOutputPath,
    StructuredToolError,
    TMP_PATH_PREFIX,
    writePrivateFile,
} from '../core/index.js'
import { DEFAULT_TIMEOUT, EvaluateResultTooLargeError, NonSerializableEvaluateResultError } from '../core/types.js'
import type { InputMode } from '../core/unified-session.js'
import { ChallengeDeniedError, challengeResultFields, ChallengeTimeoutError, resolveChallenge } from './challenge.js'
import { appendDiagnostics, finishDiagnostics, startDiagnostics } from './diagnostics.js'
import { withPageContext } from './page-context.js'
import { type PostConditionResult, postConditionSchema, waitForPostCondition } from './post-condition.js'
import {
    frameZodSchema,
    pageConditionSchema,
    pageTargetIdSchema,
    resolvePageTargetId,
    scopedPathDescription,
} from './schema.js'

/**
 * evaluate 参数 schema
 */
const evaluateSchema = z.object({
    ...pageConditionSchema,
    script: z.string().optional().describe('JavaScript 代码（与 scriptFile 二选一）'),
    scriptFile: z
        .string()
        .optional()
        .describe(`从文件读取 JavaScript 代码（与 script 二选一）；${scopedPathDescription}`),
    args: z
        .array(z.unknown())
        .optional()
        .describe(
            '函数参数，传入时 script 必须是函数表达式，如 "(x, y) => x + y"；args=[] 调用零参函数。' +
                '省略 args 时直接执行脚本，函数表达式只返回函数值，不自动调用'
        ),
    output: z
        .string()
        .optional()
        .describe(
            `输出文件路径（可选）；${scopedPathDescription}，以响应返回的路径为准；字符串原样保存，其他类型写 JSON；` +
                '绝对路径仅限服务进程的工作目录或本次 Server 会话的受控临时目录，允许根目录见 error.context.allowedRoots；' +
                'Extension precise 主 frame 的对象结果字符预算为 16 Mi，深度 64、节点 100000；内联仍为深度 8、节点 2000，临时输出仍受配额约束'
        ),
    timeout: z
        .number()
        .optional()
        .describe(
            '超时（毫秒），含 Cloudflare Challenge 等待。Extension 模式作为端到端预算（含传输），CDP 模式作为脚本执行超时'
        ),
    mode: z
        .enum(['stealth', 'precise'])
        .optional()
        .describe(
            '执行模式，precise（默认）使用 debugger API，可绕过 CSP；stealth 使用 JS 注入，不触发调试提示但受 CSP 限制'
        ),
    staleContextRetry: z
        .enum(['never', 'readOnly'])
        .optional()
        .describe(
            'iframe precise 的 context 重试策略；默认 never ' +
                '不重放，readOnly 仅适用于 Extension，表示脚本无副作用并允许重新解析后重放一次；C' +
                'DP iframe 请求 readOnly 时在派发前返回能力错误'
        ),
    diagnostics: z
        .boolean()
        .optional()
        .describe(
            '执行后返回新增 console error/warning 和失败网络请求摘要。访问 Cloudflare 页面时默认不传；开启后会启用 debugger 日志采集'
        ),
    postCondition: postConditionSchema
        .optional()
        .describe('脚本执行后要验证的页面状态；不传时 success 只表示脚本已执行并返回，不表示业务结果已达成'),
    targetId: pageTargetIdSchema.describe('目标页面 ID（Extension 或 CDP），优先于默认操作目标'),
    tabId: pageTargetIdSchema.describe('旧版目标 Tab ID，与 targetId 相同语义，保留兼容'),
    frame: frameZodSchema.describe('iframe selector／索引或逐层路径（如 ["iframe#outer", 0]），省略时使用主文档'),
})

/**
 * evaluate 工具处理器
 */
type ToolResponse = {
    content: Array<{ type: 'text'; text: string }>
    isError?: boolean
}

function invalidEvaluateInputResponse(message: string): ToolResponse {
    return {
        content: [
            {
                type: 'text',
                text: JSON.stringify({
                    error: {
                        code: 'INVALID_ARGUMENT',
                        message,
                    },
                    actionExecuted: false,
                    actionStatus: 'not_started',
                }),
            },
        ],
        isError: true,
    }
}

export function resolveEvaluateMode(mode: InputMode | undefined): InputMode {
    return mode ?? 'precise'
}

export function resolveStaleContextRetryPolicy(policy: StaleContextRetryPolicy | undefined): StaleContextRetryPolicy {
    return policy ?? 'never'
}

export function classifyEvaluateActionError(error: unknown): {
    actionExecuted: boolean | 'unknown'
    actionStatus: 'completed' | 'not_started' | 'failed' | 'unknown'
    failureStage?: string
    retryable: boolean
} {
    const contextPhase = getErrorPageContext(error)?.contextPhase
    if (contextPhase === 'before' || contextPhase === 'precondition' || contextPhase === 'preparation') {
        return {
            actionExecuted: false,
            actionStatus: 'not_started',
            failureStage: contextPhase === 'precondition' ? 'precondition' : 'context',
            retryable: false,
        }
    }
    const source = getErrorSource(error)
    if (source === 'page') {
        return { actionExecuted: true, actionStatus: 'failed', retryable: false }
    }
    if (error instanceof CDPError && error.context.nativeSource === 'chrome.debugger') {
        if (error.context.phase === 'command' && error.context.reason === 'result_not_serializable') {
            return { actionExecuted: true, actionStatus: 'unknown', retryable: false }
        }
        if (
            source === 'context' &&
            error.context.actionStatus !== 'completed' &&
            isNativeExecutionResultUnknown(error)
        ) {
            return { actionExecuted: 'unknown', actionStatus: 'unknown', retryable: false }
        }
    }
    const context = error instanceof StructuredToolError || error instanceof BrowserError ? error.context : undefined
    if (
        context &&
        (context.actionExecuted === false || context.actionExecuted === true || context.actionExecuted === 'unknown')
    ) {
        return {
            actionExecuted: context.actionExecuted,
            actionStatus:
                context.actionStatus === 'completed' ||
                context.actionStatus === 'not_started' ||
                context.actionStatus === 'failed' ||
                context.actionStatus === 'unknown'
                    ? context.actionStatus
                    : context.actionExecuted === 'unknown'
                      ? 'unknown'
                      : 'failed',
            ...(typeof context.failureStage === 'string' ? { failureStage: context.failureStage } : {}),
            retryable: context.retryable === true,
        }
    }
    const message = error instanceof Error ? error.message : String(error)
    const preActionTimeout = /(?:timeout|timed out) before/i.test(message)
    const timedOut = !preActionTimeout && /Request timeout|timed out|timeout|超时/i.test(message)
    const pageEvaluationStarted =
        /Evaluation failed|exception|ReferenceError|TypeError|SyntaxError|RangeError|URIError|(?:^|\n)Error:/i.test(
            message
        )
    const executionStatusUnknown =
        isNativeExecutionResultUnknown(error) ||
        timedOut ||
        /FRAME_STALE_CONTEXT|FRAME_EVALUATION_FAILED|Execution context became stale/i.test(message)
    const explicitExecution = (error as { context?: { actionExecuted?: unknown } } | null)?.context?.actionExecuted
    return {
        actionExecuted: explicitExecution === 'unknown' ? 'unknown' : executionStatusUnknown || pageEvaluationStarted,
        actionStatus: executionStatusUnknown ? 'unknown' : 'failed',
        retryable:
            !executionStatusUnknown &&
            !pageEvaluationStarted &&
            /timeout|timed out|超时|disconnect|未连接|context|debugger|attach/i.test(message),
    }
}

export function classifyEvaluateFailure(error: unknown): {
    actionExecuted: boolean | 'unknown'
    actionStatus: 'completed' | 'not_started' | 'failed' | 'unknown'
    failureStage: string
    retryable: boolean
} {
    const context = getErrorPageContext(error)
    const contextPhase = context?.contextPhase
    if (
        contextPhase !== 'before' &&
        contextPhase !== 'precondition' &&
        contextPhase !== 'preparation' &&
        (context?.failureStage === 'output' ||
            error instanceof NonSerializableEvaluateResultError ||
            error instanceof EvaluateResultTooLargeError)
    ) {
        return {
            actionExecuted: true,
            actionStatus: 'completed',
            failureStage: 'output',
            retryable: false,
        }
    }
    return {
        failureStage: 'action',
        ...classifyEvaluateActionError(error),
    }
}

function appendEvaluateFailureMetadata(
    response: ToolResponse,
    error: unknown,
    verificationRequested: boolean,
    overrides: Record<string, unknown> = {}
): Record<string, unknown> | undefined {
    const text = response.content[0]?.text
    if (!text) {
        return undefined
    }
    try {
        const payload = JSON.parse(text) as Record<string, unknown>
        const unavailableCondition =
            (error instanceof StructuredToolError || error instanceof DriverCapabilityError) &&
            error.code === 'DRIVER_CAPABILITY_ERROR' &&
            error.context?.actionExecuted === false &&
            error.context.actionStatus === 'not_started' &&
            error.context.failureStage === 'precondition'
        const conditionReadFailed = getErrorPageContext(error)?.contextPhase === 'precondition'
        const preconditionFailed =
            conditionReadFailed ||
            unavailableCondition ||
            (error !== null &&
                typeof error === 'object' &&
                'code' in error &&
                error.code === 'ACTION_PRECONDITION_FAILED')
        const failure = preconditionFailed
            ? {
                  actionExecuted: false,
                  actionStatus: 'not_started',
                  failureStage: conditionReadFailed || unavailableCondition ? 'precondition' : 'action',
                  retryable: false,
                  verificationStatus: 'unavailable',
              }
            : error instanceof ChallengeTimeoutError || error instanceof ChallengeDeniedError
              ? {
                    actionExecuted: error.actionStatus === 'completed',
                    actionStatus: error.actionStatus,
                    failureStage: 'action',
                    retryable: error instanceof ChallengeTimeoutError,
                    verificationStatus: error instanceof ChallengeDeniedError ? 'blocked' : 'failed',
                }
              : {
                    ...classifyEvaluateFailure(error),
                    verificationStatus: 'unavailable',
                }
        Object.assign(payload, failure, {
            verificationRequested,
            ...overrides,
        })
        const frameError = payload.error as { code?: string; context?: Record<string, unknown> } | undefined
        if (
            payload.actionExecuted === true &&
            payload.actionStatus === 'unknown' &&
            frameError?.context?.actionExecuted === 'unknown' &&
            frameError.context.nativeSource === 'chrome.debugger' &&
            frameError.context.reason === 'result_not_serializable'
        ) {
            frameError.context.actionExecuted = true
        }
        if (/^FRAME_(?:STALE_CONTEXT|EVALUATION_FAILED|EVALUATION_TIMEOUT)$/.test(frameError?.code ?? '')) {
            if (typeof frameError?.context?.retryAttempted === 'boolean') {
                payload.retryAttempted = frameError.context.retryAttempted
            }
            if (typeof frameError?.context?.retryReason === 'string') {
                payload.retryReason = frameError.context.retryReason
            }
        }
        return payload
    } catch {
        return undefined
    }
}

async function handleEvaluate(
    args: z.infer<typeof evaluateSchema>,
    signal?: AbortSignal
): Promise<{
    content: Array<{ type: 'text'; text: string }>
    isError?: boolean
}> {
    // 输入校验：在 try 外提前返回，避免 throw-catch-in-place
    const hasScript = args.script !== undefined && args.script.trim().length > 0
    const hasScriptFile = args.scriptFile !== undefined && args.scriptFile.trim().length > 0
    if (hasScript === hasScriptFile) {
        return invalidEvaluateInputResponse('script 与 scriptFile 必须且只能提供一个')
    }
    const deadline = Date.now() + (args.timeout ?? DEFAULT_TIMEOUT)
    let script = args.script
    let outputPath: string | undefined
    if (args.scriptFile) {
        try {
            const resolvedScriptFile = await resolveScopedInputPath(args.scriptFile, 'mcp-chrome')
            script = await readFile(resolvedScriptFile.absolutePath, 'utf-8')
        } catch (error) {
            return formatErrorResponse(error)
        }
    }
    if (args.output) {
        try {
            outputPath = (await resolveScopedOutputPath(args.output, 'mcp-chrome')).absolutePath
        } catch (error) {
            return formatErrorResponse(error)
        }
    }
    if (!script) {
        return invalidEvaluateInputResponse('script 或 scriptFile 必须提供其一')
    }

    let challengeFields: Record<string, unknown> = {}
    let evaluationAttempted = false
    let evaluationCompleted = false
    let postCondition: PostConditionResult | undefined
    let failureStage = 'action'
    try {
        const unifiedSession = getUnifiedSession()

        return await withPageContext(
            unifiedSession,
            resolvePageTargetId(args),
            async () => {
                return unifiedSession.withPageCondition(args, () =>
                    unifiedSession.withFrame(args.frame, async () => {
                        const startedAt = Date.now()
                        if (args.expectedUrl === undefined && args.expectedRevision === undefined) {
                            challengeFields = challengeResultFields(
                                await resolveChallenge(unifiedSession, 'evaluate', 'not_started', args.timeout)
                            )
                        }
                        const remainingTimeout =
                            args.timeout === undefined
                                ? undefined
                                : Math.max(0, args.timeout - (Date.now() - startedAt))
                        const diagnostics = await startDiagnostics(unifiedSession, args.diagnostics)
                        const evaluationMode = resolveEvaluateMode(args.mode)
                        const staleContextRetry = resolveStaleContextRetryPolicy(args.staleContextRetry)
                        let result: unknown
                        let evaluationMetadata: ReturnType<typeof unifiedSession.consumeLastEvaluationMetadata>
                        signal?.throwIfAborted()
                        try {
                            evaluationAttempted = true
                            result = await unifiedSession.evaluate(
                                script,
                                evaluationMode,
                                remainingTimeout,
                                args.args as unknown[],
                                {
                                    staleContextRetry,
                                    fileOutput: outputPath !== undefined,
                                    userAction: 'evaluate',
                                }
                            )
                            evaluationMetadata = unifiedSession.consumeLastEvaluationMetadata()
                        } catch (error) {
                            unifiedSession.annotateUserActionError(error)
                            evaluationMetadata = unifiedSession.consumeLastEvaluationMetadata()
                            const outputStage =
                                getErrorPageContext(error)?.failureStage === 'output' &&
                                classifyEvaluateFailure(error).actionStatus === 'completed'
                                    ? 'output'
                                    : undefined
                            const response = formatErrorResponse(error, outputStage)
                            const payload = appendEvaluateFailureMetadata(
                                response,
                                error,
                                Boolean(args.postCondition),
                                {
                                    ...challengeFields,
                                    staleContextRetry,
                                    ...(evaluationMetadata ?? {}),
                                }
                            )
                            if (payload) {
                                appendDiagnostics(payload, await finishDiagnostics(unifiedSession, diagnostics))
                                response.content[0].text = JSON.stringify(payload, null, 2)
                            }
                            return response
                        }

                        evaluationCompleted = true
                        failureStage = 'challenge_inspection'
                        if (Date.now() < deadline) {
                            Object.assign(
                                challengeFields,
                                challengeResultFields(
                                    await resolveChallenge(
                                        unifiedSession,
                                        'evaluate',
                                        'completed',
                                        deadline - Date.now()
                                    )
                                )
                            )
                        } else {
                            Object.assign(challengeFields, {
                                challengeVerificationStatus: 'unavailable',
                                challengeVerificationError: '脚本已确认返回，剩余 timeout 已用尽',
                            })
                        }
                        const normalizedResult = result === undefined ? null : result
                        if (args.postCondition) {
                            failureStage = 'verification'
                            postCondition = await waitForPostCondition(
                                unifiedSession,
                                args.postCondition,
                                'evaluate',
                                evaluationMode,
                                deadline,
                                signal
                            )
                        }
                        failureStage = 'output'
                        const payload: Record<string, unknown> = {
                            ...challengeFields,
                            success: postCondition ? postCondition.verificationStatus === 'matched' : true,
                            mode: unifiedSession.getMode(),
                            actionExecuted: true,
                            actionStatus: 'completed',
                            verificationRequested: Boolean(postCondition),
                            verificationStatus: postCondition?.verificationStatus ?? 'unavailable',
                            failureStage:
                                postCondition && postCondition.verificationStatus !== 'matched'
                                    ? 'verification'
                                    : undefined,
                            retryable: false,
                            ...(args.frame !== undefined ? { staleContextRetry } : {}),
                            ...evaluationMetadata,
                            ...(args.args === undefined && evaluationMetadata?.resultType === 'function'
                                ? { warning: '脚本返回了函数值；传入 args 调用函数表达式，零参时使用 args=[]' }
                                : {}),
                            ...(postCondition ? { postCondition } : {}),
                        }

                        try {
                            if (outputPath) {
                                const content =
                                    typeof result === 'string'
                                        ? result
                                        : `${JSON.stringify(normalizedResult, null, 2)}\n`
                                await writePrivateFile(outputPath, content, 'utf-8', () =>
                                    unifiedSession.assertRequestActive()
                                )
                                payload.output = outputPath
                            } else {
                                const serialized = JSON.stringify(normalizedResult, null, 2)
                                if (serialized.length > 100_000) {
                                    const suffix = typeof result === 'string' ? 'txt' : 'json'
                                    const autoSavedPath = (
                                        await resolveScopedOutputPath(
                                            `${TMP_PATH_PREFIX}evaluate/auto-${Date.now()}.${suffix}`,
                                            'mcp-chrome'
                                        )
                                    ).absolutePath
                                    const fileContent = typeof result === 'string' ? result : `${serialized}\n`
                                    await writePrivateFile(autoSavedPath, fileContent, 'utf-8', () =>
                                        unifiedSession.assertRequestActive()
                                    )
                                    Object.assign(payload, {
                                        autoSaved: true,
                                        path: autoSavedPath,
                                        size: fileContent.length,
                                        hint: '结果过大已自动保存到受控临时目录，请使用 Read 工具读取',
                                    })
                                } else {
                                    payload.result = normalizedResult
                                }
                            }
                        } catch (error) {
                            const response = formatErrorResponse(error, 'output')
                            const failurePayload = appendEvaluateFailureMetadata(
                                response,
                                error,
                                Boolean(postCondition),
                                {
                                    ...challengeFields,
                                    actionExecuted: true,
                                    actionStatus: 'completed',
                                    verificationStatus: postCondition?.verificationStatus ?? 'unavailable',
                                    failureStage: 'output',
                                    retryable: false,
                                    ...(postCondition ? { postCondition } : {}),
                                }
                            )
                            if (failurePayload) {
                                appendDiagnostics(failurePayload, await finishDiagnostics(unifiedSession, diagnostics))
                                response.content[0].text = JSON.stringify(failurePayload, null, 2)
                            }
                            return response
                        }
                        failureStage = 'diagnostics'
                        appendDiagnostics(payload, await finishDiagnostics(unifiedSession, diagnostics))
                        failureStage = 'context'
                        return formatResponse(payload)
                    })
                )
            },
            deadline,
            signal,
            'evaluate'
        ) // withTabId
    } catch (error) {
        const response = formatErrorResponse(error, evaluationCompleted ? failureStage : undefined)
        const payload = appendEvaluateFailureMetadata(response, error, Boolean(args.postCondition), {
            ...challengeFields,
            ...(!evaluationAttempted && signal?.aborted
                ? { actionExecuted: false, actionStatus: 'not_started', retryable: false }
                : {}),
            ...(evaluationCompleted
                ? {
                      actionExecuted: true,
                      actionStatus: 'completed',
                      ...(postCondition ? { verificationStatus: postCondition.verificationStatus, postCondition } : {}),
                      failureStage,
                      retryable: false,
                  }
                : {}),
        })
        if (payload) {
            payload.diagnosticsStatus = args.diagnostics ? 'unavailable' : 'disabled'
            if (args.diagnostics) {
                payload.diagnosticsError = evaluationCompleted
                    ? 'evaluate 执行后未能取得 diagnostics'
                    : 'evaluate 开始前未能完成 diagnostics'
            }
            response.content[0].text = JSON.stringify(payload, null, 2)
        }
        return response
    }
}

/**
 * 注册 evaluate 工具
 */
export function registerEvaluateTool(server: McpServer): void {
    server.registerTool(
        'evaluate',
        {
            description: [
                '在页面上下文执行 JavaScript。默认优先使用已连接的 Chrome Extension；',
                '只有 Extension 不可用或 browse(action="connect", port=…) 已显式选择 CDP 时才使用 CDP。',
                '访问 Cloudflare 时默认不传 diagnostics，Extension 先被动等待真实 tab 标题恢复，',
                '持续存在可点击 Turnstile 时才点击。同页测试按钮走页面点击；',
                'Extension inspect 走 isolated world，不先挂 debugger。',
                'Cloudflare iframe 或宿主页验证按钮只在已聚焦窗口的活动受控 tab 上用系统鼠标，',
                'Linux 用窗口原点加边距，沿路径移动、悬停后再按下抬起，混合窗口不会调用 focusWindow。',
                '交互式验证码和 Access denied 无法自动完成',
            ].join(''),
            inputSchema: evaluateSchema,
        },
        (args, extra) => handleEvaluate(args, extra?.signal)
    )
}
