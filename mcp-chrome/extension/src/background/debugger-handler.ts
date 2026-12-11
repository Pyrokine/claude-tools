import { z } from 'zod'
import { CDPError, StructuredToolError } from '../../../src/core/errors.js'
import {
    type NativeFileCommand,
    type NativeUploadResult,
    selectNativeFiles,
    uploadNativeError,
} from '../../../src/core/native-file-upload.js'
import { DEFAULT_TIMEOUT } from '../../../src/core/types.js'
import { ExpectedOperationError, wrapDebuggerError } from '../types/expected-errors'
import { DebuggerAttachSchema, DebuggerDetachSchema, DebuggerSendSchema, KeyboardFocusSchema } from '../types/schemas'
import {
    type ActionContext,
    assertActionActive,
    assertActionConnection,
    assertActionPage,
    assertManagedTab,
    assertScriptable,
    getTargetTabId,
    waitForAction,
} from './action-utils'
import type { BrowserEventHandler } from './browser-event-handler'
import { DebuggerBlockedError, DebuggerManager } from './debugger-manager'
import type { FrameResolver } from './frame-resolver'
import { LogManager } from './log-manager'
import { remainingNavigationTimeout } from './navigation-handler'

const NativeUploadSchema = z.object({
    tabId: z.number().int().nonnegative(),
    frameId: z.number().int().nonnegative(),
    documentId: z.string().min(1).optional(),
    query: z.object({
        selector: z.string().optional(),
        text: z.string().optional(),
        xpath: z.string().optional(),
        semantic: z
            .object({
                role: z.string().optional(),
                name: z.string().optional(),
                label: z.string().optional(),
                exact: z.boolean().optional(),
            })
            .optional(),
        nth: z.number().int().nonnegative().optional(),
    }),
    files: z.array(z.string().min(1)),
})

export class DebuggerHandler {
    browserEvents?: BrowserEventHandler
    constructor(
        private debuggerManager: DebuggerManager,
        private logManager: LogManager
    ) {}

    async debuggerAttach(params: unknown, context: ActionContext): Promise<{ success: boolean; tabId: number }> {
        const p = DebuggerAttachSchema.parse(params) ?? {}
        const tabId = await this.getManagedDebuggableTabId(p.tabId, context, 'debugger_attach')
        try {
            await this.debuggerManager.ensureAttached(tabId, context)
        } catch (error) {
            throw wrapDebuggerError(error, { tabId, phase: 'attach' })
        }
        return { success: true, tabId }
    }

    async debuggerDetach(params: unknown, context: ActionContext): Promise<{ success: boolean }> {
        const p = DebuggerDetachSchema.parse(params) ?? {}
        const tabId = await waitForAction(getTargetTabId(p.tabId), context)
        await waitForAction(assertManagedTab(tabId, context, 'debugger_detach'), context)
        if (p.deadline !== undefined) {
            remainingNavigationTimeout(p.deadline)
        }

        if (!this.debuggerManager.isAttached(tabId)) {
            return { success: true }
        }

        try {
            const suspended = await this.debuggerManager.beforeDetach?.(
                tabId,
                'debugger detach',
                context.serverInstanceId
            )
            if (suspended?.suspended === false) {
                // noinspection ExceptionCaughtLocallyJS -- 外层为清理失败附加 detach 阶段与 tab 身份
                throw new ExpectedOperationError(
                    JSON.stringify({
                        error: {
                            code: 'EVENT_CLEANUP_UNKNOWN',
                            message: 'Fetch cleanup outcome unknown; debugger remains attached',
                            context: suspended,
                        },
                    })
                )
            }
            await chrome.debugger.detach({ tabId })
        } catch (error) {
            throw wrapDebuggerError(error, { tabId, phase: 'detach' })
        }
        // 走集中清理：cleanupTab 同时清 attachedTabs / debuggerBlocked* / executionContexts / pendingAttach
        // 避免逐个 Map 漏清导致后续 evaluate/screenshot 用到旧 contextId
        this.debuggerManager.cleanupTab(tabId)
        this.logManager.handleDebuggerDetach(tabId)

        return { success: true }
    }

    async keyboardFocus(params: unknown, context: ActionContext): Promise<unknown> {
        const p = KeyboardFocusSchema.parse(params)
        if (p.operation === 'release') {
            return this.debuggerManager.releaseKeyboardFocus(
                p.tabId,
                p.id,
                context.serverInstanceId,
                p.releaseKeys ?? false
            )
        }
        const tabId = await this.getManagedDebuggableTabId(p.tabId, context, 'keyboard_focus')
        return this.debuggerManager.acquireKeyboardFocus(tabId, p.id, p.frameId ?? 0, p.documentId, context)
    }

    async debuggerSend(params: unknown, context: ActionContext): Promise<unknown> {
        const p = DebuggerSendSchema.parse(params)
        const tabId = await this.getManagedDebuggableTabId(p.tabId, context, 'debugger_send')
        try {
            await this.debuggerManager.ensureAttached(tabId, context)
        } catch (error) {
            throw wrapDebuggerError(error, { tabId, phase: 'attach' })
        }
        await assertActionPage(context, tabId)
        if (p.method.startsWith('Fetch.') && this.browserEvents) {
            return this.browserEvents.rawFetch(tabId, p.method, p.params, context)
        }
        if (p.method === 'Emulation.setDeviceMetricsOverride') {
            await chrome.tabs.setZoom(tabId, 1)
        }
        let result: unknown
        try {
            assertActionActive(context)
            const runtimeParams =
                context.deadline !== undefined && /^Runtime\.(?:evaluate|callFunctionOn)$/.test(p.method)
                    ? {
                          ...p.params,
                          timeout: Math.min(
                              typeof p.params?.timeout === 'number' ? p.params.timeout : Infinity,
                              Math.max(1, context.deadline - Date.now())
                          ),
                      }
                    : p.params
            result =
                p.method === 'Emulation.setFocusEmulationEnabled' && typeof p.params?.enabled === 'boolean'
                    ? await this.debuggerManager.setFocusEmulation(tabId, p.params.enabled)
                    : await chrome.debugger.sendCommand({ tabId }, p.method, runtimeParams)
        } catch (error) {
            throw wrapDebuggerError(error, { tabId, method: p.method, phase: 'command' })
        }
        if (p.method === 'Network.disable') {
            this.logManager.handleDebuggerDetach(tabId)
        }
        return result
    }

    async uploadNativeFiles(
        params: unknown,
        context: ActionContext,
        frames: FrameResolver
    ): Promise<NativeUploadResult> {
        try {
            const p = NativeUploadSchema.parse(params)
            const tabId = await this.getManagedDebuggableTabId(p.tabId, context, 'upload_native')
            const deadline = context.deadline ?? Date.now() + DEFAULT_TIMEOUT
            const getFrame = () => waitForAction(chrome.webNavigation.getFrame({ tabId, frameId: p.frameId }), context)
            const frame = await getFrame()
            const frameChanged = () =>
                new StructuredToolError(
                    'FRAME_IDENTITY_CHANGED',
                    '文件控件所属文档已变化，未执行文件选择',
                    '读取当前页面后重新指定 frame 和控件',
                    { actionExecuted: false, actionStatus: 'not_started', retryable: false }
                )
            if (!frame?.documentId || (p.frameId !== 0 && p.documentId !== frame.documentId)) {
                throw frameChanged()
            }
            try {
                await this.debuggerManager.ensureAttached(tabId, context)
            } catch (error) {
                if (error instanceof DebuggerBlockedError) {
                    // noinspection ExceptionCaughtLocallyJS -- response uses the structured upload receipt
                    throw new StructuredToolError(
                        'UPLOAD_NATIVE_UNAVAILABLE',
                        '当前调试连接不可用，未执行文件选择',
                        '释放当前页的调试器占用，或在 Server 文件总大小小于 50 MiB 时显式使用 uploadMethod="relay"',
                        { actionExecuted: false, actionStatus: 'not_started', retryable: false }
                    )
                }
                throw error
            }
            let target: chrome.debugger.DebuggerSession = { tabId }
            let cdpFrameId: string
            if (p.frameId) {
                const { preparedContext: prepared } = (await frames.prepareFrameEvaluation(
                    { tabId, frameId: p.frameId, timeout: remainingNavigationTimeout(deadline) },
                    context
                )) as { preparedContext: { documentId: string; cdpFrameId: string; querySessionId?: string } }
                if (prepared.documentId !== frame.documentId) {
                    throw frameChanged()
                }
                cdpFrameId = prepared.cdpFrameId
                target = { tabId, ...(prepared.querySessionId ? { sessionId: prepared.querySessionId } : {}) }
            } else {
                const { frameTree } = (await waitForAction(
                    chrome.debugger.sendCommand(target, 'Page.getFrameTree'),
                    context
                )) as {
                    frameTree: { frame: { id: string } }
                }
                cdpFrameId = frameTree.frame.id
            }
            const send: NativeFileCommand = async <T>(
                method: string,
                command: Record<string, unknown>,
                stage?: Parameters<NativeFileCommand>[2]
            ) => {
                if (stage === 'cleanup') {
                    return (await chrome.debugger.sendCommand(target, method, command)) as T
                }
                try {
                    if (stage === 'assignment') {
                        await assertActionPage(context, tabId)
                        await waitForAction(assertManagedTab(tabId, context, 'upload_native'), context)
                        const current = await getFrame()
                        if (current?.documentId !== frame.documentId || current.url !== frame.url) {
                            throw frameChanged()
                        }
                    }
                    assertActionConnection(context)
                } catch (error) {
                    throw uploadNativeError(error, false)
                }
                const native = chrome.debugger.sendCommand(target, method, command)
                try {
                    return (await (stage === 'assignment' ? native : waitForAction(native, context))) as T
                } catch (error) {
                    const wrapped = wrapDebuggerError(error, { tabId, method, phase: 'command' })
                    // A protocol-level missing method reply guarantees Chrome did not execute the command.
                    if (
                        wrapped instanceof ExpectedOperationError &&
                        wrapped.message.includes('"reason":"method_not_found"')
                    ) {
                        throw new CDPError('Native file selection command unavailable', { method, nativeCode: -32601 })
                    }
                    throw error
                }
            }
            return await selectNativeFiles(send, cdpFrameId, p.query, p.files, deadline)
        } catch (error) {
            if (error instanceof StructuredToolError) {
                throw new ExpectedOperationError(
                    JSON.stringify(error.toJSON()),
                    error.context.actionExecuted === false ? false : undefined
                )
            }
            const failure = uploadNativeError(error, false)
            throw new ExpectedOperationError(JSON.stringify(failure.toJSON()), false)
        }
    }

    private async getManagedDebuggableTabId(
        tabId: number | undefined,
        context: ActionContext,
        operation: string
    ): Promise<number> {
        const resolvedTabId = await waitForAction(getTargetTabId(tabId), context)
        const tab = await waitForAction(assertManagedTab(resolvedTabId, context, operation), context)
        if (!/^about:blank(?:[?#]|$)/.test(tab.url ?? '')) {
            await waitForAction(assertScriptable(resolvedTabId), context)
        }
        return resolvedTabId
    }
}
