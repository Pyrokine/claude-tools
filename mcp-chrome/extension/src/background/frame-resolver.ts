import { type CdpResultObject, isKnownNonSerializableRemoteObject } from '../../../src/core/types.js'
import { ExpectedOperationError, wrapDebuggerError } from '../types/expected-errors'
import {
    EvaluateInFrameSchema,
    FrameVisibleClipSchema,
    GetAllFramesSchema,
    PrepareFrameEvaluationSchema,
    ResolveFrameSchema,
} from '../types/schemas'
import {
    type ActionContext,
    assertActionActive,
    assertActionPage,
    assertManagedTab,
    assertReadableTab,
    assertScriptable,
    type DomFrameSnapshot,
    getDomFrameSnapshot,
    getTargetTabId,
    probeCdpFrameOwner,
    readActionGrantDocumentId,
    resolveCdpFramePath,
    waitForAction,
} from './action-utils.js'
import type { DebuggerManager } from './debugger-manager.js'

export class FrameResolver {
    constructor(private debuggerManager: DebuggerManager) {}

    async resolveFrame(
        params: unknown,
        context: ActionContext
    ): Promise<{ frameId: number; offset: { x: number; y: number } | null; frameContext?: Record<string, unknown> }> {
        const p = ResolveFrameSchema.parse(params)
        const tabId = await waitForAction(getTargetTabId(p.tabId), context)
        const readable = await assertReadableTab(tabId, context, 'resolve_frame')
        await waitForAction(assertScriptable(tabId), context)
        const root = await this.getExtensionFrameIdentity(tabId, 0, context)
        if (readable.documentId && readable.documentId !== root.documentId) {
            throw new ExpectedOperationError('resolve_frame 授权文档已变化，未读取')
        }
        const selections = Array.isArray(p.frame) ? p.frame : [p.frame]
        let offset: { x: number; y: number } | null = { x: 0, y: 0 }
        const path: Array<Record<string, unknown>> = []
        let identity = root
        for (const selection of selections) {
            assertActionActive(context)
            const parent = identity
            const parentFrameId = parent.frameId
            const snapshot = await getDomFrameSnapshot(
                tabId,
                parentFrameId,
                selection,
                parent.documentId,
                parent.url,
                context
            )
            const currentRoot = await this.getExtensionFrameIdentity(tabId, 0, context)
            if (
                currentRoot.documentId !== root.documentId ||
                (readable.documentId && (await readActionGrantDocumentId(tabId, context)) !== readable.documentId)
            ) {
                throw new ExpectedOperationError('resolve_frame 页面或授权已变化，未读取')
            }
            if (snapshot.selectionStatus !== 'found' || snapshot.selectedIndex === null) {
                throw this.frameEvaluationError(
                    snapshot.selectionStatus === 'invalid-selector'
                        ? 'INVALID_FRAME_SELECTOR'
                        : snapshot.selectionStatus === 'not-frame'
                          ? 'FRAME_NOT_IFRAME'
                          : 'FRAME_NOT_FOUND',
                    'iframe not found: ' + String(selection) + ' (' + snapshot.selectionStatus + ')',
                    {
                        tabId,
                        phase: 'frame_resolution',
                        selection,
                        path,
                        selectionStatus: snapshot.selectionStatus,
                        domFrameCount: snapshot.frames.length,
                    }
                )
            }
            const selected = snapshot.frames.find((frame) => frame.index === snapshot.selectedIndex)
            if (!selected || selected.frameId === null) {
                throw this.frameEvaluationError(
                    'FRAME_IDENTITY_UNAVAILABLE',
                    'Cannot map selected DOM iframe to one Chrome frameId',
                    { tabId, selection, path, candidateFrameIds: selected?.candidateFrameIds ?? [] }
                )
            }
            identity = await this.getExtensionFrameIdentity(tabId, selected.frameId, context)
            const currentParent = await this.getExtensionFrameIdentity(tabId, parentFrameId, context)
            if (
                identity.documentId !== selected.documentId ||
                identity.parentFrameId !== parentFrameId ||
                currentParent.documentId !== parent.documentId ||
                (identity.parentDocumentId && identity.parentDocumentId !== parent.documentId)
            ) {
                throw this.frameEvaluationError(
                    'FRAME_IDENTITY_CHANGED',
                    'Frame parent document changed during resolution',
                    { tabId, path, selection, actionExecuted: false }
                )
            }
            offset =
                offset && selected.translationOnly
                    ? { x: offset.x + selected.contentOffset.x, y: offset.y + selected.contentOffset.y }
                    : null
            path.push({ selection, domIndex: selected.index, ...this.frameIdentitySummary(identity) })
        }
        return {
            frameId: identity.frameId,
            offset,
            frameContext: {
                tabId,
                rootDocumentId: root.documentId ?? null,
                ...this.frameIdentitySummary(identity),
                domIndex: path.at(-1)?.domIndex,
                path,
            },
        }
    }

    async frameVisibleClip(
        params: unknown,
        context: ActionContext
    ): Promise<{
        visibleClip: { x: number; y: number; width: number; height: number }
        offset: { x: number; y: number }
    }> {
        const p = FrameVisibleClipSchema.parse(params)
        const unavailable = () =>
            this.frameEvaluationError('FRAME_GEOMETRY_UNAVAILABLE', '无法确认 iframe 可见区域或文档身份', {
                tabId: p.tabId,
                frameId: p.frameId,
                actionExecuted: false,
                actionStatus: 'not_started',
                retryable: false,
            })
        const readable = await assertReadableTab(p.tabId, context, 'frame_visible_clip')
        await waitForAction(assertScriptable(p.tabId), context)
        if (readable.documentId && readable.documentId !== p.frameContext.rootDocumentId) {
            throw unavailable()
        }
        const path = p.frameContext.path
        const target = path.at(-1)
        if (target?.extensionFrameId !== p.frameId || target.documentId !== p.documentId) {
            throw unavailable()
        }
        const verify = async () => {
            assertActionActive(context)
            const frames = await waitForAction(chrome.webNavigation.getAllFrames({ tabId: p.tabId }), context)
            let parent = frames?.find((frame) => frame.frameId === 0)
            if (parent?.documentId !== p.frameContext.rootDocumentId) {
                throw unavailable()
            }
            for (const step of path) {
                const child = frames?.find((frame) => frame.frameId === step.extensionFrameId)
                if (
                    !child ||
                    child.documentId !== step.documentId ||
                    child.parentFrameId !== parent.frameId ||
                    step.parentFrameId !== parent.frameId ||
                    (child.parentDocumentId ?? null) !== step.parentDocumentId ||
                    (child.parentDocumentId && child.parentDocumentId !== parent.documentId)
                ) {
                    throw unavailable()
                }
                parent = child
            }
            if (readable.documentId && (await readActionGrantDocumentId(p.tabId, context)) !== readable.documentId) {
                throw unavailable()
            }
            assertActionActive(context)
        }
        try {
            await verify()
            let parentFrameId = 0
            let parentDocumentId = p.frameContext.rootDocumentId
            let offsetX = 0
            let offsetY = 0
            let clip: { x: number; y: number; width: number; height: number } | undefined
            for (const step of path) {
                const snapshot = await getDomFrameSnapshot(
                    p.tabId,
                    parentFrameId,
                    undefined,
                    parentDocumentId,
                    undefined,
                    context,
                    true
                )
                const matches = snapshot.frames.filter((frame) => frame.frameId === step.extensionFrameId)
                const frame = matches[0]
                if (
                    matches.length !== 1 ||
                    !frame?.translationOnly ||
                    frame.documentId !== step.documentId ||
                    !frame.visibleClip ||
                    ![
                        frame.visibleClip.x,
                        frame.visibleClip.y,
                        frame.visibleClip.width,
                        frame.visibleClip.height,
                        frame.contentOffset.x,
                        frame.contentOffset.y,
                    ].every(Number.isFinite)
                ) {
                    throw unavailable()
                }
                const current = {
                    ...frame.visibleClip,
                    x: frame.visibleClip.x + offsetX,
                    y: frame.visibleClip.y + offsetY,
                }
                if (clip) {
                    const left = Math.max(clip.x, current.x)
                    const top = Math.max(clip.y, current.y)
                    clip = {
                        x: left,
                        y: top,
                        width: Math.max(0, Math.min(clip.x + clip.width, current.x + current.width) - left),
                        height: Math.max(0, Math.min(clip.y + clip.height, current.y + current.height) - top),
                    }
                } else {
                    clip = current
                }
                offsetX += frame.contentOffset.x
                offsetY += frame.contentOffset.y
                parentFrameId = step.extensionFrameId
                parentDocumentId = step.documentId
            }
            await verify()
            if (!clip) {
                throw unavailable()
            }
            return { visibleClip: clip, offset: { x: offsetX, y: offsetY } }
        } catch (error) {
            assertActionActive(context)
            if (error instanceof ExpectedOperationError && error.message.includes('FRAME_GEOMETRY_UNAVAILABLE')) {
                throw error
            }
            throw unavailable()
        }
    }

    async getAllFrames(
        params: unknown,
        context: ActionContext
    ): Promise<{
        frames: Array<{
            index: number
            frameId: number
            parentFrameId: number | null
            url: string
            title: string | null
            name: string | null
            selector: string | null
            rect: { x: number; y: number; width: number; height: number } | null
            unavailableReason?: string
        }>
        unavailableFrames?: DomFrameSnapshot['unavailableFrames']
    }> {
        const p = GetAllFramesSchema.parse(params) ?? {}
        const tabId = await waitForAction(getTargetTabId(p.tabId), context)
        const readable = await assertReadableTab(tabId, context, 'get_all_frames')
        await waitForAction(assertScriptable(tabId), context)

        const frames = await waitForAction(chrome.webNavigation.getAllFrames({ tabId }), context)
        if (!frames) {
            throw new Error('Failed to get frames')
        }

        const snapshot = await getDomFrameSnapshot(tabId, 0, undefined, readable.documentId, readable.tab.url, context)
        if (readable.documentId && (await readActionGrantDocumentId(tabId, context)) !== readable.documentId) {
            throw new ExpectedOperationError('get_all_frames 页面已变化，未读取')
        }
        const domFramesByFrameId = new Map(
            snapshot.frames
                .filter((frame): frame is typeof frame & { frameId: number } => frame.frameId !== null)
                .map((frame) => [frame.frameId, frame] as const)
        )
        const unavailableFrames = new Map(snapshot.unavailableFrames?.map((frame) => [frame.frameId, frame.error]))

        return {
            ...(snapshot.unavailableFrames ? { unavailableFrames: snapshot.unavailableFrames } : {}),
            frames: frames.map((frame, index) => {
                const isMainFrame = frame.frameId === 0
                const dom = isMainFrame ? undefined : domFramesByFrameId.get(frame.frameId)
                return {
                    index,
                    frameId: frame.frameId,
                    parentFrameId: isMainFrame ? null : frame.parentFrameId,
                    url: frame.url,
                    title: isMainFrame ? snapshot.parent.title : (dom?.title ?? null),
                    name: isMainFrame ? null : (dom?.name ?? null),
                    selector: isMainFrame ? null : (dom?.selector ?? null),
                    rect: isMainFrame ? snapshot.parent.rect : (dom?.rect ?? null),
                    ...(unavailableFrames.has(frame.frameId)
                        ? { unavailableReason: unavailableFrames.get(frame.frameId) }
                        : {}),
                }
            }),
        }
    }

    async prepareFrameEvaluation(params: unknown, context: ActionContext): Promise<unknown> {
        const p = PrepareFrameEvaluationSchema.parse(params)
        return this.evaluateInFrame({ ...p, expression: 'void 0', prepareOnly: true }, context)
    }

    /**
     * 在指定 iframe 中以 precise 模式执行 JS
     *
     * 通过 Runtime.enable 获取 iframe 的执行上下文 ID，
     * 然后用 Runtime.evaluate + contextId 在 iframe 主世界中执行代码，绕过 CSP
     */
    async evaluateInFrame(params: unknown, context: ActionContext): Promise<unknown> {
        let tabId: number | undefined
        let method: string | undefined
        try {
            const p = EvaluateInFrameSchema.parse(params)
            const options = params as { returnByValue?: boolean; awaitPromise?: boolean; prepareOnly?: boolean }
            tabId = p.tabId
            tabId = await this.getManagedScriptableTabId(tabId, context, 'evaluate_in_frame')
            await this.debuggerManager.ensureAttached(tabId, context)
            const startedAt = Date.now()
            assertActionActive(context)
            const originalFrame = await this.getExtensionFrameIdentity(tabId, p.frameId, context)
            let retryAttempted = false
            let preDispatchRecovery = false
            let retryReason: string | undefined
            const maxAttempts = p.staleContextRetry === 'readOnly' ? 2 : 1

            for (let attempt = 0; attempt < maxAttempts; attempt++) {
                assertActionActive(context)
                const remaining = p.timeout === undefined ? undefined : p.timeout - (Date.now() - startedAt)
                if (remaining !== undefined && remaining <= 0) {
                    throw this.frameEvaluationError(
                        'FRAME_EVALUATION_TIMEOUT',
                        'Frame evaluation timed out before resolution',
                        {
                            tabId,
                            extensionFrameId: p.frameId,
                            timeout: p.timeout,
                            retryAttempted,
                            retryReason,
                        }
                    )
                }
                let identity = originalFrame
                const prepared = attempt === 0 ? p.preparedContext : undefined
                let resolved: { cdpFrameId: string; querySessionId?: string; ownerSessionId?: string }
                try {
                    identity = await this.getExtensionFrameIdentity(tabId, p.frameId, context)
                    if (prepared) {
                        if (
                            prepared.tabId !== tabId ||
                            prepared.frameId !== identity.frameId ||
                            prepared.documentId !== identity.documentId ||
                            prepared.parentFrameId !== identity.parentFrameId ||
                            prepared.parentDocumentId !== identity.parentDocumentId ||
                            prepared.url !== identity.url
                        ) {
                            throw this.frameEvaluationError(
                                'FRAME_IDENTITY_CHANGED',
                                'Prepared frame document changed',
                                {
                                    tabId,
                                    actionExecuted: false,
                                    actionStatus: 'not_started',
                                    retryable: false,
                                }
                            )
                        }
                        resolved = prepared
                    } else {
                        const resolutionDeadline = startedAt + (p.timeout ?? 2000)
                        for (;;) {
                            if (
                                identity.parentFrameId !== originalFrame.parentFrameId ||
                                identity.frameId !== originalFrame.frameId ||
                                (preDispatchRecovery &&
                                    (identity.documentId !== originalFrame.documentId ||
                                        identity.parentDocumentId !== originalFrame.parentDocumentId ||
                                        identity.url !== originalFrame.url))
                            ) {
                                // noinspection ExceptionCaughtLocallyJS -- Report failure
                                throw this.frameEvaluationError(
                                    'FRAME_IDENTITY_CHANGED',
                                    'Frame identity changed before stale-context retry; refusing to guess target',
                                    {
                                        tabId,
                                        retryAttempted,
                                        retryReason,
                                        originalFrame: this.frameIdentitySummary(originalFrame),
                                        currentFrame: this.frameIdentitySummary(identity),
                                    }
                                )
                            }
                            try {
                                resolved = await this.resolveCdpFrame(tabId, identity, context)
                                break
                            } catch (error) {
                                const message = error instanceof Error ? error.message : String(error)
                                if (
                                    !retryAttempted ||
                                    message !== `No document with id ${identity.documentId} in tab with id ${tabId}`
                                ) {
                                    // noinspection ExceptionCaughtLocallyJS -- Report failure
                                    throw error
                                }
                                const remainingResolution = resolutionDeadline - Date.now()
                                if (remainingResolution <= 0) {
                                    // noinspection ExceptionCaughtLocallyJS -- Report failure
                                    throw new Error(
                                        'Frame document resolution timed out after stale execution context',
                                        {
                                            cause: error,
                                        }
                                    )
                                }
                                await new Promise((resolve) => setTimeout(resolve, Math.min(25, remainingResolution)))
                                identity = await this.getExtensionFrameIdentity(tabId, p.frameId, context)
                            }
                        }
                    }
                } catch (error) {
                    if (!retryAttempted) {
                        throw error
                    }
                    throw this.frameEvaluationError(
                        'FRAME_EVALUATION_FAILED',
                        (error instanceof Error ? error.message : String(error)).slice(0, 500),
                        {
                            tabId,
                            ...this.frameIdentitySummary(identity),
                            phase: 'retry_resolution',
                            retryAttempted,
                            retryReason,
                        }
                    )
                }
                const queryTarget = {
                    tabId,
                    ...(resolved.querySessionId ? { sessionId: resolved.querySessionId } : {}),
                }
                const readContexts = () =>
                    this.debuggerManager
                        .getExecutionContexts(queryTarget.tabId)
                        .filter((item) => item.sessionId === resolved.querySessionId)
                let contexts = readContexts()
                if (!prepared && (contexts.length === 0 || attempt > 0)) {
                    await chrome.debugger.sendCommand(queryTarget, 'Runtime.enable')
                    contexts = readContexts()
                }
                let targetCtx = contexts.find(
                    (item) =>
                        item.frameId === resolved.cdpFrameId &&
                        item.isDefault &&
                        (!prepared || item.id === prepared.executionContextId)
                )
                const deadline = p.timeout === undefined ? Date.now() + 2000 : startedAt + p.timeout
                while (!prepared && !targetCtx && Date.now() < deadline) {
                    assertActionActive(context)
                    await new Promise((resolve) =>
                        setTimeout(resolve, Math.min(100, Math.max(1, deadline - Date.now())))
                    )
                    contexts = readContexts()
                    targetCtx = contexts.find((item) => item.frameId === resolved.cdpFrameId && item.isDefault)
                }
                const recoverPreparedContext = () => {
                    if (!prepared || p.staleContextRetry !== 'readOnly') {
                        return false
                    }
                    retryAttempted = true
                    preDispatchRecovery = true
                    retryReason = 'Prepared execution context is unavailable before dispatch'
                    return true
                }
                if (!targetCtx && recoverPreparedContext()) {
                    continue
                }
                if (!targetCtx) {
                    throw this.frameEvaluationError('FRAME_CONTEXT_UNAVAILABLE', 'No execution context for frame', {
                        tabId,
                        ...this.frameIdentitySummary(identity),
                        cdpFrameId: resolved.cdpFrameId,
                        contextCount: contexts.length,
                        retryAttempted,
                        retryReason,
                        actionExecuted: retryAttempted,
                        actionStatus: retryAttempted ? 'unknown' : 'not_started',
                        retryable: false,
                    })
                }
                const owner =
                    prepared || identity.frameId === 0
                        ? identity.frameId
                        : identity.documentId
                          ? await probeCdpFrameOwner(
                                tabId,
                                identity.documentId,
                                resolved.cdpFrameId,
                                resolved.ownerSessionId,
                                context
                            )
                          : null
                await assertActionPage(context, tabId)
                const current = await this.getExtensionFrameIdentity(tabId, p.frameId, context)
                assertActionActive(context)
                if (
                    owner !== identity.frameId ||
                    current.documentId !== identity.documentId ||
                    current.url !== identity.url ||
                    current.parentFrameId !== identity.parentFrameId ||
                    current.parentDocumentId !== identity.parentDocumentId
                ) {
                    throw this.frameEvaluationError(
                        'FRAME_IDENTITY_CHANGED',
                        'Frame identity changed before dispatch',
                        {
                            tabId,
                            actionExecuted: retryAttempted,
                            actionStatus: retryAttempted ? 'unknown' : 'not_started',
                            retryable: false,
                            originalFrame: this.frameIdentitySummary(identity),
                            currentFrame: this.frameIdentitySummary(current),
                        }
                    )
                }
                const contextId = targetCtx.id
                const contextPresent = this.debuggerManager
                    .getExecutionContexts(tabId)
                    .some(
                        (item) =>
                            item.id === contextId &&
                            item.frameId === resolved.cdpFrameId &&
                            item.isDefault &&
                            item.sessionId === resolved.querySessionId
                    )
                if (!contextPresent) {
                    if (recoverPreparedContext()) {
                        continue
                    }
                    throw this.frameEvaluationError(
                        'FRAME_CONTEXT_UNAVAILABLE',
                        'Execution context disappeared before dispatch',
                        {
                            tabId,
                            ...this.frameIdentitySummary(identity),
                            cdpFrameId: resolved.cdpFrameId,
                            executionContextId: contextId,
                            retryAttempted,
                            retryReason,
                        }
                    )
                }
                // 请求期限和脚本期限可分别缺省，任一缺省时仍需使用另一个预算
                const evaluationDeadline =
                    p.timeout === undefined
                        ? context.deadline
                        : Math.min(context.deadline ?? Infinity, startedAt + p.timeout)
                const evaluationTimeout = evaluationDeadline === undefined ? undefined : evaluationDeadline - Date.now()
                if (evaluationTimeout !== undefined && evaluationTimeout <= 0) {
                    throw this.frameEvaluationError(
                        'FRAME_EVALUATION_TIMEOUT',
                        'Frame evaluation timed out before Runtime.evaluate',
                        {
                            tabId,
                            ...this.frameIdentitySummary(identity),
                            cdpFrameId: resolved.cdpFrameId,
                            executionContextId: targetCtx.id,
                            timeout: p.timeout,
                            retryAttempted,
                            retryReason,
                        }
                    )
                }
                assertActionActive(context)
                if (options.prepareOnly) {
                    return {
                        preparedContext: {
                            tabId,
                            frameId: identity.frameId,
                            documentId: identity.documentId,
                            parentFrameId: identity.parentFrameId,
                            parentDocumentId: identity.parentDocumentId,
                            url: identity.url,
                            cdpFrameId: resolved.cdpFrameId,
                            executionContextId: targetCtx.id,
                            querySessionId: resolved.querySessionId,
                        },
                    }
                }
                const budget = { signal: context.signal, deadline: evaluationDeadline }
                const objectGroup = options.returnByValue === false ? undefined : `mcp-evaluate-${crypto.randomUUID()}`
                const evaluate = async () => {
                    method = 'Runtime.evaluate'
                    const reply = await chrome.debugger.sendCommand(queryTarget, method, {
                        contextId,
                        expression: p.expression,
                        objectGroup,
                        returnByValue: false,
                        awaitPromise: options.awaitPromise ?? true,
                        ...(evaluationTimeout !== undefined ? { timeout: evaluationTimeout } : {}),
                    })
                    const remote = reply?.result as CdpResultObject | undefined
                    const exceptionDetails = reply?.exceptionDetails as { exception?: CdpResultObject } | undefined
                    if (!objectGroup || (!remote?.objectId && !exceptionDetails?.exception?.objectId)) {
                        return reply
                    }
                    try {
                        if (exceptionDetails || !remote?.objectId) {
                            return reply
                        }
                        // 直接按值读取会把 DOM 节点变成 {}，保留类型供 Server 报告输出错误
                        if (isKnownNonSerializableRemoteObject(remote)) {
                            const { type, subtype, className, description } = remote
                            return { result: { type, subtype, className, description } }
                        }
                        method = 'Runtime.callFunctionOn'
                        assertActionActive(budget)
                        return await waitForAction(
                            chrome.debugger.sendCommand(queryTarget, method, {
                                objectId: remote.objectId,
                                objectGroup,
                                functionDeclaration: 'function(){return this}',
                                returnByValue: true,
                                ...(evaluationDeadline !== undefined
                                    ? { timeout: Math.max(1, evaluationDeadline - Date.now()) }
                                    : {}),
                            }),
                            budget
                        )
                    } finally {
                        void chrome.debugger
                            .sendCommand(queryTarget, 'Runtime.releaseObjectGroup', { objectGroup })
                            .catch((error) => console.warn('[MCP] Frame evaluation result cleanup failed', error))
                    }
                }
                try {
                    const result = await waitForAction(evaluate(), budget)
                    return {
                        ...result,
                        retryAttempted,
                        retryReason,
                        staleContextRetry: p.staleContextRetry,
                        frameContext: {
                            tabId,
                            ...this.frameIdentitySummary(identity),
                            originalUrl: this.frameUrlSummary(originalFrame.url).url,
                            urlChanged: identity.url !== originalFrame.url,
                            cdpFrameId: resolved.cdpFrameId,
                            executionContextId: targetCtx.id,
                        },
                    }
                } catch (error) {
                    const nativeError = wrapDebuggerError(error, {
                        tabId,
                        method,
                        phase: 'command',
                        frameContext: {
                            tabId,
                            ...this.frameIdentitySummary(identity),
                            cdpFrameId: resolved.cdpFrameId,
                            executionContextId: targetCtx.id,
                        },
                    })
                    if (method !== 'Runtime.evaluate') {
                        throw nativeError
                    }
                    const message = error instanceof Error ? error.message : String(error)
                    const staleContext =
                        /context.*(?:destroyed|not found|invalid)|Cannot find context|Execution context/i.test(message)
                    if (!staleContext && nativeError !== error) {
                        throw nativeError
                    }
                    if (attempt > 0) {
                        throw this.frameEvaluationError('FRAME_EVALUATION_FAILED', message.slice(0, 500), {
                            tabId,
                            ...this.frameIdentitySummary(identity),
                            cdpFrameId: resolved.cdpFrameId,
                            executionContextId: targetCtx.id,
                            retryAttempted,
                            retryReason,
                        })
                    }
                    if (!staleContext) {
                        throw error
                    }
                    if (p.staleContextRetry !== 'readOnly') {
                        throw this.frameEvaluationError(
                            'FRAME_STALE_CONTEXT',
                            'Execution context became stale; script was not replayed because staleContextRetry is never',
                            {
                                tabId,
                                ...this.frameIdentitySummary(identity),
                                cdpFrameId: resolved.cdpFrameId,
                                executionContextId: targetCtx.id,
                                retryAttempted: false,
                                staleContextRetry: p.staleContextRetry,
                            }
                        )
                    }
                    retryAttempted = true
                    retryReason = message.slice(0, 500)
                    this.debuggerManager.invalidateExecutionContext(tabId, targetCtx.id, resolved.querySessionId)
                    if (p.timeout !== undefined && Date.now() - startedAt >= p.timeout) {
                        throw this.frameEvaluationError('FRAME_EVALUATION_TIMEOUT', message.slice(0, 500), {
                            tabId,
                            ...this.frameIdentitySummary(identity),
                            cdpFrameId: resolved.cdpFrameId,
                            executionContextId: targetCtx.id,
                            timeout: p.timeout,
                            retryAttempted,
                            retryReason,
                        })
                    }
                }
            }
            throw new Error('Stale execution context retry exhausted')
        } catch (error) {
            const wrapped =
                tabId === undefined
                    ? error instanceof Error
                        ? error
                        : new Error(String(error))
                    : wrapDebuggerError(error, { tabId, phase: 'command' })
            let detail: { error: { code: string; message: string; context?: Record<string, unknown> } } = {
                error: { code: 'FRAME_EVALUATION_FAILED', message: wrapped.message },
            }
            try {
                const parsed = JSON.parse(wrapped.message) as typeof detail
                if (parsed?.error && typeof parsed.error.code === 'string') {
                    detail = parsed
                }
            } catch {
                // 原生拒绝也可能直接返回未编码的消息
            }
            const dispatched = method !== undefined
            const serializationRejected = dispatched && detail.error.context?.reason === 'result_not_serializable'
            const outputFailure = method === 'Runtime.callFunctionOn' && !serializationRejected
            detail.error.context = {
                ...detail.error.context,
                actionExecuted: outputFailure || serializationRejected ? true : dispatched ? 'unknown' : false,
                actionStatus: outputFailure ? 'completed' : dispatched ? 'unknown' : 'not_started',
                failureStage: outputFailure ? 'output' : dispatched ? 'action' : 'context',
                retryable: false,
                nativeError: (error instanceof Error ? error.message : String(error)).slice(0, 1000),
            }
            const message = JSON.stringify(detail)
            throw !dispatched || wrapped instanceof ExpectedOperationError
                ? new ExpectedOperationError(message, dispatched ? undefined : false)
                : new Error(message, { cause: wrapped })
        }
    }

    private frameIdentitySummary(frame: chrome.webNavigation.GetAllFrameResultDetails): Record<string, unknown> {
        return {
            extensionFrameId: frame.frameId,
            parentFrameId: frame.parentFrameId,
            parentDocumentId: frame.parentDocumentId ?? null,
            documentId: frame.documentId ?? null,
            ...this.frameUrlSummary(frame.url),
        }
    }

    private frameUrlSummary(value: string): { url: string | null; urlStatus: 'filtered' | 'unavailable' } {
        try {
            const parsed = new URL(value)
            parsed.username = ''
            parsed.password = ''
            parsed.search = ''
            parsed.hash = ''
            const url =
                parsed.protocol === 'data:' || parsed.protocol === 'javascript:'
                    ? parsed.protocol
                    : parsed.href.slice(0, 500)
            return { url, urlStatus: 'filtered' }
        } catch {
            return { url: null, urlStatus: 'unavailable' }
        }
    }

    private frameEvaluationError(
        code: string,
        message: string,
        context: Record<string, unknown>
    ): ExpectedOperationError {
        return new ExpectedOperationError(
            JSON.stringify({
                error: {
                    code,
                    message,
                    suggestion: '请重新读取 frame 列表和页面状态；若 frame 候选不唯一，请改用唯一 URL 或 selector',
                    context,
                },
            }),
            context.actionExecuted === false ? false : undefined
        )
    }

    private async getExtensionFrameIdentity(
        tabId: number,
        frameId: number,
        context: ActionContext
    ): Promise<chrome.webNavigation.GetAllFrameResultDetails> {
        const frames = await waitForAction(chrome.webNavigation.getAllFrames({ tabId }), context)
        const frame = frames?.find((candidate) => candidate.frameId === frameId)
        if (!frame) {
            throw this.frameEvaluationError('FRAME_NOT_FOUND', `Frame ${frameId} not found`, {
                tabId,
                extensionFrameId: frameId,
                phase: 'frame_identity',
            })
        }
        return frame
    }

    private async resolveCdpFrame(
        tabId: number,
        frame: chrome.webNavigation.GetAllFrameResultDetails,
        context: ActionContext
    ): Promise<{ cdpFrameId: string; querySessionId?: string; ownerSessionId?: string }> {
        if (!frame.documentId) {
            throw this.frameEvaluationError(
                'FRAME_CDP_UNAVAILABLE',
                'Cannot verify a frame without document identity',
                {
                    tabId,
                    ...this.frameUrlSummary(frame.url),
                    candidateCount: 0,
                }
            )
        }
        const path = await resolveCdpFramePath(
            tabId,
            frame,
            await this.debuggerManager.getFrameSessions(tabId, context),
            context
        )
        const selected = path.at(-1)!
        const current = await this.getExtensionFrameIdentity(tabId, frame.frameId, context)
        if (
            current.documentId !== frame.documentId ||
            current.parentFrameId !== frame.parentFrameId ||
            current.url !== frame.url
        ) {
            throw this.frameEvaluationError('FRAME_IDENTITY_CHANGED', 'Frame document changed during owner probe', {
                tabId,
                actionExecuted: false,
                originalFrame: this.frameIdentitySummary(frame),
                currentFrame: this.frameIdentitySummary(current),
            })
        }
        return {
            cdpFrameId: selected.cdpFrameId,
            ...(selected.queryTarget.sessionId ? { querySessionId: selected.queryTarget.sessionId } : {}),
            ...(selected.ownerTarget.sessionId ? { ownerSessionId: selected.ownerTarget.sessionId } : {}),
        }
    }

    private async getManagedScriptableTabId(
        tabId: number | undefined,
        context: ActionContext,
        operation: string
    ): Promise<number> {
        const resolvedTabId = await getTargetTabId(tabId)
        await assertManagedTab(resolvedTabId, context, operation)
        await assertScriptable(resolvedTabId)
        return resolvedTabId
    }
}
