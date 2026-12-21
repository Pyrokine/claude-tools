import type { ScreenshotDocument } from '../../../src/core/browser-driver.js'
import { installDomHelpers } from '../../../src/core/dom-helpers.js'
import type { ElementInfo, ReadPageResult, ScreenshotResult } from '../types'
import { ExpectedOperationError } from '../types/expected-errors'
import {
    ActionableClickSchema,
    ChallengeInspectSchema,
    CheckActionabilitySchema,
    ClickSchema,
    DispatchInputSchema,
    DragAndDropSchema,
    EvaluateSchema,
    FindSchema,
    GetAttributeSchema,
    GetComputedStyleSchema,
    GetHtmlSchema,
    GetHtmlWithImagesSchema,
    GetMetadataSchema,
    GetTextSchema,
    ReadPageSchema,
    type ScreenshotInput,
    ScreenshotSchema,
    ScrollSchema,
    TypeSchema,
    ViewportMetricsSchema,
} from '../types/schemas'
import {
    type ActionContext,
    assertActionActive,
    assertActionPage,
    assertManagedTab,
    assertReadableTab,
    assertScriptable,
    getFrameOffset,
    getManagedDebuggableTabId,
    getTargetTabId,
    isRestrictedUrl,
    readActionGrantDocumentId,
    waitForAction,
} from './action-utils'
import { DebuggerBlockedError, DebuggerManager } from './debugger-manager'
import { remainingNavigationTimeout } from './navigation-handler'
import { getExistingTab } from './page-revision'
import {
    type ActionabilityResult,
    checkActionability,
    dispatchInputToElement,
    executeCode,
    extractAttribute,
    extractHtml,
    extractHtmlWithImages,
    extractMetadata,
    extractText,
    findElements,
    generateAccessibilityTree,
    getComputedStyleFromElement,
    inspectChallengePage,
    installActionabilityHelpers,
    observeNativePointer,
    performActionableClick,
    performClick,
    performDragAndDrop,
    performScroll,
    performType,
} from './page-scripts'
import {
    assertScreenshotBase64Budget,
    assertScreenshotBudget,
    assertScreenshotEncodedBudget,
    maxPngTileHeight,
} from './screenshot-budget'

// 注入函数类型：chrome.scripting 在运行时通过 JSON 序列化传参，类型层用 unknown 兜底
type InjectableFunc<R> = (...args: never[]) => R | Promise<R>

// 页面注入脚本可能抛出的预期错误模式
// page-scripts.ts 在页面上下文执行，无法 import ExpectedOperationError
// 在这里集中识别这些模式并包装为 ExpectedOperationError，供 index.ts 用 instanceof 判断
const EXPECTED_INJECTION_PATTERNS = [
    /Invalid CSS selector/,
    /Invalid XPath/,
    /Element with refId .* not found/,
    /Cannot access/,
    /Frame with ID \d+ is showing error page/i,
]

function wrapInjectionError(error: unknown, context?: Record<string, unknown>): Error {
    const msg = error instanceof Error ? error.message : String(error)
    if (context) {
        const code = /Invalid CSS selector|Invalid XPath/.test(msg)
            ? 'INVALID_SELECTOR'
            : /context.*(?:destroyed|not found|invalid)|Cannot find context|Execution context/i.test(msg)
              ? 'FRAME_STALE_CONTEXT'
              : /Frame.*(?:not found|removed|does not exist)/i.test(msg)
                ? 'FRAME_NOT_FOUND'
                : /Cannot access|not allowed|permission/i.test(msg)
                  ? 'FRAME_INJECTION_DENIED'
                  : context.phase === 'script_result'
                    ? 'FRAME_SCRIPT_FAILED'
                    : 'FRAME_INJECTION_FAILED'
        const message = JSON.stringify({
            error: {
                code,
                message: msg.slice(0, 500),
                suggestion: '重新读取 iframe 元素与页面状态，并检查 selector；工具不会重放脚本',
                context,
            },
        })
        return EXPECTED_INJECTION_PATTERNS.some((p) => p.test(msg))
            ? new ExpectedOperationError(message)
            : new Error(message, { cause: error })
    }
    if (EXPECTED_INJECTION_PATTERNS.some((p) => p.test(msg))) {
        return new ExpectedOperationError(msg)
    }
    return error instanceof Error ? error : new Error(msg)
}

function structuredOperationError(
    code: string,
    message: string,
    suggestion: string,
    context: Record<string, unknown>
): ExpectedOperationError {
    return new ExpectedOperationError(JSON.stringify({ error: { code, message, suggestion, context } }))
}

export class ContentHandler {
    constructor(private debuggerManager: DebuggerManager) {}

    async readPage(params: unknown, context: ActionContext): Promise<ReadPageResult> {
        const p = ReadPageSchema.parse(params) ?? {}
        const { tabId, documentId, expectedUrl } = await this.getReadableScriptableTabId(
            p.tabId,
            context,
            'read_page',
            p.frameId
        )
        const result = await this.injectScript<ReadPageResult>(
            context,
            tabId,
            p.frameId,
            generateAccessibilityTree,
            [
                p.filter || 'all',
                p.depth ?? 15,
                p.maxLength ?? null,
                p.refId ?? null,
                documentId ? (expectedUrl ?? null) : null,
            ],
            documentId,
            'read'
        )
        await this.assertReadableDocumentUnchanged(tabId, p.frameId, documentId, expectedUrl, context, 'read_page')
        if (p.frameId !== undefined && result.interactiveElements) {
            result.interactiveElements = result.interactiveElements.map((item) => ({ ...item, frameId: p.frameId }))
        }
        return result
    }

    async screenshotDocument(params: unknown, context: ActionContext): Promise<ScreenshotDocument> {
        const p = ScreenshotSchema.parse(params) ?? {}
        const tabId = await getManagedDebuggableTabId(p.tabId, context, 'screenshot_document')
        const document = await this.readScreenshotDocument(tabId, p.frameId, context)
        if (p.frameDocumentId !== undefined && p.frameDocumentId !== document.frame) {
            throw this.screenshotDocumentChanged(tabId)
        }
        return document
    }

    async screenshot(params: unknown, context: ActionContext): Promise<ScreenshotResult> {
        const p = ScreenshotSchema.parse(params) ?? {}
        const tabId = await this.getManagedScriptableTabId(p.tabId, context, 'screenshot')
        let stage: 'capture' | 'output' | undefined
        const waitForCapture = async <T>(operation: Promise<T>): Promise<T> => {
            stage = 'capture'
            const result = await waitForAction(operation, context)
            stage = 'output'
            return result
        }
        try {
            return await this.captureScreenshot(tabId, p, context, waitForCapture)
        } catch (error) {
            const cancelled = context.signal?.aborted
            const expired = context.deadline !== undefined && Date.now() >= context.deadline
            if (
                !stage ||
                !(error instanceof ExpectedOperationError) ||
                error.actionExecuted !== false ||
                (!cancelled && !expired)
            ) {
                throw error
            }
            const received = stage === 'output'
            throw structuredOperationError(
                cancelled ? 'REQUEST_CANCELLED' : 'TIMEOUT',
                received ? '截图处理已中断，未返回图像' : '已发送截图请求，未收到 Chrome 的采集结果',
                '用 extract 读取目标页内容，或在独立测试浏览器中检查画面',
                {
                    tabId,
                    actionExecuted: received ? true : 'unknown',
                    actionStatus: received ? 'partial' : 'unknown',
                    failureStage: stage,
                    retryable: false,
                }
            )
        }
    }

    async click(params: unknown, context: ActionContext): Promise<{ success: boolean }> {
        const p = ClickSchema.parse(params)
        const tabId = await this.getManagedScriptableTabId(p.tabId, context, 'click')
        assertActionActive(context)
        return this.injectScript<{ success: boolean }>(context, tabId, p.frameId, performClick, [
            p.refId,
            {
                altKey: Boolean((p.modifiers ?? 0) & 1),
                ctrlKey: Boolean((p.modifiers ?? 0) & 2),
                metaKey: Boolean((p.modifiers ?? 0) & 4),
                shiftKey: Boolean((p.modifiers ?? 0) & 8),
            },
        ])
    }

    async actionableClick(
        params: unknown,
        context: ActionContext
    ): Promise<Partial<ActionabilityResult> & { success: boolean; error?: string }> {
        const p = ActionableClickSchema.parse(params)

        const tabId = await this.getManagedScriptableTabId(p.tabId, context, 'actionable_click')

        // 渐进退避重试（参考 Playwright dom.ts:300）
        const delays = [0, 20, 100, 100, 500]
        let lastResult: (Partial<ActionabilityResult> & { success: boolean; error?: string }) | null = null
        for (let attempt = 0; attempt <= delays.length; attempt++) {
            if (attempt > 0) {
                await new Promise((resolve) => setTimeout(resolve, delays[attempt - 1]))
            }

            assertActionActive(context)
            await this.injectScript<void>(
                context,
                tabId,
                p.frameId,
                installActionabilityHelpers,
                [],
                undefined,
                'optional-read'
            )
            assertActionActive(context)
            lastResult = await this.injectScript<Partial<ActionabilityResult> & { success: boolean; error?: string }>(
                context,
                tabId,
                p.frameId,
                performActionableClick,
                [
                    p.refId,
                    p.force ?? false,
                    {
                        altKey: Boolean((p.modifiers ?? 0) & 1),
                        ctrlKey: Boolean((p.modifiers ?? 0) & 2),
                        metaKey: Boolean((p.modifiers ?? 0) & 4),
                        shiftKey: Boolean((p.modifiers ?? 0) & 8),
                    },
                ]
            )

            if (lastResult.success) {
                return lastResult
            }

            // 不可恢复的错误：不重试
            if (
                lastResult.reason === 'not-connected' ||
                lastResult.reason === 'not-enabled' ||
                lastResult.reason === 'pointer-events-none'
            ) {
                return lastResult
            }

            // 可恢复的错误（covered / not-in-viewport / not-visible）：继续重试
        }

        // 所有重试耗尽，直接使用最后一次结果（避免额外 IPC 调用）
        return {
            ...lastResult,
            success: false,
            error:
                lastResult?.reason === 'covered'
                    ? `Element is covered by ${lastResult.coveringElement} after ${delays.length} retries`
                    : `Element not actionable: ${lastResult?.reason} after ${delays.length} retries`,
            reason: lastResult?.reason,
            coveringElement: lastResult?.coveringElement,
        }
    }

    async checkActionabilityAction(params: unknown, context: ActionContext): Promise<ActionabilityResult> {
        const p = CheckActionabilitySchema.parse(params)
        const tabId = await this.getManagedScriptableTabId(p.tabId, context, 'check_actionability')
        await this.injectScript<void>(
            context,
            tabId,
            p.frameId,
            installActionabilityHelpers,
            [],
            undefined,
            'optional-read'
        )
        return this.injectScript<ActionabilityResult>(
            context,
            tabId,
            p.frameId,
            checkActionability,
            [p.refId],
            undefined,
            'optional-read'
        )
    }

    async dispatchInputAction(params: unknown, context: ActionContext): Promise<{ success: boolean; error?: string }> {
        const p = DispatchInputSchema.parse(params)
        const tabId = await this.getManagedScriptableTabId(p.tabId, context, 'dispatch_input')
        assertActionActive(context)
        return this.injectScript<{ success: boolean; error?: string }>(
            context,
            tabId,
            p.frameId,
            dispatchInputToElement,
            [p.refId, p.text ?? ''],
            undefined,
            'action'
        )
    }

    async dragAndDropAction(
        params: unknown,
        context: ActionContext
    ): Promise<{ success: boolean; error?: string; code?: string }> {
        const p = DragAndDropSchema.parse(params)
        const tabId = await this.getManagedScriptableTabId(p.tabId, context, 'drag_and_drop')
        assertActionActive(context)
        return this.injectScript<{ success: boolean; error?: string; code?: string }>(
            context,
            tabId,
            p.frameId,
            performDragAndDrop,
            [p.srcRefId, p.dstRefId]
        )
    }

    async getComputedStyleAction(params: unknown, context: ActionContext): Promise<string | null> {
        const p = GetComputedStyleSchema.parse(params)
        const { tabId, documentId, expectedUrl } = await this.getReadableScriptableTabId(
            p.tabId,
            context,
            'get_computed_style',
            p.frameId
        )
        const value = await this.injectScript<string | null>(
            context,
            tabId,
            p.frameId,
            getComputedStyleFromElement,
            [p.refId, p.prop ?? '', documentId ? (expectedUrl ?? null) : null],
            documentId,
            'optional-read'
        )
        await this.assertReadableDocumentUnchanged(
            tabId,
            p.frameId,
            documentId,
            expectedUrl,
            context,
            'get_computed_style'
        )
        return value
    }

    async type(params: unknown, context: ActionContext): Promise<{ success: boolean }> {
        const p = TypeSchema.parse(params)
        const tabId = await this.getManagedScriptableTabId(p.tabId, context, 'type')
        assertActionActive(context)
        return this.injectScript<{ success: boolean }>(context, tabId, p.frameId, performType, [
            p.refId,
            p.text,
            p.clear ?? false,
        ])
    }

    async scroll(
        params: unknown,
        context: ActionContext
    ): Promise<{ success: boolean; scrollX: number; scrollY: number }> {
        const p = ScrollSchema.parse(params) ?? {}
        const tabId = await this.getManagedScriptableTabId(p.tabId, context, 'scroll')
        assertActionActive(context)
        return this.injectScript<{ success: boolean; scrollX: number; scrollY: number }>(
            context,
            tabId,
            p.frameId,
            performScroll,
            [p.x || 0, p.y || 0, p.refId ?? null]
        )
    }

    async evaluate(
        params: unknown,
        context: ActionContext
    ): Promise<{
        success: boolean
        result?: string
        error?: string
        errorMessage?: string
        errorSource?: 'page' | 'context' | 'output'
        errorCode?: 'CSP_BLOCKED' | 'NON_SERIALIZABLE_EVALUATE_RESULT'
        actionExecuted?: false
    }> {
        const p = EvaluateSchema.parse(params)
        const tabId = await this.getManagedScriptableTabId(p.tabId, context, 'evaluate')
        assertActionActive(context)
        // world: 'MAIN' 在页面上下文中执行（绕过 Extension CSP，但页面 CSP 仍可拦截）
        return this.injectScript<{
            success: boolean
            result?: string
            error?: string
            errorMessage?: string
            errorSource?: 'page' | 'context' | 'output'
            errorCode?: 'CSP_BLOCKED' | 'NON_SERIALIZABLE_EVALUATE_RESULT'
            actionExecuted?: false
        }>(context, tabId, p.frameId, executeCode, () => [
            p.code,
            ...(context.deadline !== undefined
                ? [Math.max(0, context.deadline - Date.now())]
                : p.timeout !== undefined
                  ? [p.timeout]
                  : []),
        ])
    }

    async getViewportMetrics(params: unknown, context: ActionContext): Promise<unknown> {
        const p = ViewportMetricsSchema.parse(params)
        const tabId = await this.getManagedScriptableTabId(p.tabId, context, 'viewport_metrics')
        const probe = p.pointerProbe
        if (probe) {
            assertActionActive(context)
            const probeDeadline = p.deadline ?? context.deadline ?? Date.now() + 30_000
            const readPointer = () =>
                chrome.scripting.executeScript({
                    target: { tabId, allFrames: true },
                    world: 'ISOLATED',
                    func: observeNativePointer,
                    args: [probe.operation, probe.id, probeDeadline],
                })
            let results = await readPointer()
            const root = results.find((entry) => entry.frameId === 0)
            if (probe.operation === 'stop') {
                return { stopped: true }
            }
            if (
                !root?.documentId ||
                root.result?.active !== true ||
                (probe.documentId && root.documentId !== probe.documentId)
            ) {
                throw new Error('原生指针校准的主文档已变化')
            }
            if (probe.operation === 'start') {
                return { documentId: root.documentId }
            }
            const selectSample = () =>
                results
                    .filter((entry) => {
                        const sample = entry.result?.sample
                        return (
                            entry.result?.active === true &&
                            sample &&
                            probe.position &&
                            probe.since !== undefined &&
                            sample.at >= probe.since &&
                            sample.screenX === probe.position.x &&
                            sample.screenY === probe.position.y
                        )
                    })
                    .sort((a, b) => b.result!.sample!.at - a.result!.sample!.at)[0]
            let sampled = selectSample()
            while (!sampled) {
                assertActionActive(context)
                remainingNavigationTimeout(probeDeadline)
                await new Promise((resolve) => setTimeout(resolve, 10))
                results = await readPointer()
                sampled = selectSample()
            }
            const sample = sampled.result?.sample
            if (!sample || !sampled.documentId) {
                throw new Error('未收到本次原生移动的可信指针事件')
            }
            if (sample.previousAt === undefined || sample.previousAt < probe.since!) {
                throw new Error('原生指针校准未保持在同一控件内')
            }
            const offset =
                sampled.frameId === 0 ? { x: 0, y: 0 } : await getFrameOffset(tabId, sampled.frameId, context)
            if (!offset) {
                throw new Error('原生指针事件的 frame 偏移无法核实')
            }
            const frame = await chrome.webNavigation.getFrame({ tabId, frameId: sampled.frameId })
            const currentRoot = await chrome.webNavigation.getFrame({ tabId, frameId: 0 })
            if (frame?.documentId !== sampled.documentId || currentRoot?.documentId !== root.documentId) {
                throw new Error('原生指针事件的文档已变化')
            }
            assertActionActive(context)
            if (!sample.sameTarget) {
                return { documentId: root.documentId, stable: false }
            }
            return {
                documentId: root.documentId,
                at: sample.at,
                x: sample.screenX - (sample.clientX + offset.x) * sample.scale,
                y: sample.screenY - (sample.clientY + offset.y) * sample.scale,
            }
        }
        const results = await chrome.scripting
            .executeScript({
                target: { tabId, frameIds: [p.frameId ?? 0] },
                world: 'ISOLATED',
                func: () => ({
                    screenX: Number(window.screenX),
                    screenY: Number(window.screenY),
                    innerWidth: Number(window.innerWidth),
                    innerHeight: Number(window.innerHeight),
                    outerWidth: Number(window.outerWidth),
                    outerHeight: Number(window.outerHeight),
                    devicePixelRatio: Number(window.devicePixelRatio || 1),
                }),
            })
            .catch((error: unknown) => {
                throw wrapInjectionError(error)
            })
        const injectionError = (results[0] as { error?: { message?: string } })?.error
        if (injectionError) {
            throw wrapInjectionError(injectionError.message || String(injectionError))
        }
        const metrics = results[0]?.result
        if (!metrics) {
            throw new Error('viewport_metrics 未返回视口')
        }
        return metrics
    }

    async inspectChallenge(
        params: unknown,
        context: ActionContext
    ): Promise<{
        title: string
        url: string
        selectorHits: string[]
        deniedHits: string[]
        textHits: string[]
        originResponsePending: boolean
        turnstilePresent: boolean
        clickPoint: { x: number; y: number } | null
        clickTargetKind: 'verify' | 'widget' | null
        clickSource: 'page' | 'iframe' | null
        screenPoint: { x: number; y: number } | null
        viewport: {
            screenX: number
            screenY: number
            innerWidth: number
            innerHeight: number
            outerWidth: number
            outerHeight: number
            devicePixelRatio: number
        }
    }> {
        const p = ChallengeInspectSchema.parse(params)
        const tabId = await this.getManagedScriptableTabId(p.tabId, context, 'challenge_inspect')
        if (p.deadline !== undefined) {
            remainingNavigationTimeout(p.deadline)
        }
        assertActionActive(context)
        const results = await waitForAction(
            chrome.scripting
                .executeScript({
                    target: { tabId, frameIds: [p.frameId ?? 0] },
                    world: 'ISOLATED',
                    func: inspectChallengePage,
                    args: [
                        {
                            challengeSelectors: p.challengeSelectors,
                            deniedSelectors: p.deniedSelectors,
                            widgetSelectors: p.widgetSelectors,
                            verifyButtonSelectors: p.verifyButtonSelectors,
                            frameSelectors: p.frameSelectors,
                            titleNeedles: p.titleNeedles,
                            textMarkers: p.textMarkers,
                            originResponsePendingTextMarkers: p.originResponsePendingTextMarkers,
                        },
                    ],
                })
                .catch((error: unknown) => {
                    throw wrapInjectionError(error)
                }),
            context
        )
        const injectionError = (results[0] as { error?: { message?: string } })?.error
        if (injectionError) {
            throw wrapInjectionError(injectionError.message || String(injectionError))
        }
        const snapshot = results[0]?.result
        if (!snapshot) {
            throw new Error('challenge_inspect 未返回页面状态')
        }
        return snapshot
    }

    async find(params: unknown, context: ActionContext): Promise<ElementInfo[]> {
        const p = FindSchema.parse(params) ?? {}
        const frameId = p.frameId ?? 0
        const { tabId, documentId, expectedUrl } = await this.getReadableTabId(p.tabId, context, 'find', frameId)

        // 受限 URL 返回空数组（而非抛异常，避免 auto-wait 轮询时大量错误）
        const tab = await waitForAction(getExistingTab(tabId), context)
        if (isRestrictedUrl(tab.url)) {
            return []
        }

        const data = await this.injectScript<ElementInfo[] | { error: string }>(
            context,
            tabId,
            frameId,
            findElements,
            [
                p.selector ?? null,
                p.text ?? null,
                p.xpath ?? null,
                documentId ? (expectedUrl ?? null) : null,
                p.point ?? null,
                p.matchIndex ?? null,
                p.semantic ?? null,
            ],
            documentId,
            'read'
        )
        let elements = data as ElementInfo[]

        // frame 查询保留文档内矩形；既有 viewport 查询才计算根视口偏移
        if (frameId !== 0 && elements.length > 0 && p.coordinateSpace !== 'frame') {
            const offset = await getFrameOffset(tabId, frameId, context)
            if (offset) {
                elements = elements.map((el) => ({
                    ...el,
                    rect: {
                        x: el.rect.x + offset.x,
                        y: el.rect.y + offset.y,
                        width: el.rect.width,
                        height: el.rect.height,
                    },
                }))
            }
        }

        await this.assertReadableDocumentUnchanged(tabId, frameId, documentId, expectedUrl, context, 'find')
        return elements
    }

    async getText(params: unknown, context: ActionContext): Promise<{ text: string }> {
        const p = GetTextSchema.parse(params) ?? {}
        const { tabId, documentId, expectedUrl } = await this.getReadableScriptableTabId(
            p.tabId,
            context,
            'get_text',
            p.frameId
        )
        const data = await this.injectScript<{ text: string }>(
            context,
            tabId,
            p.frameId,
            extractText,
            [p.selector ?? null, documentId ? (expectedUrl ?? null) : null, p.refId ?? null],
            documentId,
            'read'
        )
        await this.assertReadableDocumentUnchanged(tabId, p.frameId, documentId, expectedUrl, context, 'get_text')
        return { text: data.text }
    }

    async getHtml(params: unknown, context: ActionContext): Promise<{ html: string }> {
        const p = GetHtmlSchema.parse(params) ?? {}
        const { tabId, documentId, expectedUrl } = await this.getReadableScriptableTabId(
            p.tabId,
            context,
            'get_html',
            p.frameId
        )
        const data = await this.injectScript<{ html: string }>(
            context,
            tabId,
            p.frameId,
            extractHtml,
            [p.selector ?? null, p.outer ?? true, documentId ? (expectedUrl ?? null) : null, p.refId ?? null],
            documentId,
            'read'
        )
        await this.assertReadableDocumentUnchanged(tabId, p.frameId, documentId, expectedUrl, context, 'get_html')
        return { html: data.html }
    }

    async getHtmlWithImages(
        params: unknown,
        context: ActionContext
    ): Promise<{
        html: string
        images: Array<{
            index: number
            src: string
            dataSrc: string
            alt: string
            width: number
            height: number
            naturalWidth: number
            naturalHeight: number
        }>
    }> {
        const p = GetHtmlWithImagesSchema.parse(params) ?? {}
        const { tabId, documentId, expectedUrl } = await this.getReadableScriptableTabId(
            p.tabId,
            context,
            'get_html_with_images',
            p.frameId
        )
        const data = await this.injectScript<{
            html: string
            images: Array<{
                index: number
                src: string
                dataSrc: string
                alt: string
                width: number
                height: number
                naturalWidth: number
                naturalHeight: number
            }>
        }>(
            context,
            tabId,
            p.frameId,
            extractHtmlWithImages,
            [p.selector ?? null, p.outer ?? true, documentId ? (expectedUrl ?? null) : null, p.refId ?? null],
            documentId,
            'read'
        )
        await this.assertReadableDocumentUnchanged(
            tabId,
            p.frameId,
            documentId,
            expectedUrl,
            context,
            'get_html_with_images'
        )
        return data
    }

    async getAttribute(params: unknown, context: ActionContext): Promise<{ value: string | null }> {
        const p = GetAttributeSchema.parse(params)
        const { tabId, documentId, expectedUrl } = await this.getReadableScriptableTabId(
            p.tabId,
            context,
            'get_attribute',
            p.frameId
        )
        const data = await this.injectScript<{ value: string | null }>(
            context,
            tabId,
            p.frameId,
            extractAttribute,
            [p.selector ?? null, p.refId ?? null, p.attribute, documentId ? (expectedUrl ?? null) : null],
            documentId,
            'read'
        )
        await this.assertReadableDocumentUnchanged(tabId, p.frameId, documentId, expectedUrl, context, 'get_attribute')
        return data
    }

    async getMetadata(params: unknown, context: ActionContext): Promise<Record<string, unknown>> {
        const p = GetMetadataSchema.parse(params) ?? {}
        const { tabId, documentId, expectedUrl } = await this.getReadableScriptableTabId(
            p.tabId,
            context,
            'get_metadata',
            p.frameId
        )
        const data = await this.injectScript<Record<string, unknown>>(
            context,
            tabId,
            p.frameId,
            extractMetadata,
            [documentId ? (expectedUrl ?? null) : null],
            documentId,
            'read'
        )
        await this.assertReadableDocumentUnchanged(tabId, p.frameId, documentId, expectedUrl, context, 'get_metadata')
        return data
    }

    private async captureScreenshot(
        tabId: number,
        p: NonNullable<ScreenshotInput>,
        context: ActionContext,
        waitForCapture: <T>(operation: Promise<T>) => Promise<T>
    ): Promise<ScreenshotResult> {
        const expectedDocument = p.document ?? (await this.readScreenshotDocument(tabId, p.frameId, context))
        const assertDocument = async () => {
            const current = await this.readScreenshotDocument(tabId, p.frameId, context)
            if (current.root !== expectedDocument.root || current.frame !== expectedDocument.frame) {
                throw this.screenshotDocumentChanged(tabId)
            }
        }
        if (p.document) {
            await assertDocument()
        }
        let clip = p.clip ? { ...p.clip, scale: p.scale ?? 1 } : undefined
        if (clip) {
            assertScreenshotBudget(clip.width, clip.height, clip.scale)
        }
        if (!clip || p.fullPage) {
            const dimensions = await chrome.scripting
                .executeScript({
                    target: { tabId, documentIds: [expectedDocument.root] },
                    func: (fullPage: boolean) => {
                        const view = window.visualViewport
                        const scaled = view && view.scale !== 1
                        const viewportWidth = scaled ? view.width * view.scale : window.innerWidth
                        const viewportHeight = scaled ? view.height * view.scale : window.innerHeight
                        return {
                            width: fullPage ? document.documentElement.scrollWidth : viewportWidth,
                            height: fullPage ? document.documentElement.scrollHeight : viewportHeight,
                            devicePixelRatio: window.devicePixelRatio,
                        }
                    },
                    args: [p.fullPage ?? false],
                })
                .catch((error: unknown) => {
                    assertActionActive(context)
                    throw wrapInjectionError(error)
                })
            assertActionActive(context)
            const size = dimensions[0]?.result
            if (!size) {
                throw new Error('screenshot: 无法读取页面尺寸，未执行截图')
            }
            const scale = p.fullPage ? (p.scale ?? 1) : 1
            assertScreenshotBudget(size.width, size.height, scale * size.devicePixelRatio)
            if (p.fullPage) {
                clip = { x: 0, y: 0, width: size.width, height: size.height, scale }
            }
            await assertDocument()
        }

        assertActionActive(context)
        try {
            await this.debuggerManager.ensureAttached(tabId, context)
        } catch (err) {
            assertActionActive(context)
            if (err instanceof DebuggerBlockedError) {
                return this.screenshotFallback(tabId, p, context, assertDocument, waitForCapture)
            }
            throw err
        }
        await assertDocument()

        const { result } = (await chrome.debugger.sendCommand({ tabId }, 'Runtime.evaluate', {
            expression: `(() => {
                const view = window.visualViewport;
                const scaled = view && view.scale !== 1;
                return { visibility: document.visibilityState, devicePixelRatio,
                    viewportWidth: document.documentElement?.clientWidth || innerWidth,
                    viewportHeight: document.documentElement?.clientHeight || innerHeight,
                    captureWidth: scaled ? view.width * view.scale : innerWidth,
                    captureHeight: scaled ? view.height * view.scale : innerHeight };
            })()`,
            returnByValue: true,
        })) as {
            result?: {
                value?: {
                    visibility: string
                    devicePixelRatio: number
                    viewportWidth: number
                    viewportHeight: number
                    captureWidth: number
                    captureHeight: number
                }
            }
        }
        await assertDocument()
        const viewport = result?.value
        if (!viewport) {
            throw new Error('screenshot: 无法读取浏览器视口，未执行截图')
        }
        // A hidden tab may still have a compositor frame. Capture only the requested tab.
        const capture = async (format: string, area?: typeof clip): Promise<string> => {
            assertActionActive(context)
            let result: { data?: string } | undefined
            try {
                result = await waitForCapture(
                    chrome.debugger.sendCommand({ tabId }, 'Page.captureScreenshot', {
                        format,
                        ...(p.quality !== undefined && format !== 'png' ? { quality: p.quality } : {}),
                        ...(area ? { clip: area, captureBeyondViewport: true } : {}),
                    })
                )
            } catch (error) {
                if (
                    viewport.visibility !== 'hidden' ||
                    !/unable to capture screenshot|no compositor frame|surface is not available/i.test(String(error))
                ) {
                    throw error
                }
            }
            await assertDocument()
            if (!result?.data) {
                if (viewport.visibility === 'hidden') {
                    throw structuredOperationError(
                        'HIDDEN_TAB_SCREENSHOT',
                        'Chrome 没有返回后台页的截图',
                        '用 extract 读取目标页内容，或在独立测试浏览器中截图',
                        { tabId, visibilityState: viewport.visibility }
                    )
                }
                throw new ExpectedOperationError('screenshot: Chrome 未返回图像')
            }
            assertScreenshotBase64Budget(result.data)
            return result.data
        }

        const format = p.format ?? 'png'
        if (clip) {
            assertScreenshotBudget(clip.width, clip.height, clip.scale * viewport.devicePixelRatio)
            if (clip.width > viewport.viewportWidth || clip.height > viewport.viewportHeight) {
                const data = await this.captureScreenshotTiles(capture, clip, viewport, p, context, assertDocument)
                return { data, format }
            }
        } else {
            assertScreenshotBudget(viewport.captureWidth, viewport.captureHeight, viewport.devicePixelRatio)
        }

        return { data: await capture(format, clip), format }
    }

    private async readScreenshotDocument(
        tabId: number,
        frameId: number | undefined,
        context: ActionContext
    ): Promise<ScreenshotDocument> {
        assertActionActive(context)
        const root = (await waitForAction(chrome.webNavigation.getFrame({ tabId, frameId: 0 }), context))?.documentId
        const frame = frameId
            ? (await waitForAction(chrome.webNavigation.getFrame({ tabId, frameId }), context))?.documentId
            : undefined
        if (!root || (frameId && !frame)) {
            throw this.screenshotDocumentChanged(tabId)
        }
        return { root, ...(frame ? { frame } : {}) }
    }

    private screenshotDocumentChanged(tabId: number): ExpectedOperationError {
        return structuredOperationError(
            'SCREENSHOT_DOCUMENT_CHANGED',
            '截图文档已变化或无法确认，未返回图像',
            '重新读取页面和目标位置后再截图',
            { tabId, retryable: false }
        )
    }

    private async assertReadableDocumentUnchanged(
        tabId: number,
        frameId: number | undefined,
        documentId: string | undefined,
        expectedUrl: string | undefined,
        context: ActionContext,
        operation: string
    ): Promise<void> {
        if (!documentId) {
            return
        }
        const current = await this.getReadableTabId(tabId, context, operation, frameId)
        if (current.documentId !== documentId || current.expectedUrl !== expectedUrl) {
            throw new ExpectedOperationError(`${operation} 页面或授权已变化，未读取`)
        }
    }

    private async getReadableTabId(
        tabId: number | undefined,
        context: ActionContext,
        operation: string,
        frameId = 0
    ): Promise<{ tabId: number; documentId?: string; expectedUrl?: string }> {
        const resolvedTabId = await waitForAction(getTargetTabId(tabId), context)
        const readable = await assertReadableTab(resolvedTabId, context, operation)
        if (!readable.documentId || frameId === 0) {
            return { tabId: resolvedTabId, documentId: readable.documentId, expectedUrl: readable.tab.url }
        }
        const frame = await waitForAction(chrome.webNavigation.getFrame({ tabId: resolvedTabId, frameId }), context)
        if (!frame?.documentId || (await readActionGrantDocumentId(resolvedTabId, context)) !== readable.documentId) {
            throw new ExpectedOperationError(`${operation} 页面或 iframe 已变化，未读取`)
        }
        return { tabId: resolvedTabId, documentId: frame.documentId, expectedUrl: frame.url }
    }

    private async getReadableScriptableTabId(
        tabId: number | undefined,
        context: ActionContext,
        operation: string,
        frameId = 0
    ): Promise<{ tabId: number; documentId?: string; expectedUrl?: string }> {
        const target = await this.getReadableTabId(tabId, context, operation, frameId)
        await waitForAction(assertScriptable(target.tabId), context)
        return target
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

    private async getManagedScriptableTabId(
        tabId: number | undefined,
        context: ActionContext,
        operation: string
    ): Promise<number> {
        const resolvedTabId = await this.getManagedTabId(tabId, context, operation)
        await waitForAction(assertScriptable(resolvedTabId), context)
        return resolvedTabId
    }

    /**
     * 在目标 tab/frame 上执行 chrome.scripting.executeScript，返回脚本结果
     * 处理 injection 层错误（如 selector 非法、frame 不可注入）
     */
    private async injectScript<R>(
        actionContext: ActionContext,
        tabId: number,
        frameId: number | undefined,
        func: InjectableFunc<R>,
        args: unknown[] | (() => unknown[]),
        documentId?: string,
        resultKind?: 'read' | 'optional-read' | 'action'
    ): Promise<R> {
        await assertActionPage(actionContext, tabId)
        assertActionActive(actionContext)
        let targetDocumentId = documentId
        if (!targetDocumentId && actionContext.pageCondition) {
            targetDocumentId = frameId
                ? (await waitForAction(chrome.webNavigation.getFrame({ tabId, frameId }), actionContext))?.documentId
                : actionContext.pageCondition.documentId
            await assertActionPage(actionContext, tabId)
            if (!targetDocumentId) {
                throw new ExpectedOperationError('ACTION_PRECONDITION_FAILED: 无法确认目标文档，未执行动作', false)
            }
        }
        const context = { tabId, frameId: frameId ?? 0, documentId: targetDocumentId, phase: 'injection' }
        const target = targetDocumentId
            ? { tabId, documentIds: [targetDocumentId] }
            : { tabId, frameIds: [frameId ?? 0] }
        const world = documentId ? 'ISOLATED' : 'MAIN'
        assertActionActive(actionContext)
        const setup = await waitForAction(
            chrome.scripting.executeScript({ target, world, func: installDomHelpers }).catch((error: unknown) => {
                throw wrapInjectionError(error, context)
            }),
            actionContext
        )
        const setupError = (setup[0] as { error?: { message?: string } })?.error
        if (!setup[0] || setupError) {
            throw wrapInjectionError(setupError?.message ?? 'DOM helper installation returned no result', context)
        }
        await assertActionPage(actionContext, tabId)
        assertActionActive(actionContext)
        const native = chrome.scripting
            .executeScript({
                target,
                func: func as (...a: unknown[]) => R,
                args: (typeof args === 'function' ? args() : args) as never[],
                world,
            })
            .catch((error: unknown) => {
                throw wrapInjectionError(error, context)
            })
        // A dispatched page action keeps the lock until Chrome replies.
        const results = await (resultKind === 'read' || resultKind === 'optional-read'
            ? waitForAction(native, actionContext)
            : native)
        const injectionError = (results[0] as { error?: { message?: string } })?.error
        if (injectionError) {
            throw wrapInjectionError(injectionError.message || String(injectionError), context)
        }
        if (!results[0] || ((resultKind === 'read' || resultKind === 'action') && results[0].result == null)) {
            throw structuredOperationError(
                'FRAME_SCRIPT_NO_RESULT',
                '脚本注入未返回可读取的结果',
                '重新读取 iframe 元素与页面状态；无结果不能证明 selector 非法，工具不会重放脚本',
                {
                    ...context,
                    phase: 'script_result',
                    resultCount: results.length,
                    ...(resultKind === 'action'
                        ? { actionExecuted: 'unknown', actionStatus: 'unknown', retryable: false }
                        : {}),
                }
            )
        }
        const data = results[0].result
        if (
            resultKind === 'action' &&
            (!data || typeof data !== 'object' || !('success' in data) || typeof data.success !== 'boolean')
        ) {
            throw structuredOperationError(
                'ACTION_RESULT_INVALID',
                '脚本已派发，但未返回有效的动作结果',
                '独立读取目标实际文本后再决定下一步，工具不会重放输入',
                {
                    ...context,
                    phase: 'script_result',
                    actionExecuted: 'unknown',
                    actionStatus: 'unknown',
                    retryable: false,
                }
            )
        }
        if (
            resultKind === 'read' &&
            data &&
            typeof data === 'object' &&
            'error' in data &&
            typeof data.error === 'string'
        ) {
            throw wrapInjectionError(data.error, { ...context, phase: 'script_result' })
        }
        return data as R
    }

    private async captureScreenshotTiles(
        capture: (format: 'png', area: typeof clip) => Promise<string>,
        clip: { x: number; y: number; width: number; height: number; scale: number },
        viewport: { viewportWidth: number; viewportHeight: number; devicePixelRatio: number },
        { format = 'png', quality }: NonNullable<ScreenshotInput>,
        context: ActionContext,
        assertDocument: () => Promise<void>
    ): Promise<string> {
        const pixelScale = viewport.devicePixelRatio * clip.scale
        const width = Math.max(1, Math.round(clip.width * pixelScale))
        const height = Math.max(1, Math.round(clip.height * pixelScale))
        // Stay within both the rendered viewport and the encoded byte limit for each temporary PNG.
        const tileWidth = Math.min(width, Math.max(1, Math.floor(viewport.viewportWidth * pixelScale)))
        const tileHeight = Math.min(
            Math.max(1, Math.floor(viewport.viewportHeight * pixelScale)),
            maxPngTileHeight(tileWidth)
        )
        const canvas = new OffscreenCanvas(width, height)
        const draw = canvas.getContext('2d')
        if (!draw) {
            throw new ExpectedOperationError('screenshot: 无法创建图像合成画布')
        }
        for (let y = 0; y < height; y += tileHeight) {
            for (let x = 0; x < width; x += tileWidth) {
                const w = Math.min(tileWidth, width - x)
                const h = Math.min(tileHeight, height - y)
                const data = await capture('png', {
                    x: clip.x + x / pixelScale,
                    y: clip.y + y / pixelScale,
                    width: w / pixelScale,
                    height: h / pixelScale,
                    scale: clip.scale,
                })
                const binary = atob(data)
                const bytes = new Uint8Array(binary.length)
                for (let i = 0; i < binary.length; ++i) {
                    bytes[i] = binary.charCodeAt(i)
                }
                const tile = await createImageBitmap(new Blob([bytes], { type: 'image/png' }))
                try {
                    await assertDocument()
                    if (tile.width !== w || tile.height !== h) {
                        throw new ExpectedOperationError('screenshot: Chrome 返回的分区尺寸与请求不一致')
                    }
                    draw.drawImage(tile, x, y)
                } finally {
                    tile.close()
                }
            }
        }
        assertActionActive(context)
        const type = `image/${format}`
        const image = await canvas.convertToBlob({ type, quality: quality === undefined ? undefined : quality / 100 })
        await assertDocument()
        if (image.type !== type) {
            throw new ExpectedOperationError(`screenshot: 浏览器无法编码 ${format} 图像`)
        }
        assertScreenshotEncodedBudget(image.size)
        const buffer = await image.arrayBuffer()
        await assertDocument()
        const pixels = new Uint8Array(buffer)
        const chunks = []
        for (let i = 0; i < pixels.length; i += 8192) {
            chunks.push(String.fromCharCode(...pixels.subarray(i, i + 8192)))
        }
        return btoa(chunks.join(''))
    }

    /** debugger 被占用时通过 captureVisibleTab 截图（仅可视区域） */
    private async screenshotFallback(
        tabId: number,
        p: NonNullable<ScreenshotInput>,
        context: ActionContext,
        assertDocument: () => Promise<void>,
        waitForCapture: (operation: Promise<string>) => Promise<string>
    ): Promise<ScreenshotResult> {
        let changed = false
        let windowId: number | undefined
        const onActivated = (info: chrome.tabs.OnActivatedInfo) => {
            if (windowId === undefined || info.windowId === windowId) {
                changed = true
            }
        }
        chrome.tabs.onActivated.addListener(onActivated)
        try {
            const tab = await getExistingTab(tabId)
            assertActionActive(context)
            windowId = tab.windowId
            if (!tab.active) {
                throw structuredOperationError(
                    'DEBUGGER_BLOCKED_SCREENSHOT_UNAVAILABLE',
                    'debugger 被占用，captureVisibleTab 只能截取窗口内的活动页，目标页在后台',
                    '等待 debugger 可用后再截取目标页，或在独立测试浏览器中截图',
                    { tabId, fallback: 'captureVisibleTab', active: tab.active }
                )
            }
            // captureVisibleTab 只能截可视区域、只支持 png/jpeg；遇到 fullPage/clip/scale/webp
            // 应明确报错而非静默降级，避免上层拿到「viewport-only 但 success=true」或「PNG 字节贴 webp mimeType」
            if (p?.fullPage) {
                throw structuredOperationError(
                    'SCREENSHOT_FALLBACK_UNSUPPORTED',
                    'debugger 被占用时的 screenshot fallback 不支持 fullPage',
                    '请关闭占用 debugger 的扩展后重试；fallback 只能截取当前可视区域',
                    { tabId, fallback: 'captureVisibleTab', unsupported: 'fullPage' }
                )
            }
            if (p?.clip) {
                throw structuredOperationError(
                    'SCREENSHOT_FALLBACK_UNSUPPORTED',
                    'debugger 被占用时的 screenshot fallback 不支持 clip',
                    '请关闭占用 debugger 的扩展后重试；fallback 不支持区域裁剪',
                    { tabId, fallback: 'captureVisibleTab', unsupported: 'clip' }
                )
            }
            if (p?.scale !== undefined && p.scale !== 1) {
                throw structuredOperationError(
                    'SCREENSHOT_FALLBACK_UNSUPPORTED',
                    'debugger 被占用时的 screenshot fallback 不支持 scale',
                    '请关闭占用 debugger 的扩展后重试；fallback 不支持缩放截图',
                    { tabId, fallback: 'captureVisibleTab', unsupported: 'scale', scale: p.scale }
                )
            }
            if (p?.format && p.format !== 'jpeg' && p.format !== 'png') {
                throw structuredOperationError(
                    'SCREENSHOT_FALLBACK_UNSUPPORTED',
                    `debugger 被占用时的 screenshot fallback 不支持 format="${p.format}"`,
                    '请关闭占用 debugger 的扩展后重试；fallback 仅支持 png/jpeg',
                    { tabId, fallback: 'captureVisibleTab', unsupported: 'format', format: p.format }
                )
            }
            const format = p.format === 'jpeg' ? 'jpeg' : 'png'
            await assertDocument()
            assertActionActive(context)
            const dataUrl = await waitForCapture(
                chrome.tabs.captureVisibleTab(tab.windowId, { format, quality: p.quality })
            )
            const [active] = await chrome.tabs.query({ active: true, windowId: tab.windowId })
            assertActionActive(context)
            const currentTab = await getExistingTab(tabId)
            await assertDocument()
            if (changed || active?.id !== tabId || currentTab.windowId !== tab.windowId || !currentTab.active) {
                throw structuredOperationError(
                    'SCREENSHOT_TARGET_CHANGED',
                    '活动页面在截图期间发生变化，已丢弃图像',
                    '保持目标受控页面为活动页后重新截图',
                    { tabId, fallback: 'captureVisibleTab' }
                )
            }
            const data = dataUrl.split(',')[1]
            assertScreenshotBase64Budget(data)
            return {
                data,
                format,
                degraded: true,
                fallback: 'captureVisibleTab',
                limitations: ['viewport-only'],
            }
        } finally {
            chrome.tabs.onActivated.removeListener(onActivated)
        }
    }
}
