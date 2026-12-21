/**
 * Action 处理器共享工具函数
 *
 * 纯工具函数，不依赖任何实例状态，可被多个 handler 模块直接 import 使用
 */

import { pageConditionMismatches } from '../../../src/core/browser-driver.js'
import { installDomHelpers } from '../../../src/core/dom-helpers.js'
import type { FrameProbeMessage } from '../types'
import { ExpectedOperationError } from '../types/expected-errors'
import { assertPageCondition, getExistingTab, pageConditionError, pageRevision } from './page-revision'
import { installFrameProbeListener } from './page-scripts'
import { readGrantDocumentId } from './read-grants'
import { getManagedTabMetadata, isManagedTab } from './tab-state'

export interface ActionContext {
    mcpTabGroupId: number | null
    mcpWindowId: number | null
    serverInstanceId?: string | null
    connectedServerInstanceIds?: readonly string[]
    isServerConnected?: (serverInstanceId: string) => boolean
    pageCondition?: { tabId: number; expectedUrl?: string; expectedRevision?: string; documentId: string }
    stealthTarget?: { tabId: number; frameId: number; documentId: string; url: string; revision: string }
    signal?: AbortSignal
    deadline?: number
}

export function assertActionActive(
    context: Pick<ActionContext, 'signal' | 'deadline'> | undefined,
    progress?: { action: string; targetId?: string; windowId?: number; groupId?: number }
): void {
    if (context && (context.signal?.aborted || (context.deadline !== undefined && Date.now() >= context.deadline))) {
        throw new ExpectedOperationError(
            JSON.stringify({
                error: {
                    code: context.signal?.aborted ? 'REQUEST_CANCELLED' : 'TIMEOUT',
                    message: context.signal?.aborted
                        ? progress
                            ? 'Request cancelled; remaining changes stopped'
                            : 'Request cancelled before dispatch'
                        : progress
                          ? 'Request timeout; remaining changes stopped'
                          : 'Request timeout before dispatch',
                    context: {
                        ...progress,
                        actionExecuted: Boolean(progress),
                        actionStatus: progress ? 'partial' : 'not_started',
                        retryable: false,
                    },
                },
            }),
            progress ? undefined : false
        )
    }
}

export function assertActionConnection(context: ActionContext | undefined): void {
    assertActionActive(context)
    if (context?.serverInstanceId && context.isServerConnected?.(context.serverInstanceId) === false) {
        throw new ExpectedOperationError('Request connection is no longer active', false)
    }
}

export async function waitForAction<T>(
    operation: Promise<T>,
    context?: Pick<ActionContext, 'signal' | 'deadline'>
): Promise<T> {
    if (!context?.signal && context?.deadline === undefined) {
        return operation
    }
    const { signal, deadline } = context
    let timer: ReturnType<typeof setTimeout> | undefined
    let onAbort: (() => void) | undefined
    try {
        const stopped = new Promise<never>((_, reject) => {
            onAbort = () => {
                try {
                    assertActionActive(context)
                } catch (error) {
                    reject(error)
                }
            }
            signal?.addEventListener('abort', onAbort, { once: true })
            onAbort()
            if (deadline !== undefined && !signal?.aborted) {
                const expire = () => {
                    const remaining = deadline - Date.now()
                    if (remaining > 0) {
                        timer = setTimeout(expire, Math.min(remaining, 2_147_483_647))
                    } else {
                        onAbort?.()
                    }
                }
                expire()
            }
        })
        const result = await Promise.race([operation, stopped])
        assertActionActive(context)
        return result
    } finally {
        clearTimeout(timer)
        if (onAbort) {
            signal?.removeEventListener('abort', onAbort)
        }
    }
}

export async function withActionLocks<T>(
    locks: Map<number, Promise<void>>,
    ids: number[],
    action: () => Promise<T>,
    context?: ActionContext
): Promise<T> {
    const lockIds = [...new Set(ids)]
    const previous = Promise.all(lockIds.map((id) => locks.get(id)))
    const operation = waitForAction(previous, context).then(() => {
        assertActionActive(context)
        return action()
    })
    // An expired request returns promptly without releasing its predecessors' locks.
    const settled = Promise.allSettled([previous, operation]).then(() => {})
    for (const id of lockIds) {
        locks.set(id, settled)
    }
    void settled.then(() => {
        for (const id of lockIds) {
            if (locks.get(id) === settled) {
                locks.delete(id)
            }
        }
    })
    return operation
}

export async function getActionPageFrame(
    tabId: number,
    context?: ActionContext
): Promise<chrome.webNavigation.GetFrameResultDetails> {
    const frame = await waitForAction(chrome.webNavigation.getFrame({ tabId, frameId: 0 }), context).catch(() => {
        assertActionActive(context)
        throw pageConditionError(tabId)
    })
    assertActionActive(context)
    if (!frame?.documentId) {
        const tab = await waitForAction(getExistingTab(tabId), context)
        throw pageConditionError(tabId, [], {
            reason: 'document_unavailable',
            tabStatus: tab.status,
            failureStage: 'precondition',
        })
    }
    return frame
}

export async function assertActionPage(context: ActionContext | undefined, tabId: number): Promise<void> {
    const condition = context?.pageCondition
    if (!condition) {
        return
    }
    if (condition.tabId !== tabId) {
        throw pageConditionError(tabId, ['targetId'], { expectedTargetId: String(condition.tabId) })
    }
    await waitForAction(assertPageCondition(tabId, condition.expectedUrl, condition.expectedRevision), context)
    const frame = await getActionPageFrame(tabId, context)
    const mismatches = pageConditionMismatches(
        { documentId: condition.documentId, url: condition.expectedUrl, revision: condition.expectedRevision },
        { documentId: frame.documentId, url: frame.url, revision: pageRevision(tabId) }
    )
    if (mismatches.length) {
        throw pageConditionError(tabId, mismatches)
    }
}

export function isRestrictedUrl(url: string | undefined): boolean {
    if (!url) {
        return true
    }
    return (
        url === 'about:blank' ||
        url.startsWith('about:') ||
        url.startsWith('chrome://') ||
        url.startsWith('chrome-extension://')
    )
}

export async function assertScriptable(tabId: number): Promise<void> {
    const tab = await getExistingTab(tabId)
    if (isRestrictedUrl(tab.url)) {
        throw new ExpectedOperationError(
            `Cannot execute on restricted URL "${tab.url}". Navigate to an http/https page first.`
        )
    }
}

export async function getTargetTabId(tabId?: number): Promise<number> {
    if (tabId !== undefined && tabId !== null) {
        await getExistingTab(tabId)
        return tabId
    }

    const [activeTab] = await chrome.tabs.query({ active: true, currentWindow: true })
    if (!activeTab?.id) {
        throw new ExpectedOperationError('No active tab found')
    }
    return activeTab.id
}

export async function getManagedDebuggableTabId(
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

export function tabToInfo(tab: chrome.tabs.Tab) {
    return {
        id: tab.id!,
        url: tab.url || '',
        title: tab.title || '',
        active: tab.active,
        windowId: tab.windowId,
        index: tab.index,
        groupId: tab.groupId,
        pinned: tab.pinned,
        incognito: tab.incognito,
        highlighted: tab.highlighted,
        autoDiscardable: tab.autoDiscardable,
        muted: tab.mutedInfo?.muted,
        mutedInfo: tab.mutedInfo,
        audible: tab.audible,
        discarded: tab.discarded,
        frozen: tab.frozen,
        openerTabId: tab.openerTabId,
        pendingUrl: tab.pendingUrl,
        favIconUrl: tab.favIconUrl,
        lastAccessed: tab.lastAccessed,
        width: tab.width,
        height: tab.height,
        splitViewId: tab.splitViewId,
        managed: isManagedTab(tab),
        metadata: getManagedTabMetadata(tab.id!),
        status: tab.status || 'unknown',
        revision: pageRevision(tab.id!),
    }
}

export async function assertManagedTab(
    tabId: number,
    context: ActionContext,
    operation: string
): Promise<chrome.tabs.Tab> {
    const tab = await getExistingTab(tabId)
    if (!isManagedTab(tab)) {
        const detail = JSON.stringify({
            tabId,
            managed: false,
            groupId: tab.groupId,
            mcpTabGroupId: context.mcpTabGroupId,
            windowId: tab.windowId,
            mcpWindowId: context.mcpWindowId,
        })
        throw new ExpectedOperationError(
            `${operation} 拒绝操作非托管 tab, ${detail}, ` +
                '请用 manage(action="adoptPage", targetId="' +
                tabId +
                '") 将目标页面设为受控，或创建新页面'
        )
    }
    return tab
}

export function readActionGrantDocumentId(tabId: number, context: ActionContext): Promise<string | null> {
    return readGrantDocumentId(
        context.serverInstanceId,
        tabId,
        () => assertActionActive(context),
        (read) => waitForAction(read, context)
    )
}

export async function assertReadableTab(
    tabId: number,
    context: ActionContext,
    operation: string
): Promise<{ tab: chrome.tabs.Tab; documentId?: string }> {
    assertActionActive(context)
    const tab = await waitForAction(getExistingTab(tabId), context)
    if (isManagedTab(tab)) {
        return { tab }
    }
    const documentId = await readActionGrantDocumentId(tabId, context)
    if (documentId) {
        return { tab, documentId }
    }
    throw new ExpectedOperationError(
        `${operation} 拒绝读取非托管 tab ${tabId}，请显式 adoptPage，` +
            `或用 manage(action="grantReadAccess", targetId="${tabId}") 授予普通只读权限`
    )
}

export type DomFrameSelectionStatus =
    'not-requested' | 'found' | 'not-found' | 'not-frame' | 'out-of-range' | 'invalid-selector'

export interface DomFrameSnapshotFrame {
    index: number
    frameId: number | null
    documentId?: string
    candidateFrameIds: number[]
    url: string
    title: string | null
    name: string | null
    selector: string | null
    rect: { x: number; y: number; width: number; height: number }
    visibleClip?: { x: number; y: number; width: number; height: number } | null
    contentOffset: { x: number; y: number }
    translationOnly: boolean
    zoom: number
}

export interface DomFrameSnapshot {
    parent: {
        title: string | null
        rect: { x: number; y: number; width: number; height: number }
    }
    frames: DomFrameSnapshotFrame[]
    unavailableFrames?: Array<{ frameId: number; documentId?: string; url: string; error: string }>
    selectedIndex: number | null
    selectionStatus: DomFrameSelectionStatus
    selectionError?: string
}

interface DomFrameProbeResult {
    parent: DomFrameSnapshot['parent']
    frames: Array<Omit<DomFrameSnapshotFrame, 'frameId' | 'candidateFrameIds'> & { acknowledged: boolean }>
    selectedIndex: number | null
    selectionStatus: DomFrameSelectionStatus
    selectionError?: string
}

declare global {
    // noinspection ES6ConvertVarToLetConst -- globalThis type augmentation requires var
    var __mcpDomFrameProbes: Map<string, { result: Promise<DomFrameProbeResult>; cancel: () => void }> | undefined
}

const FRAME_PROBE_TIMEOUT_MS = 500

async function waitForFrameProbe<T>(
    operation: Promise<T>,
    cancel: () => Promise<unknown>,
    context?: ActionContext,
    cleanupLateResult?: (result: T) => Promise<unknown>
): Promise<T> {
    let rejectCancellation: (error: unknown) => void
    const cancellationFailure = new Promise<never>((_, reject) => {
        rejectCancellation = reject
    })
    let stopped = false
    const stop = () => {
        if (!stopped) {
            stopped = true
            void cancel().catch((error: unknown) => rejectCancellation(error))
        }
    }
    // Allow the native cancellation to settle the probe, but bound the wait independently of its acknowledgement.
    const expiresAt = Date.now() + FRAME_PROBE_TIMEOUT_MS
    const deadline = context?.deadline ?? expiresAt + FRAME_PROBE_TIMEOUT_MS
    let timer: ReturnType<typeof setTimeout> | undefined
    const onTimeout = () => {
        if (stopped) {
            return
        }
        const remaining = expiresAt - Date.now()
        if (remaining > 0) {
            timer = setTimeout(onTimeout, remaining)
        } else {
            stop()
        }
    }
    if (expiresAt < deadline) {
        timer = setTimeout(onTimeout, Math.max(0, expiresAt - Date.now()))
    }
    let consumed = false
    try {
        const result = await waitForAction(Promise.race([operation, cancellationFailure]), {
            signal: context?.signal,
            deadline,
        })
        consumed = true
        return result
    } catch (error) {
        if (context?.signal?.aborted || Date.now() >= deadline) {
            stop()
        }
        assertActionActive(context)
        throw error
    } finally {
        clearTimeout(timer)
        if (!consumed && cleanupLateResult) {
            void operation
                .then(cleanupLateResult, () => {})
                .catch((error: unknown) => {
                    console.debug('[MCP] Late frame probe cleanup failed', error)
                })
        }
    }
}

async function finishFrameProbeCleanup(operation: Promise<unknown>, context?: ActionContext): Promise<void> {
    const observed = operation.catch((error: unknown) => console.debug('[MCP] Frame probe cleanup failed', error))
    const deadline = Math.min(context?.deadline ?? Infinity, Date.now() + FRAME_PROBE_TIMEOUT_MS)
    if (!context?.signal?.aborted && Date.now() < deadline) {
        await waitForAction(observed, { signal: context?.signal, deadline }).catch((error: unknown) => {
            console.debug('[MCP] Frame probe cleanup acknowledgement delayed', error)
        })
    }
}

interface PendingDomFrameProbe {
    tabId: number
    frameIdsByIndex: Map<number, number[]>
    documentId?: string
    childDocuments?: ReadonlyMap<number, string>
}

const pendingDomFrameProbes = new Map<string, PendingDomFrameProbe>()

export function recordDomFrameProbe(
    message: Pick<FrameProbeMessage, 'token' | 'index'>,
    sender: Pick<chrome.runtime.MessageSender, 'frameId' | 'documentId'> & { tab?: Pick<chrome.tabs.Tab, 'id'> }
): { accepted: boolean } {
    const pending = pendingDomFrameProbes.get(message.token)
    if (
        !pending ||
        sender.tab?.id !== pending.tabId ||
        sender.frameId === undefined ||
        sender.frameId === 0 ||
        (pending.documentId !== undefined && sender.documentId !== pending.documentId) ||
        (pending.childDocuments &&
            (!sender.documentId || sender.documentId !== pending.childDocuments.get(sender.frameId))) ||
        !Number.isInteger(message.index) ||
        message.index < 0
    ) {
        return { accepted: false }
    }

    const frameIds = pending.frameIdsByIndex.get(message.index) ?? []
    if (!frameIds.includes(sender.frameId)) {
        frameIds.push(sender.frameId)
        pending.frameIdsByIndex.set(message.index, frameIds)
    }
    return { accepted: true }
}

/** 向 CDP 返回的实际 owner 节点探测，避免异步等待后按旧 DOM index 选择其他 iframe */
export async function probeCdpFrameOwner(
    tabId: number,
    documentId: string,
    cdpFrameId: string,
    sessionId?: string,
    context?: ActionContext
): Promise<number | null> {
    assertActionActive(context)
    const debuggee = { tabId, ...(sessionId ? { sessionId } : {}) }
    await waitForFrameProbe(
        chrome.scripting.executeScript({
            target: { tabId, documentIds: [documentId] },
            injectImmediately: true,
            func: installFrameProbeListener,
        }),
        () => Promise.reject(new ExpectedOperationError('Frame probe listener installation timed out', false)),
        context
    )
    assertActionActive(context)
    const releaseObject = async (objectId: string | undefined) => {
        if (objectId) {
            await chrome.debugger.sendCommand(debuggee, 'Runtime.releaseObject', { objectId }).catch((error) => {
                console.debug('[MCP] Frame owner probe cleanup failed', error)
            })
        }
    }
    const releaseProbe = async (objectId: string | undefined) => {
        if (objectId) {
            await chrome.debugger
                .sendCommand(debuggee, 'Runtime.callFunctionOn', {
                    objectId,
                    functionDeclaration: 'function() { this.cancel(); }',
                    returnByValue: true,
                })
                .catch((error) => {
                    console.debug('[MCP] Frame owner probe cancellation failed', error)
                })
            await releaseObject(objectId)
        }
    }
    const stopNativeWait = () => Promise.reject(new ExpectedOperationError('Frame owner command timed out', false))
    const owner = (await waitForFrameProbe(
        chrome.debugger.sendCommand(debuggee, 'DOM.getFrameOwner', { frameId: cdpFrameId }),
        stopNativeWait,
        context
    )) as { backendNodeId: number }
    assertActionActive(context)
    const resolved = (await waitForFrameProbe(
        chrome.debugger.sendCommand(debuggee, 'DOM.resolveNode', { backendNodeId: owner.backendNodeId }),
        stopNativeWait,
        context,
        (value) => releaseObject((value as { object?: { objectId?: string } }).object?.objectId)
    )) as { object: { objectId?: string } }
    const objectId = resolved.object.objectId
    if (!objectId) {
        return null
    }
    const token = crypto.randomUUID()
    const pending: PendingDomFrameProbe = { tabId, documentId, frameIdsByIndex: new Map() }
    pendingDomFrameProbes.set(token, pending)
    let promiseObjectId: string | undefined
    try {
        assertActionActive(context)
        const probe = (await waitForFrameProbe(
            chrome.debugger.sendCommand(debuggee, 'Runtime.callFunctionOn', {
                objectId,
                functionDeclaration: `function(token) {
                const child = this.contentWindow;
                if (!this.isConnected || !child) return false;
                let cancel;
                const promise = new Promise((resolve, reject) => {
                    const finish = value => {
                        window.removeEventListener('message', onMessage);
                        resolve(value);
                    };
                    cancel = () => finish(false);
                    const onMessage = event => {
                        if (event.source === child && event.data?.type === 'mcp-frame-probe-ack-v2' &&
                            event.data.token === token && event.data.index === 0) finish(true);
                    };
                    window.addEventListener('message', onMessage);
                    try {
                        child.postMessage({type:'mcp-frame-probe-v2', token, index:0}, '*');
                    } catch (error) {
                        window.removeEventListener('message', onMessage);
                        reject(error);
                    }
                });
                promise.cancel = cancel;
                return promise;
            }`,
                arguments: [{ value: token }],
                awaitPromise: false,
                returnByValue: false,
            }),
            stopNativeWait,
            context,
            (value) => releaseProbe((value as { result?: { objectId?: string } }).result?.objectId)
        )) as { result?: { objectId?: string }; exceptionDetails?: unknown }
        promiseObjectId = probe.result?.objectId
        if (probe.exceptionDetails || !promiseObjectId) {
            return null
        }
        const result = (await waitForFrameProbe(
            chrome.debugger.sendCommand(debuggee, 'Runtime.awaitPromise', {
                promiseObjectId,
                returnByValue: true,
            }),
            () =>
                chrome.debugger.sendCommand(debuggee, 'Runtime.callFunctionOn', {
                    objectId: promiseObjectId,
                    functionDeclaration: 'function() { this.cancel(); }',
                    returnByValue: true,
                }),
            context
        )) as { result?: { value?: boolean }; exceptionDetails?: unknown }
        const ids = pending.frameIdsByIndex.get(0) ?? []
        return !result.exceptionDetails && result.result?.value === true && ids.length === 1 ? ids[0] : null
    } finally {
        pendingDomFrameProbes.delete(token)
        const cleanup = async () => {
            await releaseProbe(promiseObjectId)
            await releaseObject(objectId)
        }
        await finishFrameProbeCleanup(cleanup(), context)
    }
}

/**
 * 将父文档里的 DOM iframe 与 Chrome frameId 建立可验证映射
 *
 * webNavigation 可能包含页面 DOM 不可见的其他 Extension frame，因此不能按两个列表的顺序配对
 * 这里向每个 DOM iframe 的 contentWindow 发送一次随机 probe，再从对应 content script 的 sender 读取实际 frameId
 */
export async function getDomFrameSnapshot(
    tabId: number,
    parentFrameId: number,
    selection?: string | number,
    documentId?: string,
    expectedUrl?: string,
    context?: ActionContext,
    includeVisibleClip = false
): Promise<DomFrameSnapshot> {
    assertActionActive(context)
    const chromeFrames = await waitForAction(chrome.webNavigation.getAllFrames({ tabId }), context)
    const parentFrame = chromeFrames?.find((frame) => frame.frameId === parentFrameId)
    if (
        documentId &&
        (parentFrame?.documentId !== documentId || (expectedUrl !== undefined && parentFrame.url !== expectedUrl))
    ) {
        throw new ExpectedOperationError(`parent frame ${parentFrameId} 页面已变化，未读取`)
    }
    if (!chromeFrames || !parentFrame?.documentId) {
        throw new ExpectedOperationError(`无法读取 parent frame ${parentFrameId} 的 documentId`)
    }
    const unavailableFrames: NonNullable<DomFrameSnapshot['unavailableFrames']> = []
    const verifiedFrameDocuments = new Map<number, string>()
    const childFrames = chromeFrames.filter(
        (frame) =>
            frame.parentFrameId === parentFrameId &&
            frame.parentDocumentId === parentFrame.documentId &&
            !frame.errorOccurred &&
            (!isRestrictedUrl(frame.url) || /^about:(?:blank|srcdoc)(?:[?#]|$)/.test(frame.url))
    )
    await Promise.all(
        childFrames.map(async (frame) => {
            try {
                if (!frame.documentId) {
                    // noinspection ExceptionCaughtLocallyJS -- Report failure
                    throw new ExpectedOperationError(`无法读取 iframe ${frame.frameId} 的 documentId`)
                }
                await waitForFrameProbe(
                    chrome.scripting.executeScript({
                        target: { tabId, documentIds: [frame.documentId] },
                        injectImmediately: true,
                        func: installFrameProbeListener,
                    }),
                    () =>
                        Promise.reject(
                            new ExpectedOperationError('Frame probe listener installation timed out', false)
                        ),
                    context
                )
                verifiedFrameDocuments.set(frame.frameId, frame.documentId)
            } catch (error) {
                unavailableFrames.push({
                    frameId: frame.frameId,
                    documentId: frame.documentId,
                    url: frame.url,
                    error: error instanceof Error ? error.message : String(error),
                })
            }
        })
    )
    assertActionActive(context)
    const token = crypto.randomUUID()
    const pendingProbe: PendingDomFrameProbe = {
        tabId,
        frameIdsByIndex: new Map(),
        childDocuments: verifiedFrameDocuments,
    }
    pendingDomFrameProbes.set(token, pendingProbe)

    const target = { tabId, documentIds: [parentFrame.documentId] }
    const stopProbe = (remove: boolean) =>
        chrome.scripting.executeScript({
            target,
            injectImmediately: true,
            func: function stopDomFrameProbe(probeToken: string, remove: boolean) {
                const probes = globalThis.__mcpDomFrameProbes
                probes?.get(probeToken)?.cancel()
                if (remove) {
                    probes?.delete(probeToken)
                    if (probes?.size === 0) {
                        delete globalThis.__mcpDomFrameProbes
                    }
                }
            },
            args: [token, remove],
        })
    let start: Promise<chrome.scripting.InjectionResult[]> | undefined
    try {
        const setup = await waitForAction(
            chrome.scripting.executeScript({ target, injectImmediately: true, func: installDomHelpers }),
            context
        )
        if (!setup[0] || (setup[0] as { error?: unknown }).error) {
            throw new ExpectedOperationError('无法准备 frame DOM 查询，未读取子页面')
        }
        assertActionActive(context)
        start = chrome.scripting.executeScript({
            target,
            injectImmediately: true,
            func: function startDomFrameProbe(
                probeToken: string,
                requestedSelection: string | number | null,
                url?: string | null,
                includeClip = false
            ) {
                const cancellations: Array<() => void> = []
                const result = (async (): Promise<DomFrameProbeResult> => {
                    if (typeof url === 'string' && location.href !== url) {
                        throw new Error('页面 URL 已变化，未读取')
                    }
                    const iframes = globalThis.__mcpDomHelpers!.query({
                        selector: 'iframe, frame',
                    }) as HTMLIFrameElement[]
                    let selectedIndex: number | null = null
                    let selectionStatus: DomFrameSelectionStatus = 'not-requested'
                    let selectionError: string | undefined

                    if (typeof requestedSelection === 'number') {
                        if (requestedSelection < 0 || requestedSelection >= iframes.length) {
                            selectionStatus = 'out-of-range'
                        } else {
                            selectedIndex = requestedSelection
                            selectionStatus = 'found'
                        }
                    } else if (typeof requestedSelection === 'string') {
                        try {
                            const selected = globalThis.__mcpDomHelpers!.query({ selector: requestedSelection })[0]
                            if (!selected) {
                                selectionStatus = 'not-found'
                            } else if (!selected.matches('iframe, frame')) {
                                selectionStatus = 'not-frame'
                            } else {
                                selectedIndex = iframes.indexOf(selected as HTMLIFrameElement)
                                selectionStatus = selectedIndex >= 0 ? 'found' : 'not-found'
                            }
                        } catch (error) {
                            selectionStatus = 'invalid-selector'
                            selectionError = (error instanceof Error ? error.message : String(error)).slice(0, 300)
                        }
                    }

                    const acknowledged = await Promise.all(
                        iframes.map(
                            (frame, index) =>
                                new Promise<boolean>((resolve) => {
                                    const child = frame.contentWindow
                                    if (!child) {
                                        resolve(false)
                                        return
                                    }

                                    let settled = false
                                    const finish = (value: boolean) => {
                                        if (settled) {
                                            return
                                        }
                                        settled = true
                                        window.removeEventListener('message', onMessage)
                                        resolve(value)
                                    }
                                    const onMessage = (event: MessageEvent) => {
                                        const data = event.data as {
                                            type?: string
                                            token?: string
                                            index?: number
                                        } | null
                                        if (
                                            event.source === child &&
                                            data?.type === 'mcp-frame-probe-ack-v2' &&
                                            data.token === probeToken &&
                                            data.index === index
                                        ) {
                                            finish(true)
                                        }
                                    }
                                    cancellations.push(() => finish(false))
                                    window.addEventListener('message', onMessage)
                                    child.postMessage({ type: 'mcp-frame-probe-v2', token: probeToken, index }, '*')
                                })
                        )
                    )

                    if (typeof url === 'string' && location.href !== url) {
                        throw new Error('页面 URL 已变化，未读取')
                    }
                    const parentOf = (node: Element): Element | null =>
                        node.assignedSlot ?? node.parentElement ?? (node.getRootNode() as ShadowRoot).host ?? null
                    const visibleClip = (frame: HTMLIFrameElement, content: DomFrameSnapshotFrame['rect']) => {
                        let left = Math.max(0, content.x)
                        let top = Math.max(0, content.y)
                        let right = Math.min(window.innerWidth, content.x + content.width)
                        let bottom = Math.min(window.innerHeight, content.y + content.height)
                        const hidden = { x: left, y: top, width: 0, height: 0 }
                        const clips = (overflow: string) => /^(?:hidden|clip|scroll|auto)$/.test(overflow)
                        const positioned = (position: string) => position === 'absolute' || position === 'fixed'
                        const transformHint = /^(?:transform|translate|rotate|scale|perspective|contain|offset-path)$/
                        const isSet = (value: string) => !!value && value !== 'none'
                        const style = getComputedStyle(frame)
                        if (style.visibility !== 'visible' || frame.getClientRects().length === 0) {
                            return hidden
                        }
                        const root = document.documentElement
                        const body = document.body
                        let escaping = positioned(style.position) ? style.position : null
                        for (let node: Element | null = frame; node; node = parentOf(node)) {
                            const current = node === frame ? style : getComputedStyle(node)
                            if (current.display === 'none') {
                                return hidden
                            }
                            if (current.display === 'contents') {
                                continue
                            }
                            if (current.opacity === '0' || current.contentVisibility === 'hidden') {
                                return hidden
                            }
                            // 旧页面仍可用 CSS clip 裁剪定位元素。
                            // noinspection JSDeprecatedSymbols
                            const legacyClip = current.clip
                            if (
                                isSet(current.clipPath) ||
                                isSet(current.maskImage) ||
                                (positioned(current.position) && isSet(legacyClip) && legacyClip !== 'auto') ||
                                isSet(current.perspective) ||
                                current.transformStyle === 'preserve-3d'
                            ) {
                                return null
                            }
                            const paint =
                                /\b(?:paint|content|strict)\b/.test(current.contain) ||
                                current.contentVisibility === 'auto'
                            const inline = /^(?:inline(?: flow)?|ruby)$/.test(current.display)
                            if (node !== frame && escaping) {
                                const willChange = (current.willChange ?? '')
                                    .split(',')
                                    .map((value) => value.trim().replace(/^-webkit-/, ''))
                                const containingBlock =
                                    (escaping === 'absolute' && current.position !== 'static') ||
                                    isSet(current.filter) ||
                                    isSet(current.backdropFilter) ||
                                    willChange.some((value) => value === 'filter' || value === 'backdrop-filter') ||
                                    (!inline &&
                                        (paint ||
                                            /\blayout\b/.test(current.contain) ||
                                            [
                                                current.transform,
                                                current.translate,
                                                current.rotate,
                                                current.scale,
                                                current.offsetPath,
                                            ].some(isSet) ||
                                            willChange.some((value) => transformHint.test(value))))
                                if (!containingBlock) {
                                    continue
                                }
                                escaping = null
                            }
                            const rootStyle = node === body && root ? getComputedStyle(root) : undefined
                            const viewportOverflow =
                                node === root ||
                                Boolean(
                                    rootStyle &&
                                    root?.localName === 'html' &&
                                    node.parentElement === root &&
                                    rootStyle.overflowX === 'visible' &&
                                    rootStyle.overflowY === 'visible' &&
                                    !isSet(rootStyle.contain) &&
                                    !isSet(current.contain) &&
                                    !['auto', 'hidden'].includes(rootStyle.contentVisibility) &&
                                    !paint
                                )
                            const clipX = !inline && (paint || (!viewportOverflow && clips(current.overflowX)))
                            const clipY = !inline && (paint || (!viewportOverflow && clips(current.overflowY)))
                            if (
                                (node === frame || clipX || clipY) &&
                                current.borderRadius.split(/[\s/]+/).some((part) => Number.parseFloat(part) !== 0)
                            ) {
                                return null
                            }
                            if (node !== frame && (clipX || clipY)) {
                                if (
                                    node.getClientRects().length !== 1 ||
                                    /^(?:table(?:-|$)|ruby-)/.test(current.display) ||
                                    ((paint || current.overflowX === 'clip' || current.overflowY === 'clip') &&
                                        current.overflowClipMargin &&
                                        !/^(?:padding-box(?: 0px)?|0px)$/.test(current.overflowClipMargin))
                                ) {
                                    return null
                                }
                                const rect = node.getBoundingClientRect()
                                if (clipX) {
                                    left = Math.max(left, rect.x + node.clientLeft)
                                    right = Math.min(right, rect.x + node.clientLeft + node.clientWidth)
                                }
                                if (clipY) {
                                    top = Math.max(top, rect.y + node.clientTop)
                                    bottom = Math.min(bottom, rect.y + node.clientTop + node.clientHeight)
                                }
                            }
                            if (positioned(current.position)) {
                                escaping = current.position
                            }
                        }
                        return { x: left, y: top, width: Math.max(0, right - left), height: Math.max(0, bottom - top) }
                    }
                    return {
                        parent: {
                            title: document.title || null,
                            rect: { x: 0, y: 0, width: window.innerWidth, height: window.innerHeight },
                        },
                        frames: iframes.map((frame, index) => {
                            const rect = frame.getBoundingClientRect()
                            const style = getComputedStyle(frame)
                            const paddingLeft = Number.parseFloat(style.paddingLeft) || 0
                            const paddingTop = Number.parseFloat(style.paddingTop) || 0
                            const contentOffset = {
                                x: rect.x + frame.clientLeft + paddingLeft,
                                y: rect.y + frame.clientTop + paddingTop,
                            }
                            const content = {
                                ...contentOffset,
                                width: Math.max(
                                    0,
                                    frame.clientWidth - paddingLeft - (Number.parseFloat(style.paddingRight) || 0)
                                ),
                                height: Math.max(
                                    0,
                                    frame.clientHeight - paddingTop - (Number.parseFloat(style.paddingBottom) || 0)
                                ),
                            }
                            return {
                                index,
                                acknowledged: acknowledged[index],
                                url: frame.src || '',
                                title: frame.title || null,
                                name: frame.name || null,
                                selector: frame.id
                                    ? `#${CSS.escape(frame.id)}`
                                    : `${frame.tagName.toLowerCase()}:nth-of-type(${index + 1})`,
                                rect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
                                ...(includeClip ? { visibleClip: visibleClip(frame, content) } : {}),
                                zoom: (() => {
                                    const current = (frame as Element & { currentCSSZoom?: number }).currentCSSZoom
                                    if (current !== undefined) {
                                        return current
                                    }
                                    let zoom = 1
                                    for (let node: Element | null = frame; node; node = parentOf(node)) {
                                        zoom *= Number.parseFloat(window.getComputedStyle(node).zoom) || 1
                                    }
                                    return zoom
                                })(),
                                translationOnly: (() => {
                                    for (let node: Element | null = frame; node; node = parentOf(node)) {
                                        const style = getComputedStyle(node)
                                        const matrix = new DOMMatrix(
                                            style.transform === 'none' ? undefined : style.transform
                                        )
                                        if (
                                            !matrix.is2D ||
                                            Math.abs(matrix.a - 1) > 1e-12 ||
                                            Math.abs(matrix.d - 1) > 1e-12 ||
                                            Math.abs(matrix.b) > 1e-12 ||
                                            Math.abs(matrix.c) > 1e-12 ||
                                            (style.rotate &&
                                                style.rotate !== 'none' &&
                                                Number.parseFloat(style.rotate) !== 0) ||
                                            (style.scale &&
                                                style.scale !== 'none' &&
                                                style.scale.split(/\s+/).some((value) => Number(value) !== 1)) ||
                                            (style.offsetPath &&
                                                style.offsetPath !== 'none' &&
                                                (Number.parseFloat(style.offsetRotate) !== 0 ||
                                                    /\b(?:auto|reverse)\b/.test(style.offsetRotate))) ||
                                            (Number.parseFloat(style.zoom) || 1) !== 1
                                        ) {
                                            return false
                                        }
                                    }
                                    return true
                                })(),
                                contentOffset,
                            }
                        }),
                        selectedIndex,
                        selectionStatus,
                        selectionError,
                    }
                })()
                void result.catch((error) => console.debug('[MCP] Frame DOM probe failed', error))
                const probes = (globalThis.__mcpDomFrameProbes ??= new Map())
                probes.set(probeToken, { result, cancel: () => cancellations.forEach((cancel) => cancel()) })
                return true
            },
            args: includeVisibleClip
                ? [token, selection ?? null, documentId && expectedUrl !== undefined ? expectedUrl : null, true]
                : documentId && expectedUrl !== undefined
                  ? [token, selection ?? null, expectedUrl]
                  : [token, selection ?? null],
        })
        const started = await waitForAction(start, context)
        if (started[0]?.result !== true) {
            throw new ExpectedOperationError(`无法启动 parent frame ${parentFrameId} 的 iframe 探测`)
        }
        assertActionActive(context)
        const parentResults = await waitForFrameProbe(
            chrome.scripting.executeScript({
                target,
                injectImmediately: true,
                func: async function awaitDomFrameProbe(probeToken: string) {
                    const probe = globalThis.__mcpDomFrameProbes?.get(probeToken)
                    if (!probe) {
                        throw new Error('Frame probe is unavailable')
                    }
                    return await probe.result
                },
                args: [token],
            }),
            () => stopProbe(false),
            context
        )

        const parentResult = parentResults[0]?.result as DomFrameProbeResult | undefined
        if (!parentResult) {
            throw new ExpectedOperationError(`无法读取 parent frame ${parentFrameId} 的 iframe DOM`)
        }

        return {
            parent: parentResult.parent,
            frames: parentResult.frames.map(({ acknowledged, ...frame }) => {
                const candidateFrameIds = acknowledged ? (pendingProbe.frameIdsByIndex.get(frame.index) ?? []) : []
                const documentId = candidateFrameIds.length === 1 && verifiedFrameDocuments.get(candidateFrameIds[0]!)
                return {
                    ...frame,
                    ...(documentId ? { documentId } : {}),
                    frameId: documentId ? candidateFrameIds[0]! : null,
                    candidateFrameIds: candidateFrameIds.slice(0, 10),
                }
            }),
            ...(unavailableFrames.length
                ? { unavailableFrames: unavailableFrames.sort((a, b) => a.frameId - b.frameId) }
                : {}),
            selectedIndex: parentResult.selectedIndex,
            selectionStatus: parentResult.selectionStatus,
            ...(parentResult.selectionError ? { selectionError: parentResult.selectionError } : {}),
        }
    } finally {
        pendingDomFrameProbes.delete(token)
        if (start) {
            // The probe entry may have been installed after the request stopped waiting for Chrome.
            const remove = () => stopProbe(true)
            await finishFrameProbeCleanup(start.then(remove, remove), context)
        }
    }
}

interface CdpFrameIdentity {
    frame: chrome.webNavigation.GetAllFrameResultDetails
    cdpFrameId: string
    ownerTarget: chrome.debugger.DebuggerSession
    queryTarget: chrome.debugger.DebuggerSession
}

export async function resolveCdpFramePath(
    tabId: number,
    selected: chrome.webNavigation.GetAllFrameResultDetails,
    targets: chrome.debugger.DebuggerSession[],
    context: ActionContext
): Promise<CdpFrameIdentity[]> {
    const frames = await waitForAction(chrome.webNavigation.getAllFrames({ tabId }), context)
    const path = [selected]
    while (path[0]!.frameId !== 0) {
        const parent = frames?.find((frame) => frame.frameId === path[0]!.parentFrameId)
        if (!parent?.documentId || path.some((frame) => frame.frameId === parent.frameId)) {
            throw new ExpectedOperationError('FRAME_IDENTITY_CHANGED: frame parent document is unavailable', false)
        }
        path.unshift(parent)
    }
    type FrameTree = { frame: { id: string; parentId?: string }; childFrames?: FrameTree[] }
    const trees: Array<{ target: chrome.debugger.DebuggerSession; tree: FrameTree }> = []
    const parents = new Map<string, string>()
    const collect = (tree: FrameTree, parent?: string) => {
        const parentId = tree.frame.parentId ?? parent
        if (parentId) {
            parents.set(tree.frame.id, parentId)
        }
        for (const child of tree.childFrames ?? []) {
            collect(child, tree.frame.id)
        }
    }
    for (const target of targets) {
        assertActionActive(context)
        const result = (await waitForAction(chrome.debugger.sendCommand(target, 'Page.getFrameTree'), context)) as {
            frameTree: FrameTree
        }
        trees.push({ target, tree: result.frameTree })
        collect(result.frameTree)
    }
    let target = targets[0]!
    let parentId = trees[0]!.tree.frame.id
    const result: CdpFrameIdentity[] = [
        { frame: path[0]!, cdpFrameId: parentId, ownerTarget: target, queryTarget: target },
    ]
    for (const frame of path.slice(1)) {
        assertActionActive(context)
        const candidates = [...parents].filter(([, parent]) => parent === parentId).map(([id]) => id)
        const matches: string[] = []
        for (const candidate of candidates) {
            if (
                (await probeCdpFrameOwner(tabId, frame.documentId!, candidate, target.sessionId, context)) ===
                frame.frameId
            ) {
                matches.push(candidate)
            }
        }
        if (matches.length !== 1) {
            throw new ExpectedOperationError(
                JSON.stringify({
                    error: {
                        code: candidates.length > 1 ? 'FRAME_AMBIGUOUS' : 'FRAME_IDENTITY_CHANGED',
                        message: 'Cannot verify one native frame owner',
                        context: {
                            tabId,
                            extensionFrameId: frame.frameId,
                            actionExecuted: false,
                            candidateCount: candidates.length,
                        },
                    },
                }),
                false
            )
        }
        const cdpFrameId = matches[0]!
        const queryTarget = trees.find((tree) => tree.tree.frame.id === cdpFrameId)?.target ?? target
        result.push({ frame, cdpFrameId, ownerTarget: target, queryTarget })
        target = queryTarget
        parentId = cdpFrameId
    }
    return result
}

export async function getFrameWheelZoom(
    tabId: number,
    frameId: number,
    documentId: string | undefined,
    context: ActionContext
): Promise<number> {
    const frames = await waitForAction(chrome.webNavigation.getAllFrames({ tabId }), context)
    const path: chrome.webNavigation.GetAllFrameResultDetails[] = []
    let current = frames?.find((frame) => frame.frameId === frameId)
    if (!current?.documentId || (documentId && current.documentId !== documentId)) {
        throw new Error('Wheel frame identity changed before zoom lookup')
    }
    let zoom = 1
    while (current.parentFrameId >= 0) {
        assertActionActive(context)
        if (path.some((frame) => frame.frameId === current!.frameId)) {
            throw new Error('Wheel frame parent identity is cyclic')
        }
        path.push(current)
        const parent = frames?.find((frame) => frame.frameId === current!.parentFrameId)
        if (!parent?.documentId) {
            throw new Error('Wheel parent document is unavailable')
        }
        const snapshot = await getDomFrameSnapshot(
            tabId,
            parent.frameId,
            undefined,
            parent.documentId,
            parent.url,
            context
        )
        const owners = snapshot.frames.filter((owner) => owner.frameId === current!.frameId)
        if (owners.length !== 1 || !Number.isFinite(owners[0]!.zoom) || owners[0]!.zoom <= 0) {
            throw new Error('Wheel frame zoom owner is unavailable')
        }
        zoom *= owners[0]!.zoom
        current = parent
    }
    path.push(current)
    for (const expected of path) {
        const actual = await waitForAction(chrome.webNavigation.getFrame({ tabId, frameId: expected.frameId }), context)
        if (!actual || actual.documentId !== expected.documentId || actual.parentFrameId !== expected.parentFrameId) {
            throw new Error('Wheel frame identity changed during zoom lookup')
        }
    }
    return zoom
}

/**
 * 递归计算 iframe 在页面坐标系中的偏移量
 *
 * 对于嵌套 iframe，递归累加各层偏移，clientLeft/clientTop 补偿 iframe border
 */
export async function getFrameOffset(
    tabId: number,
    frameId: number,
    context?: ActionContext
): Promise<{ x: number; y: number } | null> {
    assertActionActive(context)
    const allFrames = await waitForAction(chrome.webNavigation.getAllFrames({ tabId }), context)
    const targetFrame = allFrames?.find((frame) => frame.frameId === frameId)
    if (!targetFrame || targetFrame.parentFrameId === -1) {
        return null
    }

    const tab = await waitForAction(getExistingTab(tabId), context)
    if (isRestrictedUrl(tab.url)) {
        return null
    }

    let parentOffset = { x: 0, y: 0 }
    if (targetFrame.parentFrameId !== 0) {
        const resolvedParentOffset = await getFrameOffset(tabId, targetFrame.parentFrameId, context)
        if (!resolvedParentOffset) {
            return null
        }
        parentOffset = resolvedParentOffset
    }

    const snapshot = await getDomFrameSnapshot(
        tabId,
        targetFrame.parentFrameId,
        undefined,
        undefined,
        undefined,
        context
    )
    const mappedFrame = snapshot.frames.find((frame) => frame.frameId === frameId)
    if (!mappedFrame) {
        return null
    }
    // noinspection PointlessBooleanExpressionJS -- reject explicitly non-translation geometry
    if (mappedFrame.translationOnly === false) {
        throw new ExpectedOperationError(
            JSON.stringify({
                error: {
                    code: 'FRAME_GEOMETRY_UNAVAILABLE',
                    message:
                        'Frame offset requires translation-only geometry; ' +
                        'scaled or rotated frames cannot use pointer calibration',
                    context: { tabId, frameId, actionExecuted: false, actionStatus: 'not_started' },
                },
            }),
            false
        )
    }

    return {
        x: parentOffset.x + mappedFrame.contentOffset.x,
        y: parentOffset.y + mappedFrame.contentOffset.y,
    }
}
