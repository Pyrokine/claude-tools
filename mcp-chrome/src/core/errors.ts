/**
 * mcp-chrome 错误类型定义
 *
 * 设计原则：
 * - 每个错误都有明确的 code（便于程序处理）
 * - 每个错误都有 suggestion（便于用户理解如何修复）
 * - 每个错误都有 context（便于调试）
 * - 参考《代码整洁之道》§7.4：给出异常发生的环境说明
 */

import { sanitizePageUrls, sanitizeUrl, sanitizeUrlsInText } from '../tools/network-sanitizer.js'
import { pageConditionFailureMessage, type PageConditionField } from './browser-driver.js'
import type { Target } from './types.js'

/**
 * 错误上下文
 */
export interface ErrorContext {
    [key: string]: unknown
}

const errorPageContexts = new WeakMap<object, ErrorContext>()

export type ErrorSource = 'page' | 'transport' | 'protocol' | 'context' | 'budget' | 'cancelled'
const errorSources = new WeakMap<object, ErrorSource>()

export function setErrorSource<T extends Error>(error: T, source: ErrorSource): T {
    errorSources.set(error, source)
    return error
}

export function getErrorSource(error: unknown): ErrorSource | undefined {
    return error !== null && typeof error === 'object' ? errorSources.get(error) : undefined
}

export function isNativeExecutionResultUnknown(error: unknown): boolean {
    const message = error instanceof Error ? error.message : String(error)
    if (
        ((error instanceof StructuredToolError || error instanceof CDPError) &&
            error.context.actionStatus === 'unknown') ||
        message === 'Execution was terminated' ||
        (error instanceof CDPError &&
            getErrorSource(error) === 'context' &&
            /^Runtime\.(?:evaluate|callFunctionOn|runScript)$/.test(String(error.context.method))) ||
        (error instanceof CDPError &&
            new RegExp(
                String.raw`^Runtime\.(?:evaluate|callFunctionOn|runScript): ` +
                    String.raw`(?:Execution was terminated|Internal error|Object couldn't be returned by value\.?|` +
                    String.raw`Object reference chain is too long\.?)$`
            ).test(message))
    ) {
        return true
    }
    try {
        const payload = JSON.parse(message) as { code?: unknown; message?: unknown } | null
        return payload?.code === -32000 && payload.message === 'Execution was terminated'
    } catch {
        return false
    }
}

export function getUnconfirmedAction(error: unknown, stage: string) {
    const typed = error instanceof BrowserError || error instanceof StructuredToolError ? error : undefined
    const context = typed?.context
    const readRpc = error instanceof ExtensionReadError && !error.responseReceived ? error.context.readRpc : undefined
    if (
        getErrorSource(error) === 'page' ||
        (!readRpc &&
            context?.actionExecuted !== 'unknown' &&
            context?.actionStatus !== 'unknown' &&
            !isNativeExecutionResultUnknown(error))
    ) {
        return undefined
    }
    return {
        stage,
        code: typed?.code ?? 'UNKNOWN_ERROR',
        actionExecuted: typeof context?.actionExecuted === 'boolean' ? context.actionExecuted : 'unknown',
        actionStatus: readRpc ? 'failed' : 'unknown',
        ...(typeof context?.failureStage === 'string' ? { failureStage: context.failureStage } : {}),
        ...(readRpc ? { readRpc } : {}),
        retryable: false,
    }
}

export function getErrorPageContext(error: unknown): ErrorContext | undefined {
    return error !== null && typeof error === 'object' ? errorPageContexts.get(error) : undefined
}

export function setErrorPageContext(error: unknown, pageContext: ErrorContext): unknown {
    const value = error !== null && typeof error === 'object' ? error : new Error(String(error))
    const previous = errorPageContexts.get(value)
    errorPageContexts.set(value, {
        ...previous,
        ...pageContext,
        ...(previous?.frameContext ? { frameContext: previous.frameContext } : {}),
    })
    return value
}

/**
 * 浏览器错误基类
 */
export abstract class BrowserError extends Error {
    abstract readonly code: string
    abstract readonly suggestion: string
    readonly context: ErrorContext = {}

    protected constructor(message: string) {
        super(message)
        this.name = this.constructor.name
    }

    /**
     * 转换为 JSON 格式，用于 MCP 响应
     */
    // noinspection JSUnusedGlobalSymbols — 被 formatErrorResponse 动态调用
    toJSON(): object {
        const result: {
            error: {
                code: string
                message: string
                suggestion: string
                context?: ErrorContext
            }
        } = {
            error: {
                code: this.code,
                message: this.message,
                suggestion: this.suggestion,
            },
        }

        if (Object.keys(this.context).length > 0) {
            result.error.context = this.context
        }

        return result
    }
}

export function creationError(error: unknown, context: ErrorContext): StructuredToolError {
    const body = JSON.parse(formatErrorResponse(error).content[0]!.text) as {
        error: { code: string; message: string; suggestion?: string; context?: ErrorContext }
    }
    const facts = { ...context, ...body.error.context }
    if (typeof facts.createdTargetId === 'string') {
        facts.actionExecuted = true
        facts.actionStatus = 'partial'
    }
    return new StructuredToolError(
        body.error.code === 'UNKNOWN_ERROR'
            ? facts.actionStatus === 'unknown'
                ? 'CREATE_RESULT_UNKNOWN'
                : 'CREATE_INCOMPLETE'
            : body.error.code,
        body.error.message,
        body.error.suggestion ?? '请用 browse list 核对实际页面，勿自动重复创建或删除',
        facts
    )
}

export class StructuredToolError extends Error {
    constructor(
        readonly code: string,
        message: string,
        readonly suggestion: string,
        readonly context: Record<string, unknown>
    ) {
        super(message)
        this.name = 'StructuredToolError'
    }

    // noinspection JSUnusedGlobalSymbols — formatErrorResponse 通过结构化 toJSON 调用
    toJSON(): object {
        return {
            error: {
                code: this.code,
                message: this.message,
                suggestion: this.suggestion,
                context: this.context,
            },
        }
    }
}

export class ExtensionReadError extends StructuredToolError {
    constructor(
        action: string,
        message: string,
        source: 'budget' | 'cancelled' | 'transport',
        readonly responseReceived = false,
        context: ErrorContext = {}
    ) {
        super(
            source === 'budget' ? 'TIMEOUT' : source === 'cancelled' ? 'REQUEST_CANCELLED' : 'READ_INTERRUPTED',
            message,
            '请检查 Extension 连接和页面状态后重新读取',
            {
                ...context,
                actionExecuted: false,
                actionStatus: 'failed',
                retryable: false,
                failureStage: context.failureStage ?? 'rpc',
                readRpc: { action, responseReceived },
            }
        )
        setErrorSource(this, source)
    }
}

/**
 * 连接被拒绝错误
 */
export class ConnectionRefusedError extends BrowserError {
    readonly code = 'CONNECTION_REFUSED'
    readonly suggestion: string
    override readonly context: ErrorContext

    constructor(host: string, port: number) {
        super(`无法连接到 ${host}:${port}`)
        this.suggestion = `请确保浏览器已启动并开放了调试端口：
  google-chrome --remote-debugging-port=${port}

或者使用 browse(action="launch") 让 mcp-chrome 自动启动浏览器`
        this.context = { host, port }
    }
}

/**
 * 浏览器未找到错误
 */
export class BrowserNotFoundError extends BrowserError {
    readonly code = 'BROWSER_NOT_FOUND'
    readonly suggestion = `未找到 Chrome 浏览器，请指定 executablePath 参数：
  browse(action="launch", executablePath="/path/to/chrome")`

    constructor() {
        super('未找到 Chrome 浏览器')
    }
}

/**
 * 会话不存在错误
 */
export class SessionNotFoundError extends BrowserError {
    readonly code = 'SESSION_NOT_FOUND'
    readonly suggestion = '请先使用 browse(action="launch") 或 browse(action="connect") 连接浏览器'

    constructor() {
        super('浏览器会话不存在')
    }
}

/**
 * 页面/Target 不存在错误
 */
export class PagePreconditionError extends BrowserError {
    readonly code = 'ACTION_PRECONDITION_FAILED'
    readonly suggestion = '重新读取 browse list 中的页面 URL/revision 后再提交动作'
    override readonly context: ErrorContext

    constructor(context: ErrorContext, mismatches: PageConditionField[] = []) {
        super(pageConditionFailureMessage(mismatches))
        this.context = {
            ...context,
            ...(mismatches.length ? { mismatchedConditions: mismatches } : {}),
            actionExecuted: false,
        }
    }
}

export class TargetNotFoundError extends BrowserError {
    readonly code = 'TARGET_NOT_FOUND'
    readonly suggestion = '请使用 browse(action="list") 查看可用页面'
    override readonly context: ErrorContext

    constructor(targetId: string) {
        super(`页面不存在: ${targetId}`)
        this.context = { targetId }
    }
}

/**
 * 元素未找到错误
 */
export class ElementNotFoundError extends BrowserError {
    readonly code = 'ELEMENT_NOT_FOUND'
    readonly suggestion: string
    readonly logs: string[]
    override readonly context: ErrorContext

    constructor(target: Target, timeout: number, logs: string[] = [], url?: string, context: ErrorContext = {}) {
        super(`元素未找到: ${JSON.stringify(target)}`)
        this.suggestion = `请检查 target 是否正确，或增加 timeout（当前: ${timeout}ms）`
        this.logs = logs
        this.context = { ...context, target, timeout }
        if (url) {
            this.context.url = url
        }
    }

    override toJSON(): object {
        // 日志去重并限制输出数量，避免重复日志刷屏
        const uniqueLogs = [...new Set(this.logs)]
        const maxLogs = 10
        const logsOutput =
            uniqueLogs.length > maxLogs
                ? [...uniqueLogs.slice(0, maxLogs), `... 共 ${uniqueLogs.length} 条（已省略）`]
                : uniqueLogs

        return {
            error: {
                code: this.code,
                message: this.message,
                suggestion: this.suggestion,
                context: this.context,
                logs: logsOutput,
            },
        }
    }
}

/**
 * 导航超时错误
 */
export class NavigationTimeoutError extends BrowserError {
    readonly code = 'NAVIGATION_TIMEOUT'
    readonly suggestion: string
    override readonly context: ErrorContext

    constructor(url: string, timeout: number) {
        super(`导航超时: ${sanitizeUrl(url).url} (${timeout}ms)`)
        this.suggestion =
            url === 'networkidle'
                ? '用 browse(action="list") 核对当前页面，按需用 wait(for="element", target=…) 等待结果；仅需文档加载时，下一次导航可用 wait="load"'
                : '请检查网络连接，或增加超时时间'
        this.context = { url, timeout }
    }
}

/**
 * 导航网络错误（DNS 解析失败、连接拒绝等）
 */
export class NavigationError extends BrowserError {
    readonly code = 'NAVIGATION_ERROR'
    readonly suggestion = '请检查 URL 是否正确，以及网络连接是否正常'
    override readonly context: ErrorContext

    constructor(url: string, errorText: string) {
        super(`导航失败: ${sanitizeUrl(url).url} (${errorText})`)
        this.context = { url, errorText }
    }
}

/**
 * 操作超时错误
 */
export class TimeoutError extends BrowserError {
    readonly code = 'TIMEOUT'
    readonly suggestion = '请增加超时时间，或检查操作条件是否能满足'

    override readonly context: ErrorContext

    constructor(message: string, context: ErrorContext = {}) {
        super(message)
        this.context = { ...context }
        setErrorSource(this, 'budget')
    }
}

/**
 * CDP 协议错误
 */
export class CDPError extends BrowserError {
    readonly code = 'CDP_ERROR'
    readonly suggestion: string
    override readonly context: ErrorContext

    constructor(message: string, context: ErrorContext = {}, suggestion = '这是一个 CDP 协议错误，请检查操作是否正确') {
        super(message)
        this.suggestion = suggestion
        this.context = { ...context }
        setErrorSource(
            this,
            context.errorSource === 'transport' ||
                context.errorSource === 'context' ||
                context.errorSource === 'budget' ||
                context.errorSource === 'cancelled'
                ? context.errorSource
                : 'protocol'
        )
    }
}

/**
 * 系统鼠标不可用，或 Turnstile 点击前置条件不成立
 */
export class OsMouseError extends BrowserError {
    readonly code: 'OS_MOUSE_UNAVAILABLE' | 'TURNSTILE_OS_CLICK_UNAVAILABLE'
    readonly suggestion: string
    override readonly context: ErrorContext

    constructor(
        code: 'OS_MOUSE_UNAVAILABLE' | 'TURNSTILE_OS_CLICK_UNAVAILABLE',
        message: string,
        suggestion: string,
        context: ErrorContext = {}
    ) {
        super(message)
        this.code = code
        this.suggestion = suggestion
        this.context = context
    }
}

/**
 * ZodError issue 类型
 */
interface ZodIssue {
    path: (string | number)[]
    message: string
    code?: string
}

/**
 * ZodError 类型检测
 */
function isZodError(error: unknown): error is Error & { issues: ZodIssue[] } {
    return (
        error !== null &&
        typeof error === 'object' &&
        'name' in error &&
        (error as Error).name === 'ZodError' &&
        'issues' in error &&
        Array.isArray((error as { issues: unknown }).issues)
    )
}

/**
 * 检测错误是否可能由 tab 不在前台导致
 */
function detectVisibilityHint(errorMessage: string): string | null {
    const msg = errorMessage.toLowerCase()
    if (msg.includes('bounds') && msg.includes('visible screen space')) {
        return null
    }
    const keywords = [
        'hidden',
        'visible',
        'visibility',
        'focus',
        'blur',
        'active tab',
        'not active',
        'capturevisibletab',
    ]
    if (keywords.some((kw) => msg.includes(kw))) {
        if (/screenshot|capturevisibletab|capture (?:a )?hidden tab|截图/.test(msg)) {
            return '后台页无法截图时，用 extract 读取受控页（managed=true）的内容，或在独立测试浏览器中截图'
        }
        return (
            '此操作需要可见 tab，请确认目标是 managed 测试页，再使用 manage 的 activatePage 动作激活页面，' +
            '或使用 focusWindow 动作聚焦窗口'
        )
    }
    return null
}

function parseStructuredErrorMessage(errorMessage: string): object | null {
    try {
        const parsed = JSON.parse(errorMessage) as { error?: { code?: unknown; message?: unknown } }
        if (typeof parsed.error?.code === 'string' && typeof parsed.error.message === 'string') {
            return parsed
        }
    } catch {
        return null
    }
    return null
}

/**
 * 格式化错误为 MCP 工具响应
 * 特别处理 ZodError，转换为结构化的 INVALID_ARGUMENT 错误
 * 自动检测 visibility 相关错误并添加 hint
 */
export function formatErrorResponse(
    error: unknown,
    stageAfterCompletion?: string
): {
    content: Array<{ type: 'text'; text: string }>
    isError: boolean
} {
    const storedPageContext = getErrorPageContext(error)
    const pageContext = sanitizePageUrls(
        storedPageContext && stageAfterCompletion
            ? { ...storedPageContext, contextPhase: stageAfterCompletion }
            : storedPageContext
    )

    // 处理 ZodError
    if (isZodError(error)) {
        const fieldErrors = error.issues.map((issue) => ({
            path: issue.path.join('.'),
            message: issue.message,
            code: issue.code,
        }))
        return {
            content: [
                {
                    type: 'text',
                    text: JSON.stringify(
                        {
                            error: {
                                code: 'INVALID_ARGUMENT',
                                message: '参数验证失败',
                                fields: fieldErrors,
                            },
                            ...(pageContext ? { pageContext } : {}),
                        },
                        null,
                        2
                    ),
                },
            ],
            isError: true,
        }
    }

    // 处理 BrowserError（带 toJSON 方法）
    const err = error as Error & { toJSON?: () => object }
    const errorMessage = err.message ?? String(error)
    const pageError = getErrorSource(error) === 'page'
    const errorJson = err.toJSON?.() ??
        (pageError ? null : parseStructuredErrorMessage(errorMessage)) ?? {
            error: {
                code: 'UNKNOWN_ERROR',
                message: errorMessage,
            },
        }

    const errorBody = errorJson as { error?: { message?: string } }
    if (typeof errorBody.error?.message === 'string') {
        errorBody.error = { ...errorBody.error, message: sanitizeUrlsInText(errorBody.error.message) }
    }

    // 定位上下文中的 visible/hidden 描述元素状态，不代表窗口焦点要求
    const body = errorJson as { error: { context?: ErrorContext } }
    const context = body.error?.context
    const auxiliaryAction = stageAfterCompletion ? getUnconfirmedAction(error, stageAfterCompletion) : undefined
    if (auxiliaryAction) {
        const publicContext = sanitizePageUrls({ ...context })
        delete publicContext.actionExecuted
        delete publicContext.actionStatus
        delete publicContext.failureStage
        delete publicContext.retryable
        if (auxiliaryAction.readRpc) {
            delete publicContext.readRpc
        }
        body.error = { ...body.error, context: { ...publicContext, auxiliaryAction } }
    } else if (context) {
        body.error = { ...body.error, context: sanitizePageUrls(context) }
    }
    const elementState = [
        'not-connected',
        'not-visible',
        'not-enabled',
        'covered',
        'pointer-events-none',
        'not-in-viewport',
    ]
    const hint =
        pageError || context?.locator || context?.target || elementState.includes(String(context?.reason))
            ? null
            : detectVisibilityHint(errorMessage)
    if (hint) {
        ;(errorJson as Record<string, unknown>).hint = hint
    }
    if (pageContext) {
        ;(errorJson as Record<string, unknown>).pageContext = pageContext
    }

    return {
        content: [
            {
                type: 'text',
                text: JSON.stringify(errorJson, null, 2),
            },
        ],
        isError: true,
    }
}

/**
 * 格式化成功响应为 MCP 工具响应
 */
export function formatResponse(data: unknown): {
    content: Array<{ type: 'text'; text: string }>
} {
    return {
        content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
    }
}
