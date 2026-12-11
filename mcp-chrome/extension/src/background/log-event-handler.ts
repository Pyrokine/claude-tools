import type { ConsoleMessage, NetworkRequest } from '../types'
import { ExpectedOperationError } from '../types/expected-errors'
import {
    ConsoleClearSchema,
    ConsoleEnableSchema,
    ConsoleGetSchema,
    NetworkChallengeStateSchema,
    NetworkClearSchema,
    NetworkEnableSchema,
    NetworkGetSchema,
} from '../types/schemas'
import {
    type ActionContext,
    assertActionActive,
    assertManagedTab,
    assertScriptable,
    getTargetTabId,
    isRestrictedUrl,
    waitForAction,
} from './action-utils'
import { DebuggerBlockedError, DebuggerManager } from './debugger-manager'
import { LogManager } from './log-manager'
import { getExistingTab } from './page-revision'

type NetworkRead = ({ source: 'buffer'; requests: NetworkRequest[] } | { source: 'performance'; clear: boolean }) & {
    urlPattern?: string
}

// Chrome serializes this function for the isolated page world.
function readNetworkRecords(options: NetworkRead): NetworkRequest[] {
    const pattern = options.urlPattern?.toLowerCase()
    const segments = pattern?.split('*').filter((segment) => segment.length > 0) ?? []

    function segmentIndex(value: string, segment: string, start: number): number {
        if (!segment.includes('?')) {
            return value.indexOf(segment, start)
        }
        for (let index = start; index <= value.length - segment.length; ++index) {
            let i = 0
            while (i < segment.length && (segment[i] === '?' || segment[i] === value[index + i])) {
                ++i
            }
            if (i === segment.length) {
                return index
            }
        }
        return -1
    }

    function matches(url: string): boolean {
        const value = url.toLowerCase()
        let position = 0
        for (const segment of segments) {
            const index = segmentIndex(value, segment, position)
            if (index < 0) {
                return false
            }
            position = index + segment.length
        }
        return true
    }

    if (options.source === 'buffer') {
        return pattern ? options.requests.filter((request) => matches(request.url ?? '')) : options.requests
    }

    const state = window as Window & {
        __mcpNetworkClearedBefore?: number
        __mcpNetworkClearedEntries?: Set<PerformanceEntry>
    }
    const clearedBefore = state.__mcpNetworkClearedBefore ?? -1
    const cleared = state.__mcpNetworkClearedEntries
    // Retain identities only while their entries are present in this document's timeline.
    const remembered = cleared || (options.clear && pattern) ? new Set<PerformanceEntry>() : undefined
    const navigation = performance.getEntriesByType('navigation') as PerformanceNavigationTiming[]
    const resources = performance.getEntriesByType('resource') as PerformanceResourceTiming[]
    const requests = [
        ...navigation.map((entry) => ({ entry, method: 'GET', type: 'Document' })),
        ...resources.map((entry) => ({ entry, method: '', type: entry.initiatorType })),
    ]
        .filter(({ entry }) => {
            if (entry.startTime <= clearedBefore) {
                return false
            }
            if (cleared?.has(entry)) {
                remembered?.add(entry)
                return false
            }
            if (options.clear && pattern && matches(entry.name)) {
                remembered?.add(entry)
            }
            return true
        })
        .slice(-1000)
        .map(({ entry, method, type }) => ({
            source: 'performance' as const,
            url: entry.name,
            method,
            type,
            status: entry.responseStatus ?? 0,
            timestamp: Math.round(entry.startTime + performance.timeOrigin),
            duration: Math.round(entry.duration),
        }))
    if (options.clear && !pattern) {
        state.__mcpNetworkClearedBefore = performance.now()
        delete state.__mcpNetworkClearedEntries
    } else if (remembered?.size) {
        state.__mcpNetworkClearedEntries = remembered
    } else {
        delete state.__mcpNetworkClearedEntries
    }
    return requests
}

export class LogEventHandler {
    private consoleLocks = new Map<number, Promise<void>>()

    constructor(
        private logManager: LogManager,
        private debuggerManager: DebuggerManager
    ) {}

    async consoleEnable(params: unknown, context: ActionContext): Promise<{ success: boolean }> {
        const p = ConsoleEnableSchema.parse(params) ?? {}
        const tabId = await this.getManagedTabId(p.tabId, context, 'console_enable')

        return this.withConsoleLock(tabId, () => this.enableConsole(tabId, context))
    }

    async consoleGet(params: unknown, context: ActionContext): Promise<{ messages: ConsoleMessage[] }> {
        const p = ConsoleGetSchema.parse(params) ?? {}
        const tabId = await this.getManagedTabId(p.tabId, context, 'console_get')

        return this.withConsoleLock(tabId, () => this.readConsole(tabId, p))
    }

    async consoleClear(params: unknown, context: ActionContext): Promise<{ success: boolean }> {
        const p = ConsoleClearSchema.parse(params) ?? {}
        const tabId = await this.getManagedTabId(p.tabId, context, 'console_clear')

        return this.withConsoleLock(tabId, async () => {
            this.logManager.setConsole(tabId, [])
            await this.clearFallbackConsole(tabId)
            return { success: true }
        })
    }

    async networkEnable(params: unknown, context: ActionContext): Promise<{ success: boolean }> {
        const p = NetworkEnableSchema.parse(params) ?? {}
        const tabId = await this.getManagedTabId(p.tabId, context, 'network_enable')

        try {
            await this.enableNetworkObservation(tabId, context)
        } catch (err) {
            if (!(err instanceof DebuggerBlockedError)) {
                throw err
            }
            // Debugger 被占用，networkGet 将通过 performance API fallback
        }

        if (!this.logManager.hasNetwork(tabId)) {
            this.logManager.setNetwork(tabId, [])
        }

        return { success: true }
    }

    async enableNetworkObservation(tabId: number, context?: ActionContext): Promise<void> {
        assertActionActive(context)
        await this.debuggerManager.ensureAttached(tabId, context)
        assertActionActive(context)
        await chrome.debugger.sendCommand({ tabId }, 'Page.enable', {})
        assertActionActive(context)
        const frameTree = (await chrome.debugger.sendCommand({ tabId }, 'Page.getFrameTree', {})) as {
            frameTree: { frame: { id: string } }
        }
        assertActionActive(context)
        this.logManager.setMainFrameId(tabId, frameTree.frameTree.frame.id)
        await chrome.debugger.sendCommand({ tabId }, 'Network.enable', {})
        assertActionActive(context)
        if (!this.debuggerManager.isAttached(tabId)) {
            throw new ExpectedOperationError('Network 观测已中断，无法判断 networkidle')
        }
        this.logManager.markNetworkObserved(tabId)
    }

    async networkGet(params: unknown, context: ActionContext): Promise<{ requests: NetworkRequest[] }> {
        const p = NetworkGetSchema.parse(params) ?? {}
        const tabId = await this.getManagedTabId(p.tabId, context, 'network_get')

        const { clear, urlPattern } = p
        const performanceSource = !this.debuggerManager.isAttached(tabId)
        const latest = performanceSource ? await this.readPerformanceNetwork(tabId, clear === true, urlPattern) : null
        if (!performanceSource && clear && !isRestrictedUrl((await getExistingTab(tabId)).url)) {
            await this.readPerformanceNetwork(tabId, true, urlPattern)
        }

        let requests = this.logManager.getNetwork(tabId)
        if (latest) {
            const key = (request: NetworkRequest) =>
                JSON.stringify([request.url, request.type, request.timestamp, request.duration, request.status])
            const previous = new Map<string, NetworkRequest[]>()
            for (const request of requests.filter((item) => item.source === 'performance')) {
                const identity = key(request)
                const matches = previous.get(identity) ?? []
                matches.push(request)
                previous.set(identity, matches)
            }
            for (const request of latest) {
                const existing = previous.get(key(request))?.shift()
                if (existing) {
                    request.sequence = existing.sequence
                }
            }
            requests = [...requests.filter((item) => item.source !== 'performance'), ...latest].slice(-1000)
            this.logManager.setNetwork(tabId, requests)
        }

        const selected = readNetworkRecords({ source: 'buffer', requests, urlPattern })
        if (clear) {
            const removed = new Set(selected)
            this.logManager.setNetwork(tabId, urlPattern ? requests.filter((request) => !removed.has(request)) : [])
        }

        return { requests: selected }
    }

    async networkClear(params: unknown, context: ActionContext): Promise<{ success: boolean }> {
        const p = NetworkClearSchema.parse(params) ?? {}
        const tabId = await this.getManagedTabId(p.tabId, context, 'network_clear')
        if (!isRestrictedUrl((await getExistingTab(tabId)).url)) {
            await this.readPerformanceNetwork(tabId, true)
        }
        this.logManager.setNetwork(tabId, [])
        return { success: true }
    }

    async networkChallengeState(params: unknown, context: ActionContext): Promise<{ challengeRequired: boolean }> {
        const p = NetworkChallengeStateSchema.parse(params) ?? {}
        const tabId = await this.getManagedTabId(p.tabId, context, 'network_challenge_state')
        return { challengeRequired: this.logManager.isChallengeRequired(tabId) }
    }

    /** 卸载 fallback console hook，把残留日志合并到 logManager，并报告清理结果 */
    async flushAndUninstallConsoleHook(tabId: number, binding?: string): Promise<boolean> {
        try {
            const tab = await getExistingTab(tabId)
            if (isRestrictedUrl(tab.url)) {
                return true
            }
            const uninstall = (handoffBinding?: string) => {
                type ConsoleFn = (...args: unknown[]) => void
                type ConsoleRecord = Record<string, ConsoleFn>
                type ConsoleHookState = {
                    active: boolean
                    logs: unknown[]
                    originals: ConsoleRecord
                    wrappers: ConsoleRecord
                }
                type McpWindow = Window & { __mcpConsoleHook?: ConsoleHookState }
                const mcpWin = window as McpWindow
                const state = mcpWin.__mcpConsoleHook
                const residual = state?.logs ?? []
                if (handoffBinding) {
                    const notify = Reflect.get(mcpWin, handoffBinding) as (payload: string) => void
                    notify(JSON.stringify({ hooked: !!state, messages: residual }))
                }
                if (state) {
                    state.logs = []
                    state.active = false
                    for (const level of ['log', 'warn', 'error', 'info', 'debug'] as const) {
                        const current = (console as unknown as ConsoleRecord)[level]
                        if (current === state.wrappers[level] && typeof state.originals[level] === 'function') {
                            Reflect.set(console, level, state.originals[level])
                        }
                    }
                    Reflect.deleteProperty(mcpWin, '__mcpConsoleHook')
                }
                return residual
            }
            if (binding) {
                const result = (await chrome.debugger.sendCommand({ tabId }, 'Runtime.evaluate', {
                    expression: `(${uninstall.toString()})(${JSON.stringify(binding)})`,
                    returnByValue: true,
                })) as { exceptionDetails?: { text?: string } }
                if (result.exceptionDetails || this.logManager.hasConsoleHandoff(tabId)) {
                    // noinspection ExceptionCaughtLocallyJS -- 统一报告交接失败并返回实际清理状态
                    throw new Error(result.exceptionDetails?.text ?? 'Console handoff boundary was not received')
                }
            } else {
                const results = await chrome.scripting.executeScript({
                    target: { tabId, frameIds: [0] },
                    func: uninstall,
                    world: 'MAIN',
                })
                const residual = (results[0]?.result as ConsoleMessage[]) ?? []
                const injectionError = (results[0] as { error?: { message?: string } } | undefined)?.error
                if (injectionError) {
                    // noinspection ExceptionCaughtLocallyJS -- 统一报告 hook 卸载失败并返回清理状态
                    throw new Error(injectionError.message ?? String(injectionError))
                }
                if (residual.length > 0) {
                    this.logManager.setConsole(tabId, [...this.logManager.getConsole(tabId), ...residual])
                }
            }
            return true
        } catch (e) {
            console.warn('[logs] flush console hook failed:', e)
            return false
        }
    }

    private async readPerformanceNetwork(
        tabId: number,
        clear: boolean,
        urlPattern?: string
    ): Promise<NetworkRequest[]> {
        await assertScriptable(tabId)
        const results = await chrome.scripting.executeScript({
            target: { tabId, frameIds: [0] },
            world: 'ISOLATED',
            func: readNetworkRecords,
            args: [{ source: 'performance', clear, ...(urlPattern ? { urlPattern } : {}) }],
        })
        if (!Array.isArray(results[0]?.result)) {
            throw new ExpectedOperationError('Performance network read did not return request records')
        }
        return results[0].result as NetworkRequest[]
    }

    private async enableConsole(tabId: number, context: ActionContext): Promise<{ success: boolean }> {
        try {
            await this.debuggerManager.ensureAttached(tabId, context)
            const binding = `__mcpConsoleHandoff_${crypto.randomUUID().replaceAll('-', '')}`
            const tab = await getExistingTab(tabId)
            let fallbackFrameId: string | undefined
            if (!isRestrictedUrl(tab.url)) {
                const probe = await chrome.scripting.executeScript({
                    target: { tabId, frameIds: [0] },
                    world: 'MAIN',
                    func: () =>
                        !!(window as Window & { __mcpConsoleHook?: { active: boolean } }).__mcpConsoleHook?.active,
                })
                if (probe[0]?.result === true) {
                    const tree = (await chrome.debugger.sendCommand({ tabId }, 'Page.getFrameTree', {})) as {
                        frameTree: { frame: { id: string } }
                    }
                    fallbackFrameId = tree.frameTree.frame.id
                }
            }
            this.logManager.beginConsoleHandoff(tabId, binding, fallbackFrameId)
            let failure: unknown
            try {
                await chrome.debugger.sendCommand({ tabId }, 'Runtime.addBinding', { name: binding })
                await chrome.debugger.sendCommand({ tabId }, 'Runtime.enable', {})
                // A native binding hands ownership over in the same page task that uninstalls the hook.
                if (!(await this.flushAndUninstallConsoleHook(tabId, binding))) {
                    // noinspection ExceptionCaughtLocallyJS -- finally 清理 binding，随后保留交接错误
                    throw new ExpectedOperationError('Console source handoff failed; page hook cleanup is incomplete')
                }
            } catch (error) {
                failure = error
            } finally {
                this.logManager.cancelConsoleHandoff(tabId)
                try {
                    await chrome.debugger.sendCommand({ tabId }, 'Runtime.removeBinding', { name: binding })
                } catch (error) {
                    console.warn('[logs] console handoff binding cleanup failed:', error)
                    failure ??= error
                }
                for (const contextId of this.logManager.getConsoleContexts(tabId)) {
                    try {
                        await chrome.debugger.sendCommand({ tabId }, 'Runtime.evaluate', {
                            expression: `delete globalThis[${JSON.stringify(binding)}]`,
                            contextId,
                        })
                    } catch (error) {
                        console.warn(`[logs] console handoff context ${contextId} cleanup failed:`, error)
                        failure ??= error
                    }
                }
            }
            if (failure) {
                // noinspection ExceptionCaughtLocallyJS -- 仅 DebuggerBlockedError 进入显式 hook 路径
                throw failure
            }
        } catch (err) {
            if (err instanceof DebuggerBlockedError) {
                await assertScriptable(tabId)
                await chrome.scripting.executeScript({
                    target: { tabId, frameIds: [0] },
                    func: () => {
                        type ConsoleFn = (...args: unknown[]) => void
                        type ConsoleRecord = Record<string, ConsoleFn>
                        type ConsoleHookState = {
                            active: boolean
                            logs: unknown[]
                            originals: ConsoleRecord
                            wrappers: ConsoleRecord
                        }
                        type McpWindow = Window & { __mcpConsoleHook?: ConsoleHookState }
                        const mcpWin = window as McpWindow

                        if (mcpWin.__mcpConsoleHook?.active) {
                            return
                        }
                        const state: ConsoleHookState = {
                            active: true,
                            logs: [],
                            originals: {},
                            wrappers: {},
                        }
                        mcpWin.__mcpConsoleHook = state
                        for (const level of ['log', 'warn', 'error', 'info', 'debug'] as const) {
                            state.originals[level] = (console as unknown as ConsoleRecord)[level]
                            state.wrappers[level] = (...args: unknown[]) => {
                                if (state.active) {
                                    state.logs.push({
                                        source: 'console-api',
                                        level,
                                        text: args.map(String).join(' '),
                                        timestamp: Date.now(),
                                    })
                                    if (state.logs.length > 1000) {
                                        state.logs.shift()
                                    }
                                }
                                state.originals[level].apply(console, args)
                            }
                            Reflect.set(console, level, state.wrappers[level])
                        }
                    },
                    world: 'MAIN',
                })
            } else {
                throw err
            }
        }

        if (!this.logManager.hasConsole(tabId)) {
            this.logManager.setConsole(tabId, [])
        }
        return { success: true }
    }

    private async readConsole(
        tabId: number,
        params: { level?: string; pattern?: string; clear?: boolean }
    ): Promise<{ messages: ConsoleMessage[] }> {
        let messages = this.logManager.getConsole(tabId)

        try {
            const tab = await getExistingTab(tabId)
            if (!isRestrictedUrl(tab.url)) {
                const results = await chrome.scripting.executeScript({
                    target: { tabId, frameIds: [0] },
                    func: () => {
                        type ConsoleHookState = { logs: unknown[] }
                        type McpWindow = Window & { __mcpConsoleHook?: ConsoleHookState }
                        const logs = (window as McpWindow).__mcpConsoleHook?.logs
                        return Array.isArray(logs) ? logs.splice(0, logs.length) : []
                    },
                    world: 'MAIN',
                })
                const injected = (results[0]?.result as ConsoleMessage[]) ?? []
                if (injected.length > 0) {
                    messages = [...messages, ...injected]
                }
            }
        } catch (error) {
            console.warn('[logs] console fallback (executeScript) failed:', error)
        }

        this.logManager.setConsole(tabId, messages)
        messages = this.logManager.getConsole(tabId)

        if (params.level) {
            const target = params.level
            messages = messages.filter(
                (message) =>
                    message.level === target ||
                    (target === 'warning' && message.level === 'warn') ||
                    (target === 'warn' && message.level === 'warning')
            )
        }

        if (params.pattern) {
            const hasCatastrophicPattern =
                /(?:[+*]|\{[^}]*})\)[+*{]/.test(params.pattern) || /\([^()]*\|[^()]*\)[+*]/.test(params.pattern)
            if (!hasCatastrophicPattern) {
                try {
                    const regex = new RegExp(params.pattern, 'i')
                    const maxTestLength = 50000
                    messages = messages.filter((message) =>
                        regex.test(
                            message.text.length > maxTestLength ? message.text.slice(0, maxTestLength) : message.text
                        )
                    )
                } catch {
                    const pattern = params.pattern.toLowerCase()
                    messages = messages.filter((message) => message.text.toLowerCase().includes(pattern))
                }
            } else {
                const pattern = params.pattern.toLowerCase()
                messages = messages.filter((message) => message.text.toLowerCase().includes(pattern))
            }
        }

        if (params.clear) {
            this.logManager.setConsole(tabId, [])
            await this.clearFallbackConsole(tabId)
        }

        return { messages }
    }

    private async withConsoleLock<T>(tabId: number, action: () => Promise<T>): Promise<T> {
        // 先同步登记队列尾项，再由后续 await 等待前序请求
        // noinspection ES6MissingAwait
        const previous = this.consoleLocks.get(tabId) ?? Promise.resolve()
        let release = () => {}
        const current = new Promise<void>((resolve) => {
            release = resolve
        })
        const queued = previous.then(() => current)
        this.consoleLocks.set(tabId, queued)
        await previous
        try {
            return await action()
        } finally {
            release()
            if (this.consoleLocks.get(tabId) === queued) {
                this.consoleLocks.delete(tabId)
            }
        }
    }

    private async getManagedTabId(
        tabId: number | undefined,
        context: ActionContext,
        operation: string
    ): Promise<number> {
        const resolvedTabId = await waitForAction(getTargetTabId(tabId), context)
        await waitForAction(assertManagedTab(resolvedTabId, context, operation), context)
        return resolvedTabId
    }

    private async clearFallbackConsole(tabId: number): Promise<void> {
        try {
            const tab = await getExistingTab(tabId)
            if (isRestrictedUrl(tab.url)) {
                return
            }
            await chrome.scripting.executeScript({
                target: { tabId, frameIds: [0] },
                func: () => {
                    type ConsoleHookState = { logs: unknown[] }
                    type McpWindow = Window & { __mcpConsoleHook?: ConsoleHookState }
                    const logs = (window as McpWindow).__mcpConsoleHook?.logs
                    if (Array.isArray(logs)) {
                        logs.length = 0
                    }
                },
                world: 'MAIN',
            })
        } catch (e) {
            console.warn('[logs] console clear fallback (executeScript) failed:', e)
        }
    }
}
