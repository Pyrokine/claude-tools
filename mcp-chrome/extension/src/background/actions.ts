/**
 * Action 处理器
 *
 * 处理来自 MCP Server 的所有操作请求
 */

import type { TabInfo } from '../types'
import { ExpectedOperationError } from '../types/expected-errors'
import { TabsReadAccessSchema } from '../types/schemas'
import {
    type ActionContext,
    assertActionActive,
    assertActionPage,
    assertManagedTab,
    getTargetTabId,
    waitForAction,
    withActionLocks,
} from './action-utils'
import { BrowserEventHandler } from './browser-event-handler'
import { ContentHandler } from './content-handler'
import { CookieHandler } from './cookie-handler'
import { DebuggerHandler } from './debugger-handler'
import { DebuggerManager } from './debugger-manager'
import { FrameResolver } from './frame-resolver'
import { InputEventHandler } from './input-event-handler'
import { LogEventHandler } from './log-event-handler'
import { LogManager } from './log-manager'
import { NavigationHandler, remainingNavigationTimeout } from './navigation-handler'
import {
    advancePageRevision,
    assertPageCondition,
    forgetPageRevision,
    pageRevision,
    pageSnapshot,
} from './page-revision'
import { hasReadGrant, setReadGrant } from './read-grants'
import { StealthHandler } from './stealth-handler'
import { TabHandler } from './tab-handler'
import { getManagedTabMetadata, isManagedTab, refreshManagedTabRelations } from './tab-state'

type ActionFunction = (params: unknown, context: ActionContext) => Promise<unknown>

const PAGE_MUTATIONS = new Set([
    'tabs_close',
    'tabs_activate',
    'tabs_activate_managed',
    'tabs_adopt',
    'tabs_release',
    'tabs_move',
    'tabs_reorder',
    'tabs_pin',
    'tabs_update',
    'navigate',
    'go_back',
    'go_forward',
    'reload',
    'click',
    'actionable_click',
    'dispatch_input',
    'drag_and_drop',
    'type',
    'scroll',
    'evaluate',
    'evaluate_in_frame',
    'debugger_send',
    'upload_native',
    'input_key',
    'input_mouse',
    'input_touch',
    'input_type',
    'stealth_click',
    'stealth_type',
    'stealth_key',
    'stealth_mouse',
    'stealth_inject',
])

const MANAGED_PAGE_ONLY = new Set([
    'tabs_close',
    'tabs_activate',
    'tabs_activate_managed',
    'tabs_move',
    'tabs_reorder',
    'tabs_pin',
    'tabs_update',
    'navigate',
    'go_back',
    'go_forward',
    'reload',
    'screenshot',
    'screenshot_document',
    'evaluate',
    'evaluate_in_frame',
    'prepare_frame_evaluation',
    'challenge_inspect',
    'viewport_metrics',
    'debugger_attach',
    'debugger_detach',
    'debugger_send',
    'upload_native',
    'keyboard_focus',
    'input_key',
    'input_mouse',
    'input_touch',
    'input_type',
    'stealth_click',
    'stealth_type',
    'stealth_key',
    'stealth_mouse',
    'stealth_inject',
    'click',
    'actionable_click',
    'dispatch_input',
    'drag_and_drop',
    'type',
    'scroll',
    'check_actionability',
    'console_enable',
    'console_get',
    'console_clear',
    'network_enable',
    'network_get',
    'network_clear',
    'network_challenge_state',
])

const PAGE_READS = new Set([
    'tabs_metadata',
    'tabs_read_access',
    'read_page',
    'find',
    'get_text',
    'get_html',
    'get_html_with_images',
    'get_attribute',
    'get_metadata',
    'get_computed_style',
    'resolve_frame',
    'frame_visible_clip',
    'get_all_frames',
])

export class ActionHandler {
    private actions: Map<string, ActionFunction> = new Map()
    private actionLocks = new Map<number, Promise<void>>()
    private readonly logManager: LogManager
    private readonly debuggerManager: DebuggerManager
    private readonly browserEventHandler: BrowserEventHandler
    private readonly navigationHandler: NavigationHandler
    private readonly frameResolver: FrameResolver
    private readonly tabHandler: TabHandler
    private readonly contentHandler: ContentHandler
    private readonly cookieHandler: CookieHandler
    private readonly debuggerHandler: DebuggerHandler
    private readonly inputEventHandler: InputEventHandler
    private readonly logEventHandler: LogEventHandler
    private readonly stealthHandler: StealthHandler

    constructor() {
        this.logManager = new LogManager()
        this.debuggerManager = new DebuggerManager(this.logManager)
        this.browserEventHandler = new BrowserEventHandler(this.debuggerManager)
        this.frameResolver = new FrameResolver(this.debuggerManager)
        this.contentHandler = new ContentHandler(this.debuggerManager)
        this.cookieHandler = new CookieHandler()
        this.debuggerHandler = new DebuggerHandler(this.debuggerManager, this.logManager)
        this.inputEventHandler = new InputEventHandler(this.debuggerManager)
        this.logEventHandler = new LogEventHandler(this.logManager, this.debuggerManager)
        this.navigationHandler = new NavigationHandler(this.logManager, (tabId, context) =>
            this.logEventHandler.enableNetworkObservation(tabId, context)
        )
        this.tabHandler = new TabHandler(this.navigationHandler)
        this.stealthHandler = new StealthHandler()
        this.debuggerHandler.browserEvents = this.browserEventHandler
        this.registerActions()
        this.debuggerManager.setupListeners()
    }

    async execute(action: string, params: unknown, context: ActionContext): Promise<unknown> {
        const deadline = (params as { deadline?: unknown } | null)?.deadline
        if (deadline !== undefined && (typeof deadline !== 'number' || !Number.isFinite(deadline))) {
            throw new ExpectedOperationError('Action deadline must be a finite number', false)
        }
        context = {
            ...context,
            deadline:
                typeof deadline === 'number' ? Math.min(deadline, context.deadline ?? deadline) : context.deadline,
        }
        assertActionActive(context)
        const handler = this.actions.get(action)
        if (action === 'browser_events_raw') {
            const p = params as { tabId?: number; method?: string; params?: Record<string, unknown> }
            if (
                !Number.isSafeInteger(p.tabId) ||
                ![
                    'Fetch.continueRequest',
                    'Fetch.continueResponse',
                    'Fetch.fulfillRequest',
                    'Fetch.failRequest',
                    'Fetch.continueWithAuth',
                    'Fetch.getResponseBody',
                    'Fetch.disable',
                ].includes(p.method ?? '')
            ) {
                throw new ExpectedOperationError('Unsupported ref-directed Fetch command', false)
            }
            await assertManagedTab(p.tabId!, context, action)
            assertActionActive(context)
            return this.browserEventHandler.rawFetch(p.tabId!, p.method!, p.params, context)
        }
        if (action === 'browser_events') {
            return this.browserEventHandler.execute(params, context)
        }
        if (action === 'keyboard_focus' && (params as { operation?: string } | null)?.operation === 'release') {
            return this.debuggerHandler.keyboardFocus(params, context)
        }
        if (action === 'browser_events_suspend') {
            const tabId = (params as { tabId?: number })?.tabId
            if (!Number.isSafeInteger(tabId)) {
                throw new ExpectedOperationError('Explicit tabId required', false)
            }
            await assertManagedTab(tabId!, context, action)
            await this.browserEventHandler.waitForOwner(context, tabId!)
            return this.browserEventHandler.suspendTab(tabId!, 'Cloudflare challenge', context.serverInstanceId)
        }
        if (!handler) {
            throw new ExpectedOperationError(
                JSON.stringify({ error: { code: 'UNKNOWN_ACTION', message: `Unknown action: ${action}` } })
            )
        }
        if (action === 'tabs_create' || action === 'window_create') {
            const tabId = (params as { tabId?: number } | null)?.tabId
            return this.withActionLocks(
                [-1, ...(action === 'window_create' && Number.isSafeInteger(tabId) ? [tabId!] : [])],
                () => handler(params, context),
                context
            )
        }
        if (action === 'tabgroup_update') {
            // 展示属性不改变页面归属，展开必须能唤醒正在等待页面任务的分组
            return handler(params, context)
        }
        if (action.startsWith('tabgroup_')) {
            const snapshot = await this.tabHandler.getGroupLockSnapshot(action, params, context)
            return this.withActionLocks(
                [-1, ...snapshot.map((tab) => tab.id!)],
                async () => {
                    assertActionActive(context)
                    const current = await this.tabHandler.getGroupLockSnapshot(action, params, context)
                    const request = params as { tabId?: number; tabIds?: number[] }
                    const targets = (tabs: chrome.tabs.Tab[]) =>
                        action === 'tabgroup_move'
                            ? tabs
                            : tabs.filter((tab) => (request.tabIds ?? [request.tabId]).includes(tab.id))
                    const identity = (tabs: chrome.tabs.Tab[]) =>
                        targets(tabs).map((tab) => [tab.id, tab.groupId, tab.windowId])
                    if (JSON.stringify(identity(snapshot)) !== JSON.stringify(identity(current))) {
                        throw new ExpectedOperationError('分组成员或窗口已变化，未执行分组操作')
                    }
                    await waitForAction(
                        Promise.all(targets(current).map((tab) => assertManagedTab(tab.id!, context, action))),
                        context
                    )
                    assertActionActive(context)
                    return handler(params, context)
                },
                context
            )
        }
        const mutating = PAGE_MUTATIONS.has(action)
        if (mutating || MANAGED_PAGE_ONLY.has(action) || PAGE_READS.has(action)) {
            const request = params as {
                tabId?: number
                frameId?: number
                documentId?: string
                expectedUrl?: string
                expectedRevision?: string
                deadline?: number
            } | null
            if (action === 'upload_native' && !Number.isSafeInteger(request?.tabId)) {
                throw new ExpectedOperationError(
                    JSON.stringify({
                        error: {
                            code: 'INVALID_ARGUMENT',
                            message: '原生选文件需要明确的受控页',
                            context: { actionExecuted: false, actionStatus: 'not_started' },
                        },
                    }),
                    false
                )
            }
            const tabId = await waitForAction(getTargetTabId(request?.tabId), context)
            return this.withActionLocks(
                action.startsWith('tabs_') ? [-1, tabId] : [tabId],
                async () => {
                    if (request?.deadline !== undefined) {
                        const deadline = (params as { deadline?: unknown } | null)?.deadline
                        if (deadline !== undefined && (typeof deadline !== 'number' || !Number.isFinite(deadline))) {
                            throw new ExpectedOperationError(
                                JSON.stringify({
                                    error: {
                                        code: 'INVALID_ARGUMENT',
                                        message: 'Action deadline must be a finite number',
                                        context: { actionExecuted: false },
                                    },
                                })
                            )
                        }
                        if (typeof deadline === 'number') {
                            remainingNavigationTimeout(deadline)
                        }
                    }
                    await waitForAction(
                        assertPageCondition(tabId, request?.expectedUrl, request?.expectedRevision),
                        context
                    )
                    if (request?.expectedUrl !== undefined || request?.expectedRevision !== undefined) {
                        const documentId = (
                            await waitForAction(chrome.webNavigation.getFrame({ tabId, frameId: 0 }), context)
                        )?.documentId
                        assertActionActive(context)
                        if (!documentId) {
                            throw new ExpectedOperationError(
                                'ACTION_PRECONDITION_FAILED: 无法确认页面文档，未执行动作',
                                false
                            )
                        }
                        context = {
                            ...context,
                            pageCondition: {
                                tabId,
                                expectedUrl: request.expectedUrl,
                                expectedRevision: request.expectedRevision,
                                documentId,
                            },
                        }
                        await assertActionPage(context, tabId)
                    }
                    if (MANAGED_PAGE_ONLY.has(action)) {
                        await waitForAction(assertManagedTab(tabId, context, action), context).catch(
                            (error: unknown) => {
                                if (
                                    action === 'upload_native' &&
                                    error instanceof ExpectedOperationError &&
                                    error.message.startsWith('upload_native 拒绝操作非托管 tab')
                                ) {
                                    throw new ExpectedOperationError(
                                        JSON.stringify({
                                            error: {
                                                code: 'PAGE_NOT_MANAGED',
                                                message: '当前页面没有写入权限，未执行文件选择',
                                                suggestion: '使用已授权的受控页面',
                                                context: {
                                                    actionExecuted: false,
                                                    actionStatus: 'not_started',
                                                    retryable: false,
                                                },
                                            },
                                        }),
                                        false
                                    )
                                }
                                throw error
                            }
                        )
                    }
                    const frameId = request?.frameId ?? 0
                    if (action.startsWith('stealth_') && Number.isSafeInteger(frameId) && frameId >= 0) {
                        context = {
                            ...context,
                            stealthTarget: await this.stealthHandler.bindTarget(
                                tabId,
                                frameId,
                                context,
                                request?.documentId
                            ),
                        }
                    }
                    if (request?.deadline !== undefined) {
                        remainingNavigationTimeout(request.deadline)
                    }
                    // 原生关闭会终止页面观察，保留页面的动作仍需等待清理
                    if (
                        (mutating && !action.startsWith('tabs_')) ||
                        ['tabs_release', 'debugger_detach'].includes(action)
                    ) {
                        await this.browserEventHandler.waitForOwner(context, tabId)
                    }
                    const warnings: string[] = []
                    if (action === 'tabs_release' && this.debuggerManager.isAttached(tabId)) {
                        try {
                            await this.debuggerHandler.debuggerDetach({ tabId }, context)
                        } catch (error) {
                            warnings.push(
                                `debugger 清理失败：${error instanceof Error ? error.message : String(error)}`
                            )
                        }
                    }
                    assertActionActive(context)
                    const nativeType =
                        (params as { type?: string; params?: { type?: string } })?.type ??
                        (params as { params?: { type?: string } })?.params?.type
                    const cleanupInput = ['mouseReleased', 'keyUp', 'touchEnd', 'touchCancel'].includes(
                        nativeType ?? ''
                    )
                    const dialogHandling =
                        action === 'debugger_send' &&
                        (params as { method?: string })?.method === 'Page.handleJavaScriptDialog'
                    if (mutating && !action.startsWith('tabs_') && !cleanupInput && !dialogHandling) {
                        try {
                            this.browserEventHandler.controller(tabId, context).assertNativeReady()
                        } catch (error) {
                            if ((error as { code?: string }).code !== 'DIALOG_OPEN') {
                                throw error
                            }
                            throw new ExpectedOperationError(
                                JSON.stringify((error as { toJSON: () => unknown }).toJSON()),
                                false
                            )
                        }
                    }
                    if (
                        !action.startsWith('tabs_') &&
                        (mutating ||
                            PAGE_READS.has(action) ||
                            [
                                'challenge_inspect',
                                'viewport_metrics',
                                'check_actionability',
                                'screenshot',
                                'keyboard_focus',
                                'prepare_frame_evaluation',
                            ].includes(action))
                    ) {
                        await this.tabHandler.prepareWorkGroup(tabId, context)
                        assertActionActive(context)
                    }
                    await assertActionPage(context, tabId)
                    assertActionActive(context)
                    let result: unknown
                    let actionExecuted = true
                    try {
                        const controller =
                            mutating && !action.startsWith('tabs_')
                                ? this.browserEventHandler.controller(tabId, context)
                                : undefined
                        const native = handler(params, context)
                        result = controller
                            ? await controller.race(native).catch((error) => {
                                  if ((error as { code?: string }).code === 'DIALOG_OPEN') {
                                      throw new ExpectedOperationError(
                                          JSON.stringify({
                                              error: {
                                                  code: 'DIALOG_OPEN',
                                                  message: (error as Error).message,
                                                  context: (error as { context?: unknown }).context,
                                              },
                                          })
                                      )
                                  }
                                  throw error
                              })
                            : await native
                        if (action === 'tabs_close') {
                            forgetPageRevision(tabId)
                        }
                        if (action === 'tabs_release') {
                            if (
                                (result as { managedBefore: boolean }).managedBefore &&
                                !(await this.logEventHandler.flushAndUninstallConsoleHook(tabId))
                            ) {
                                warnings.push('console 监听清理失败，请检查 Extension 日志')
                            }
                            this.cleanupTab(tabId)
                            if (warnings.length) {
                                return { ...(result as object), warnings }
                            }
                        }
                        return result
                    } catch (error) {
                        actionExecuted = !(error instanceof ExpectedOperationError && error.actionExecuted === false)
                        throw error
                    } finally {
                        if (mutating && actionExecuted && action !== 'tabs_close') {
                            advancePageRevision(tabId)
                            if (action.startsWith('tabs_') || action === 'navigate') {
                                const info = result as
                                    | { id?: number; revision?: string; tab?: TabInfo; after?: TabInfo | null }
                                    | undefined
                                const after = info?.tab ?? info?.after ?? info
                                if (after?.id === tabId) {
                                    after.revision = pageRevision(tabId)
                                }
                            }
                        }
                    }
                },
                context
            )
        }
        assertActionActive(context)
        return handler(params, context)
    }

    async releaseBrowserEventOwner(owner: string): Promise<void> {
        await this.browserEventHandler.releaseOwner(owner)
    }

    async releaseKeyboardFocusOwner(owner: string): Promise<void> {
        await this.debuggerManager.releaseKeyboardFocusOwner(owner)
    }

    async refreshNativeRelations(): Promise<void> {
        await this.withActionLocks([-1], refreshManagedTabRelations)
    }

    /**
     * 清理 tab 关闭后的 per-tab 状态，防止内存泄漏
     */
    cleanupTab(tabId: number): void {
        this.logManager.cleanupTab(tabId)
        this.debuggerManager.cleanupTab(tabId)
        this.inputEventHandler.cleanupTab(tabId)
    }

    private withActionLocks<T>(tabIds: number[], action: () => Promise<T>, context?: ActionContext): Promise<T> {
        return withActionLocks(this.actionLocks, tabIds, action, context)
    }

    private registerActions() {
        // Tab 操作
        this.actions.set('page_snapshot', async (params) => {
            const tabId = (params as { tabId?: number } | null)?.tabId
            if (!Number.isSafeInteger(tabId) || tabId! < 0) {
                throw new ExpectedOperationError('page_snapshot 需要有效 tabId')
            }
            return { ...(await pageSnapshot(tabId!)), metadata: getManagedTabMetadata(tabId!) }
        })
        this.actions.set('tabs_list', this.tabHandler.tabsList.bind(this.tabHandler))
        this.actions.set('tabs_topology', this.tabHandler.tabsTopology.bind(this.tabHandler))
        this.actions.set('tabs_metadata', this.tabHandler.tabsMetadata.bind(this.tabHandler))
        this.actions.set('tabs_create', this.tabHandler.tabsCreate.bind(this.tabHandler))
        this.actions.set('tabs_close', this.tabHandler.tabsClose.bind(this.tabHandler))
        this.actions.set('tabs_activate', this.tabHandler.tabsActivate.bind(this.tabHandler))
        this.actions.set('tabs_activate_managed', this.tabHandler.tabsActivateManaged.bind(this.tabHandler))
        this.actions.set('tabs_adopt', this.tabHandler.tabsAdopt.bind(this.tabHandler))
        this.actions.set('tabs_release', this.tabHandler.tabsRelease.bind(this.tabHandler))
        this.actions.set('tabs_read_access', async (params, context) => {
            const { tabId, allow } = TabsReadAccessSchema.parse(params)
            if (!context.serverInstanceId) {
                throw new ExpectedOperationError('缺少服务器实例身份，未修改只读权限')
            }
            const waitForRead = <T>(read: Promise<T>) => waitForAction(read, context)
            const before = await waitForRead(pageSnapshot(tabId))
            const expected = {
                url: context.pageCondition?.expectedUrl ?? before.url,
                revision: context.pageCondition?.expectedRevision ?? before.revision,
                documentId: context.pageCondition?.documentId,
            }
            await setReadGrant(
                context.serverInstanceId,
                tabId,
                allow,
                expected,
                () => assertActionActive(context),
                waitForRead
            )
            const progress = { action: 'tabs_read_access', targetId: before.targetId }
            const checkConfirmation = () => assertActionActive(context, progress)
            try {
                const allowed = await hasReadGrant(context.serverInstanceId, tabId, checkConfirmation, waitForRead)
                if (allowed !== allow) {
                    throw new Error('当前页面或授权状态已变化')
                }
                return {
                    success: true,
                    targetId: before.targetId,
                    allowed,
                    managed: isManagedTab({ id: tabId }),
                    scope: 'ordinary-read',
                    serverInstanceId: context.serverInstanceId,
                    url: expected.url,
                    revision: expected.revision,
                }
            } catch (error) {
                checkConfirmation()
                throw new ExpectedOperationError(
                    JSON.stringify({
                        error: {
                            code: 'READ_ACCESS_NOT_OBSERVED',
                            message: `只读权限写入已确认，当前权限未验证：${error instanceof Error ? error.message : String(error)}`,
                            context: { ...progress, actionExecuted: true, actionStatus: 'partial', retryable: false },
                        },
                    })
                )
            }
        })
        this.actions.set('tabs_move', this.tabHandler.tabsMove.bind(this.tabHandler))
        this.actions.set('tabs_reorder', this.tabHandler.tabsReorder.bind(this.tabHandler))
        this.actions.set('tabs_pin', this.tabHandler.tabsPin.bind(this.tabHandler))
        this.actions.set('tabs_update', this.tabHandler.tabsUpdate.bind(this.tabHandler))
        this.actions.set('window_focus', this.tabHandler.windowFocus.bind(this.tabHandler))
        this.actions.set('window_resize', this.tabHandler.windowResize.bind(this.tabHandler))
        this.actions.set('window_update', this.tabHandler.windowUpdate.bind(this.tabHandler))
        this.actions.set('window_create', this.tabHandler.windowCreate.bind(this.tabHandler))
        this.actions.set('window_close', this.tabHandler.windowClose.bind(this.tabHandler))

        // 导航操作
        this.actions.set('navigate', this.navigationHandler.navigate.bind(this.navigationHandler))
        this.actions.set('go_back', this.navigationHandler.goBack.bind(this.navigationHandler))
        this.actions.set('go_forward', this.navigationHandler.goForward.bind(this.navigationHandler))
        this.actions.set('reload', this.navigationHandler.reload.bind(this.navigationHandler))

        // 页面内容
        this.actions.set('read_page', this.contentHandler.readPage.bind(this.contentHandler))
        this.actions.set('screenshot', this.contentHandler.screenshot.bind(this.contentHandler))
        this.actions.set('screenshot_document', this.contentHandler.screenshotDocument.bind(this.contentHandler))

        // DOM 操作
        this.actions.set('click', this.contentHandler.click.bind(this.contentHandler))
        this.actions.set('actionable_click', this.contentHandler.actionableClick.bind(this.contentHandler))
        this.actions.set('check_actionability', this.contentHandler.checkActionabilityAction.bind(this.contentHandler))
        this.actions.set('dispatch_input', this.contentHandler.dispatchInputAction.bind(this.contentHandler))
        this.actions.set('drag_and_drop', this.contentHandler.dragAndDropAction.bind(this.contentHandler))
        this.actions.set('get_computed_style', this.contentHandler.getComputedStyleAction.bind(this.contentHandler))
        this.actions.set('type', this.contentHandler.type.bind(this.contentHandler))
        this.actions.set('scroll', this.contentHandler.scroll.bind(this.contentHandler))
        this.actions.set('evaluate', this.contentHandler.evaluate.bind(this.contentHandler))
        this.actions.set('viewport_metrics', this.contentHandler.getViewportMetrics.bind(this.contentHandler))
        this.actions.set('challenge_inspect', this.contentHandler.inspectChallenge.bind(this.contentHandler))
        this.actions.set('find', this.contentHandler.find.bind(this.contentHandler))

        // 页面内容提取
        this.actions.set('get_text', this.contentHandler.getText.bind(this.contentHandler))
        this.actions.set('get_html', this.contentHandler.getHtml.bind(this.contentHandler))
        this.actions.set('get_html_with_images', this.contentHandler.getHtmlWithImages.bind(this.contentHandler))
        this.actions.set('get_attribute', this.contentHandler.getAttribute.bind(this.contentHandler))
        this.actions.set('get_metadata', this.contentHandler.getMetadata.bind(this.contentHandler))

        // Cookies
        this.actions.set('cookies_get', this.cookieHandler.cookiesGet.bind(this.cookieHandler))
        this.actions.set('cookies_set', this.cookieHandler.cookiesSet.bind(this.cookieHandler))
        this.actions.set('cookies_delete', this.cookieHandler.cookiesDelete.bind(this.cookieHandler))
        this.actions.set('cookies_clear', this.cookieHandler.cookiesClear.bind(this.cookieHandler))

        // Tab Groups
        this.actions.set('tabgroup_create', this.tabHandler.tabGroupCreate.bind(this.tabHandler))
        this.actions.set('tabgroup_add', this.tabHandler.tabGroupAdd.bind(this.tabHandler))
        this.actions.set('tabgroup_remove', this.tabHandler.tabGroupRemove.bind(this.tabHandler))
        this.actions.set('tabgroup_update', this.tabHandler.tabGroupUpdate.bind(this.tabHandler))
        this.actions.set('tabgroup_move', this.tabHandler.tabGroupMove.bind(this.tabHandler))

        // Debugger (CDP) 操作 - precise 模式
        this.actions.set('debugger_attach', this.debuggerHandler.debuggerAttach.bind(this.debuggerHandler))
        this.actions.set('debugger_detach', this.debuggerHandler.debuggerDetach.bind(this.debuggerHandler))
        this.actions.set('debugger_send', this.debuggerHandler.debuggerSend.bind(this.debuggerHandler))
        this.actions.set('upload_native', (params, context) =>
            this.debuggerHandler.uploadNativeFiles(params, context, this.frameResolver)
        )
        this.actions.set('keyboard_focus', this.debuggerHandler.keyboardFocus.bind(this.debuggerHandler))

        // 输入事件（通过 CDP）- precise 模式
        this.actions.set('input_key', this.inputEventHandler.inputKey.bind(this.inputEventHandler))
        this.actions.set('input_mouse', this.inputEventHandler.inputMouse.bind(this.inputEventHandler))
        this.actions.set('input_touch', this.inputEventHandler.inputTouch.bind(this.inputEventHandler))
        this.actions.set('input_type', this.inputEventHandler.inputType.bind(this.inputEventHandler))

        // 控制台日志
        this.actions.set('console_enable', this.logEventHandler.consoleEnable.bind(this.logEventHandler))
        this.actions.set('console_get', this.logEventHandler.consoleGet.bind(this.logEventHandler))
        this.actions.set('console_clear', this.logEventHandler.consoleClear.bind(this.logEventHandler))

        // 网络日志
        this.actions.set('network_enable', this.logEventHandler.networkEnable.bind(this.logEventHandler))
        this.actions.set('network_get', this.logEventHandler.networkGet.bind(this.logEventHandler))
        this.actions.set('network_clear', this.logEventHandler.networkClear.bind(this.logEventHandler))
        this.actions.set(
            'network_challenge_state',
            this.logEventHandler.networkChallengeState.bind(this.logEventHandler)
        )

        // 输入事件（JS 模拟）- stealth 模式
        this.actions.set('stealth_click', this.stealthHandler.stealthClick.bind(this.stealthHandler))
        this.actions.set('stealth_type', this.stealthHandler.stealthType.bind(this.stealthHandler))
        this.actions.set('stealth_key', this.stealthHandler.stealthKey.bind(this.stealthHandler))
        this.actions.set('stealth_mouse', this.stealthHandler.stealthMouse.bind(this.stealthHandler))

        // 反检测
        this.actions.set('stealth_inject', this.stealthHandler.stealthInject.bind(this.stealthHandler))

        // iframe 穿透
        this.actions.set('resolve_frame', this.frameResolver.resolveFrame.bind(this.frameResolver))
        this.actions.set('frame_visible_clip', this.frameResolver.frameVisibleClip.bind(this.frameResolver))
        this.actions.set('get_all_frames', this.frameResolver.getAllFrames.bind(this.frameResolver))
        this.actions.set('prepare_frame_evaluation', this.frameResolver.prepareFrameEvaluation.bind(this.frameResolver))
        this.actions.set('evaluate_in_frame', this.frameResolver.evaluateInFrame.bind(this.frameResolver))
    }
}
