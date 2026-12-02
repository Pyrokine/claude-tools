/**
 * 预期的操作错误（tab 关闭、超时、元素/frame 未找到、受限 URL、路径越界等）
 *
 * 标记此类错误为「预期错误」，让 Service Worker 用 console.warn 而非 console.error
 * 处理，避免污染 Extension 错误面板
 */
export class ExpectedOperationError extends Error {
    constructor(
        message: string,
        readonly actionExecuted?: false
    ) {
        super(message)
        this.name = 'ExpectedOperationError'
    }
}

export function isExpectedOperationError(err: unknown, action?: string): boolean {
    if (err instanceof ExpectedOperationError) {
        return true
    }
    if (!(err instanceof Error)) {
        return false
    }
    // 原生拒绝按 action 匹配，同文案的用户脚本异常仍使用 error 日志
    switch (action) {
        case 'console_enable':
            return err.message === 'Cannot access a chrome:// URL'
        case 'browser_events':
            return (
                err.message === 'Dialog is no longer pending' ||
                err.message === 'Browser event ref kind does not match the requested view' ||
                err.message === 'Browser event ref expired, evicted, or belongs to another owner/page/session'
            )
        case 'cookies_set':
            return (
                err.message ===
                'partitionKey has a first party value for hasCrossSiteAncestor when the url and the topLevelSite are not first party.'
            )
        case 'challenge_inspect':
            return /^Frame with ID \d+ was removed\.?$/.test(err.message)
        default:
            return false
    }
}

// chrome.debugger 的预期拒绝保留失败响应，使用 warning 诊断
const DEBUGGER_CONTEXT_LOST =
    /^(?:Inspected target navigated or closed|Detached while handling command|Cannot find (?:context with specified id|default execution context|object with given id)|Could not find object with given id|Execution context was destroyed)\.?$/i

const EXPECTED_DEBUGGER_PATTERNS = [
    /Cannot access a chrome:\/\//i,
    /Cannot access a chrome-extension:\/\//i,
    /Cannot attach to .* tab/i,
    /^No tab with (?:given )?id\b/i,
    DEBUGGER_CONTEXT_LOST,
]

export function wrapDebuggerError(
    error: unknown,
    context: {
        tabId: number
        method?: string
        phase: 'attach' | 'detach' | 'command'
        frameContext?: Record<string, unknown>
    }
): Error {
    if (error instanceof ExpectedOperationError) {
        return error
    }
    const raw = error instanceof Error ? error.message : String(error)
    let message = raw
    let nativeCode: number | undefined
    try {
        const parsed = JSON.parse(raw) as { code?: unknown; message?: unknown } | null
        if (typeof parsed?.message === 'string' && typeof parsed.code === 'number') {
            message = parsed.message
            nativeCode = parsed.code
        }
    } catch {
        // Chrome 也会直接返回未编码的消息
    }

    let reason: string
    let suggestion: string
    let expected = true
    if (/^Debugger agent is not enabled\.?$/i.test(message)) {
        reason = 'domain_not_enabled'
        suggestion = '在当前调试会话显式启用 Debugger 域后，再请求该方法'
    } else if (/^No script for id:/i.test(message)) {
        reason = 'resource_not_found'
        suggestion = '从当前页面及调试会话重新读取 scriptId，再请求脚本内容'
    } else if (/^Cannot(?: not)? access browser-level commands\.?$/i.test(message)) {
        reason = 'browser_command_unavailable'
        suggestion = '该命令需要浏览器级 CDP 会话，请显式连接支持该命令的调试目标'
    } else if (context.phase === 'command' && message === 'Not allowed') {
        reason = 'command_not_allowed'
        suggestion = '当前调试会话拒绝此方法，请检查命令所需的权限和调试目标'
    } else if (/^(?:Object couldn't be returned by value|Object reference chain is too long)\.?$/i.test(message)) {
        reason = 'result_not_serializable'
        suggestion = '先检查动作产生的状态；再次调用时返回可序列化值，原脚本不会自动重放'
    } else if (nativeCode === -32601 || /^'[^']+' wasn't found\.?$/i.test(message)) {
        reason = 'method_not_found'
        suggestion = '检查当前调试协议支持的方法名，方法缺失不表示整个域不可用'
    } else if (EXPECTED_DEBUGGER_PATTERNS.some((pattern) => pattern.test(message))) {
        reason = 'target_unavailable'
        suggestion = '重新读取目标页面和调试上下文，再提交操作'
    } else {
        if (
            nativeCode === undefined &&
            !(
                /^Runtime\.(?:evaluate|callFunctionOn|runScript)$/.test(context.method ?? '') &&
                /^(?:Execution was terminated|Internal error)$/.test(message)
            )
        ) {
            return error instanceof Error ? error : new Error(raw)
        }
        reason = 'command_failed'
        suggestion = '请检查原生命令错误，并读取实际页面核验操作状态'
        expected = false
    }
    const serialized = JSON.stringify({
        error: {
            code: 'CDP_ERROR',
            message: `${context.method ?? `chrome.debugger.${context.phase}`}: ${message}`,
            suggestion,
            context: {
                nativeSource: 'chrome.debugger',
                targetId: String(context.tabId),
                method: context.method,
                phase: context.phase,
                nativeMessage: message,
                ...(context.phase === 'command' && DEBUGGER_CONTEXT_LOST.test(message)
                    ? { errorSource: 'context' }
                    : {}),
                ...(nativeCode !== undefined ? { nativeCode } : {}),
                reason,
                ...(context.frameContext ? { frameContext: context.frameContext } : {}),
            },
        },
    })
    return expected ? new ExpectedOperationError(serialized) : new Error(serialized, { cause: error })
}
