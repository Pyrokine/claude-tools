/**
 * Extension Bridge
 *
 * 封装与 Chrome Extension 的通信，提供与 CDP 类似的接口
 * 使用 HTTP + WebSocket 实现
 */

import type {
    BrowserRequestContext,
    CookieScope,
    FrameSelection,
    SemanticTarget,
    UserActionKind,
} from '../core/browser-driver.js'
import {
    type ActionableClickResult,
    type BrowserTabGroupInfo,
    type BrowserTopology,
    type CookieFilter,
    DriverCapabilityError,
    type GroupManagementResult,
    type GroupPagesOptions,
    type IBrowserDriver,
    type ListedTarget,
    type ManagedPageResult,
    type MovePageOptions,
    type NewPageOptions,
    type NewTabResult,
    type NewWindowOptions,
    type PageManagementResult,
    type PageMetadata,
    type ResizeWindowOptions,
    type ScreenshotDocument,
    type ScreenshotOptions,
    type ScreenshotResult,
    type SetCookieParams,
    type StaleContextRetryPolicy,
    type TargetListOptions,
    type UpdateGroupOptions,
    type UpdatePageOptions,
} from '../core/browser-driver.js'
import { type BrowserEventAction, type EventCommand, eventRefTarget } from '../core/browser-events.js'
import {
    creationError,
    setErrorPageContext,
    setErrorSource,
    StructuredToolError,
    TargetNotFoundError,
} from '../core/errors.js'
import type { NativeUploadQuery, NativeUploadResult } from '../core/native-file-upload.js'
import { type ConsoleLogEntry, DEFAULT_TIMEOUT, type NetworkRequestEntry } from '../core/types.js'
import { remainingNavigationTimeout } from '../core/utils.js'
import { type ExtensionConnectionInfo, ExtensionHttpServer, isReadOnlyRpcAction } from './http-server.js'

/** RPC 传输余量（毫秒）：给网络往返和 Extension 处理留出的额外时间 */
const RPC_MARGIN = 5000
const CONDITIONAL_ACTIONS = new Set([
    'tabs_metadata',
    'tabs_close',
    'tabs_activate',
    'tabs_activate_managed',
    'tabs_adopt',
    'tabs_release',
    'tabs_read_access',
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
    'upload_native',
    'drag_and_drop',
    'type',
    'scroll',
    'evaluate',
    'evaluate_in_frame',
    'prepare_frame_evaluation',
    'debugger_send',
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
])

interface SimplePageState {
    url: string
    title: string
    managed?: boolean
    status?: string
}

interface ExtensionTabSummary extends Omit<ListedTarget, 'id'> {
    id: number
}

interface ExtensionGroupChangeResult extends Omit<GroupManagementResult, 'tabsBefore' | 'tabsAfter'> {
    tabsBefore: ExtensionTabSummary[]
    tabsAfter: ExtensionTabSummary[]
}

interface ExtensionManagedPageResult {
    success: boolean
    tab: ExtensionTabSummary
    managedBefore: boolean
    managedAfter: boolean
    warnings?: string[]
}

interface ExtensionPageChangeResult {
    success: boolean
    targetId?: string
    windowId?: number
    before?: ExtensionTabSummary | BrowserTopology['windows'][number] | null
    after?: ExtensionTabSummary | BrowserTopology['windows'][number] | null
}

export interface ExtensionBridgeOptions {
    port?: number
    timeout?: number
    requestContext?: () => BrowserRequestContext | undefined
}

export class ExtensionBridge implements IBrowserDriver {
    private httpServer: ExtensionHttpServer
    private currentTabId: number | null = null
    private browserEventTargets = new Set<string>()
    private currentFrameId: number = 0
    private currentFrameDocumentId: string | undefined
    private state: SimplePageState | null = null
    private pendingPageCondition: { targetId: string; expectedUrl?: string; expectedRevision?: string } | null = null

    constructor(private readonly options: ExtensionBridgeOptions = {}) {
        this.httpServer = new ExtensionHttpServer({
            port: options.port,
            autoPort: true,
            requestContext: options.requestContext,
        })
        this.httpServer.setActionConditionProvider((action, params) => {
            const context = this.options.requestContext?.()
            const condition = context ? context.pendingPageCondition : this.pendingPageCondition
            if (!condition || !CONDITIONAL_ACTIONS.has(action)) {
                return undefined
            }
            const tabId = (params as { tabId?: number } | null)?.tabId
            if (tabId === undefined || String(tabId) !== condition.targetId) {
                throw new DriverCapabilityError(
                    tabId === undefined
                        ? '无法确认条件动作的目标，未执行动作'
                        : '条件动作的目标与请求目标不一致，未执行动作',
                    {
                        targetId: condition.targetId,
                        ...(tabId === undefined
                            ? {}
                            : { actualTargetId: String(tabId), mismatchedConditions: ['targetId'] }),
                        actionExecuted: false,
                        actionStatus: 'not_started',
                        failureStage: 'precondition',
                        retryable: false,
                    }
                )
            }
            if (action !== 'prepare_frame_evaluation') {
                if (context) {
                    context.pendingPageCondition = null
                } else {
                    this.pendingPageCondition = null
                }
            }
            return {
                ...(condition.expectedUrl !== undefined ? { expectedUrl: condition.expectedUrl } : {}),
                ...(condition.expectedRevision !== undefined ? { expectedRevision: condition.expectedRevision } : {}),
            }
        })
    }

    async start(): Promise<void> {
        await this.httpServer.start()
    }

    async stop(): Promise<void> {
        await this.httpServer.stop()
    }

    isConnected(): boolean {
        return this.httpServer.isConnected()
    }

    /**
     * 等待连接建立
     * @param timeout 超时时间（毫秒），0 表示无限等待（默认）
     */
    async waitForConnection(timeout = 0): Promise<boolean> {
        return this.httpServer.waitForConnection(timeout, this.options.requestContext?.()?.signal)
    }

    getPort(): number {
        return this.httpServer.getPort()
    }

    getConnectionInfo(): ExtensionConnectionInfo {
        return this.httpServer.getConnectionInfo()
    }

    // ==================== Tab 操作 ====================

    async listTabs(timeout?: number, options?: TargetListOptions): Promise<ExtensionTabSummary[]> {
        const currentTabId = this.currentTabId
        const result = await this.httpServer.sendCommand('tabs_list', {}, timeout)
        const tabs = result as ExtensionTabSummary[]
        if (
            options?.preserveDefaultTarget !== true &&
            currentTabId !== null &&
            this.currentTabId === currentTabId &&
            !tabs.some((tab) => tab.id === currentTabId)
        ) {
            this.setCurrentTargetId(null)
        }
        return tabs
    }

    async listWindows(timeout?: number, options?: TargetListOptions): Promise<BrowserTopology> {
        const currentTabId = this.currentTabId
        const result = await this.httpServer.sendCommand('tabs_topology', {}, timeout)
        const topology = result as BrowserTopology
        const windows = topology.windows.map((window) => ({
            ...window,
            tabs: window.tabs.map((tab) => ({
                ...tab,
                targetId: String(tab.id),
                type: tab.type ?? 'page',
            })),
        }))
        if (Object.hasOwn(topology, 'groups') && !Array.isArray(topology.groups)) {
            throw new Error('Extension tabs_topology 返回的 groups 必须是数组')
        }
        const groups = topology.groups?.map((group) => {
            if (!group || typeof group !== 'object') {
                throw new Error('Extension tabs_topology 返回了无效分组')
            }
            const summary = group as Partial<BrowserTabGroupInfo>
            if (!Object.hasOwn(summary, 'tabIds') && !Object.hasOwn(summary, 'targetIds')) {
                if (!Number.isSafeInteger(summary.id) || !Number.isSafeInteger(summary.windowId)) {
                    throw new Error('Extension tabs_topology 的旧版分组缺少有效 id 或 windowId')
                }
                const members = windows
                    .filter((window) => window.id === summary.windowId)
                    .flatMap((window) => window.tabs)
                    .filter((tab) => tab.groupId === summary.id)
                if (members.some((tab) => !Number.isSafeInteger(tab.id))) {
                    throw new Error('Extension tabs_topology 的分组成员包含无效 tab ID')
                }
                return {
                    ...group,
                    tabIds: members.map((tab) => tab.id as number),
                    targetIds: members.map((tab) => tab.targetId),
                    index: group.index ?? members[0]?.index,
                }
            }
            if (!Array.isArray(group.tabIds) || !Array.isArray(group.targetIds)) {
                throw new Error('Extension tabs_topology 的分组成员必须同时提供 tabIds 和 targetIds 数组')
            }
            return group
        })
        if (
            options?.preserveDefaultTarget !== true &&
            currentTabId !== null &&
            this.currentTabId === currentTabId &&
            !windows.some((window) => window.tabs.some((tab) => tab.id === currentTabId))
        ) {
            this.setCurrentTargetId(null)
        }
        return { ...topology, windows, ...(groups === undefined ? {} : { groups }) }
    }

    /** IBrowserDriver 接口：列出所有 tab，统一为 ListedTarget 形式（id 字符串化以保持跨 driver 兼容） */
    async listTargets(timeout?: number, options?: TargetListOptions): Promise<ListedTarget[]> {
        const tabs = await this.listTabs(timeout, options)
        return tabs.map((tab) => this.tabToTarget(tab))
    }

    async createTab(url?: string, timeout?: number, options: NewPageOptions = {}): Promise<ExtensionTabSummary> {
        const rpcTimeout = (timeout ?? 30000) + RPC_MARGIN
        const result = await this.httpServer
            .sendCommand(
                'tabs_create',
                {
                    url,
                    active: false,
                    ...options,
                    sourceTabId: this.currentTabId ?? undefined,
                    waitUntil: 'load',
                    timeout,
                },
                rpcTimeout
            )
            .catch((error: unknown) => {
                throw creationError(error, {
                    action: 'tabs_create',
                    createdTargetId: null,
                    managed: null,
                    actionExecuted: 'unknown',
                    actionStatus: 'unknown',
                    failureStage: 'rpc',
                })
            })
        const tab = result as ExtensionTabSummary
        // 自动切换到新创建的 tab，后续操作立即生效
        this.currentTabId = tab.id
        this.updateState(tab)
        return tab
    }

    /** IBrowserDriver 接口：新建页面（targetId 为字符串化的 chrome tab id） */
    async newPage(url?: string, timeout?: number, options?: NewPageOptions): Promise<NewTabResult> {
        const tab = await this.createTab(url, timeout, options)
        return {
            ...this.tabToTarget(tab),
            targetId: String(tab.id),
            url: tab.url,
            title: tab.title,
            type: 'page',
            managed: tab.managed,
        }
    }

    async closeTab(tabId: number): Promise<PageManagementResult> {
        const result = (await this.httpServer.sendCommand('tabs_close', { tabId })) as ExtensionPageChangeResult
        if (this.currentTabId === tabId) {
            this.currentTabId = null
            this.state = null
        }
        return this.normalizePageChange(result)
    }

    /** IBrowserDriver 接口：只能关闭明确指定的 tab */
    async closePage(targetId: string): Promise<PageManagementResult> {
        if (!targetId) {
            throw new DriverCapabilityError('closePage 需要显式 targetId，未关闭页面')
        }
        return this.closeTab(this.parseTargetId(targetId))
    }

    async setPageMetadata(
        targetId: string,
        updates: { taskHint?: string | null; note?: string | null }
    ): Promise<PageMetadata> {
        return (await this.httpServer.sendCommand('tabs_metadata', {
            tabId: this.parseTargetId(targetId),
            ...updates,
        })) as PageMetadata
    }

    async setReadAccess(targetId: string, allow: boolean): Promise<Record<string, unknown>> {
        return (await this.httpServer.sendCommand('tabs_read_access', {
            tabId: this.parseTargetId(targetId),
            allow,
        })) as Record<string, unknown>
    }

    async adoptPage(targetId: string): Promise<ManagedPageResult> {
        const tabId = this.parseTargetId(targetId)
        const result = (await this.httpServer.sendCommand('tabs_adopt', { tabId })) as ExtensionManagedPageResult
        this.currentTabId = result.tab.id
        this.updateState(result.tab)
        return {
            target: this.tabToTarget(result.tab),
            managedBefore: result.managedBefore,
            managedAfter: result.managedAfter,
        }
    }

    async releasePage(targetId: string): Promise<ManagedPageResult> {
        const tabId = this.parseTargetId(targetId)
        const result = (await this.httpServer.sendCommand('tabs_release', { tabId })) as ExtensionManagedPageResult
        if (this.currentTabId === result.tab.id) {
            this.currentTabId = null
            this.state = null
        }
        return {
            target: this.tabToTarget(result.tab),
            managedBefore: result.managedBefore,
            managedAfter: result.managedAfter,
            ...(result.warnings?.length ? { warnings: result.warnings } : {}),
        }
    }

    async movePage(targetId: string, options: MovePageOptions): Promise<PageManagementResult> {
        const tabId = this.parseTargetId(targetId)
        const result = (await this.httpServer.sendCommand('tabs_move', {
            tabId,
            windowId: options.windowId,
            index: options.index,
            active: options.activate,
        })) as ExtensionPageChangeResult
        return this.normalizePageChange(result)
    }

    async updatePage(targetId: string, options: UpdatePageOptions): Promise<PageManagementResult> {
        const tabId = this.parseTargetId(targetId)
        const result = (await this.httpServer.sendCommand('tabs_update', {
            tabId,
            ...options,
        })) as ExtensionPageChangeResult
        const after = result.after as ExtensionTabSummary | undefined
        if (this.currentTabId === tabId && after) {
            this.updateState(after)
        }
        return this.normalizePageChange(result)
    }

    async groupPages(targetIds: string[], options: GroupPagesOptions): Promise<GroupManagementResult> {
        const tabIds = targetIds.map((id) => this.parseTargetId(id))
        if (
            options.groupId !== undefined &&
            [options.windowId, options.title, options.color, options.collapsed].some((value) => value !== undefined)
        ) {
            throw new DriverCapabilityError(
                '加入已有分组仅接受页面列表与 groupId；修改分组请用 updateGroup/moveGroup，未执行'
            )
        }
        const result =
            options.groupId !== undefined
                ? await this.httpServer.sendCommand('tabgroup_add', { tabIds, groupId: options.groupId })
                : await this.httpServer.sendCommand('tabgroup_create', { tabIds, ...options })
        return this.normalizeGroupChange(result as ExtensionGroupChangeResult)
    }

    async ungroupPages(targetIds: string[]): Promise<GroupManagementResult> {
        const result = await this.httpServer.sendCommand('tabgroup_remove', {
            tabIds: targetIds.map((id) => this.parseTargetId(id)),
        })
        return this.normalizeGroupChange(result as ExtensionGroupChangeResult)
    }

    async updateGroup(groupId: number, options: UpdateGroupOptions): Promise<GroupManagementResult> {
        const result = await this.httpServer.sendCommand('tabgroup_update', { groupId, ...options })
        return this.normalizeGroupChange(result as ExtensionGroupChangeResult)
    }

    async moveGroup(
        groupId: number,
        options: Pick<MovePageOptions, 'windowId' | 'index'>
    ): Promise<GroupManagementResult> {
        const result = await this.httpServer.sendCommand('tabgroup_move', { groupId, ...options })
        return this.normalizeGroupChange(result as ExtensionGroupChangeResult)
    }

    async reorderPage(targetId: string, index: number): Promise<PageManagementResult> {
        const tabId = this.parseTargetId(targetId)
        const result = (await this.httpServer.sendCommand('tabs_reorder', {
            tabId,
            index,
        })) as ExtensionPageChangeResult
        return this.normalizePageChange(result)
    }

    async pinPage(targetId: string, pinned: boolean): Promise<PageManagementResult> {
        const tabId = this.parseTargetId(targetId)
        const result = (await this.httpServer.sendCommand('tabs_pin', { tabId, pinned })) as ExtensionPageChangeResult
        return this.normalizePageChange(result)
    }

    async focusWindow(windowId: number): Promise<PageManagementResult> {
        const result = (await this.httpServer.sendCommand('window_focus', { windowId })) as ExtensionPageChangeResult
        return this.normalizePageChange(result)
    }

    async resizeWindow(windowId: number, options: ResizeWindowOptions): Promise<PageManagementResult> {
        const result = (await this.httpServer.sendCommand('window_resize', {
            windowId,
            ...options,
        })) as ExtensionPageChangeResult
        return this.normalizePageChange(result)
    }

    async updateWindow(windowId: number, options: ResizeWindowOptions): Promise<PageManagementResult> {
        const result = (await this.httpServer.sendCommand('window_update', {
            windowId,
            ...options,
        })) as ExtensionPageChangeResult
        return this.normalizePageChange(result)
    }

    async newWindow(options: NewWindowOptions): Promise<PageManagementResult> {
        const { targetId, ...properties } = options
        const tabId = targetId !== undefined ? this.parseTargetId(targetId) : undefined
        const result = (await this.httpServer
            .sendCommand('window_create', {
                ...properties,
                ...(tabId !== undefined ? { tabId } : {}),
            })
            .catch((error: unknown) => {
                throw creationError(error, {
                    action: 'window_create',
                    createdTargetId: null,
                    managed: null,
                    actionExecuted: 'unknown',
                    actionStatus: 'unknown',
                    failureStage: 'rpc',
                })
            })) as ExtensionPageChangeResult
        if (result.targetId) {
            this.currentTabId = this.parseTargetId(result.targetId)
            const after = result.after as BrowserTopology['windows'][number] | undefined
            const tab = after?.tabs.find((item) => String(item.id) === result.targetId)
            if (tab) {
                this.updateState(tab)
            }
        }
        return this.normalizePageChange(result)
    }

    async closeWindow(windowId: number): Promise<PageManagementResult> {
        const result = (await this.httpServer.sendCommand('window_close', { windowId })) as ExtensionPageChangeResult
        const before = result.before as BrowserTopology['windows'][number] | undefined
        if (before?.tabs.some((tab) => tab.id === this.currentTabId)) {
            this.currentTabId = null
            this.state = null
        }
        return this.normalizePageChange(result)
    }

    async activatePageWithAffected(targetId: string): Promise<PageManagementResult> {
        const tabId = this.parseTargetId(targetId)
        const result = (await this.httpServer.sendCommand('tabs_activate_managed', {
            tabId,
        })) as ExtensionPageChangeResult
        this.currentTabId = tabId
        const after = result.after as ExtensionTabSummary | undefined
        if (after) {
            this.updateState(after)
        }
        return this.normalizePageChange(result)
    }

    async activateTab(tabId: number): Promise<void> {
        const result = await this.httpServer.sendCommand('tabs_activate', { tabId })
        const tab = result as ExtensionTabSummary
        this.currentTabId = tab.id
        this.updateState(tab)
    }

    /** IBrowserDriver 接口：激活页面（切到前台） */
    async activatePage(targetId: string): Promise<void> {
        const tabId = this.parseTargetId(targetId)
        await this.activateTab(tabId)
    }

    /** IBrowserDriver 接口：选择操作目标 tab（不切换前台，只设置当前 currentTabId） */
    async selectPage(targetId: string, timeout?: number): Promise<void> {
        const tabId = this.parseTargetId(targetId)
        const deadline = timeout === undefined ? undefined : Date.now() + timeout
        const tabs = await this.listTabs(timeout)
        if (deadline !== undefined) {
            remainingNavigationTimeout(deadline)
        }
        const tab = tabs.find((item) => item.id === tabId)
        if (!tab) {
            throw new DriverCapabilityError(`Tab ${targetId} 不存在，请先 browse(action="list") 查看可用页面`)
        }
        this.currentTabId = tab.id
        this.updateState(tab)
    }

    /** IBrowserDriver 接口：获取当前操作目标 ID（chrome tab id 的字符串形式） */
    getCurrentTargetId(): string | null {
        return this.currentTabId !== null ? String(this.currentTabId) : null
    }

    async getPageSnapshot(
        targetId: string,
        timeout?: number
    ): Promise<{ targetId: string; url: string; revision: string | null; warning?: string }> {
        const tabId = this.parseTargetId(targetId)
        const deadline = timeout === undefined ? undefined : Date.now() + timeout
        try {
            return (await this.httpServer.sendCommand('page_snapshot', { tabId }, timeout)) as {
                targetId: string
                url: string
                revision: string
            }
        } catch (error) {
            if (error instanceof Error && error.message === 'Unknown action: page_snapshot') {
                const tabs = await this.listTabs(
                    deadline === undefined ? undefined : remainingNavigationTimeout(deadline),
                    { preserveDefaultTarget: true }
                )
                if (deadline !== undefined) {
                    remainingNavigationTimeout(deadline)
                }
                const tab = tabs.find((item) => item.id === tabId)
                if (!tab) {
                    throw new TargetNotFoundError(targetId)
                }
                return {
                    targetId,
                    url: tab.url,
                    revision: null,
                    warning: '当前 Extension 不支持页面 revision 或原子页面条件，仅返回当前 URL',
                }
            }
            if (
                error instanceof Error &&
                (error.message === `No tab with id: ${tabId}` || error.message === `No tab with id: ${tabId}.`)
            ) {
                const missing = new TargetNotFoundError(targetId)
                missing.context.nativeMessage = error.message
                throw missing
            }
            throw error
        }
    }

    setPageCondition(condition: { targetId: string; expectedUrl?: string; expectedRevision?: string } | null): void {
        const context = this.options.requestContext?.()
        if (context) {
            context.pendingPageCondition = condition
        } else {
            this.pendingPageCondition = condition
        }
    }

    /** IBrowserDriver 接口：设置当前操作目标 ID */
    setCurrentTargetId(targetId: string | null): void {
        this.currentTabId = targetId !== null ? this.parseTargetId(targetId) : null
        if (targetId === null) {
            this.state = null
        }
    }

    async navigate(url: string, options?: { wait?: string; timeout?: number }): Promise<void> {
        const result = await this.sendBudgetedCommand(
            'navigate',
            {
                tabId: this.requireCurrentTabId(),
                url,
                waitUntil: options?.wait ?? 'load',
            },
            options?.timeout
        )
        const tab = result as ExtensionTabSummary
        this.currentTabId = tab.id
        this.updateState(tab)
    }

    // ==================== 导航操作 ====================

    async goBack(timeout?: number): Promise<{ url: string; title: string; navigated: boolean }> {
        const result = (await this.sendBudgetedCommand(
            'go_back',
            {
                tabId: this.requireCurrentTabId(),
                waitUntil: 'load',
            },
            timeout
        )) as { url: string; title: string; navigated: boolean }
        this.updateState(result)
        return result
    }

    async goForward(timeout?: number): Promise<{ url: string; title: string; navigated: boolean }> {
        const result = (await this.sendBudgetedCommand(
            'go_forward',
            {
                tabId: this.requireCurrentTabId(),
                waitUntil: 'load',
            },
            timeout
        )) as { url: string; title: string; navigated: boolean }
        this.updateState(result)
        return result
    }

    async reload(ignoreCache = false, waitUntil?: string, timeout?: number): Promise<void> {
        const result = await this.sendBudgetedCommand(
            'reload',
            {
                tabId: this.requireCurrentTabId(),
                ignoreCache,
                waitUntil: waitUntil ?? 'load',
            },
            timeout
        )
        this.updateState(result as ExtensionTabSummary)
    }

    async readPage(options?: {
        filter?: string
        depth?: number
        maxLength?: number
        refId?: string
    }): Promise<{ pageContent: string; viewport: { width: number; height: number }; error?: string }> {
        return (await this.httpServer.sendCommand('read_page', {
            tabId: this.requireCurrentTabId(),
            frameId: this.currentFrameId || undefined,
            ...options,
        })) as { pageContent: string; viewport: { width: number; height: number }; error?: string }
    }

    // ==================== 页面内容 ====================

    async click(refId: string, timeout?: number, modifiers = 0): Promise<void> {
        const result = (await this.httpServer.sendCommand(
            'click',
            {
                tabId: this.requireCurrentTabId(),
                frameId: this.currentFrameId || undefined,
                refId,
                modifiers,
            },
            timeout
        )) as { success: boolean; error?: string }

        if (!result.success) {
            throw new Error(result.error || 'Click failed')
        }
    }

    // ==================== DOM 操作 ====================

    async actionableClick(
        refId: string,
        force?: boolean,
        timeout?: number,
        modifiers = 0
    ): Promise<ActionableClickResult> {
        return (await this.httpServer.sendCommand(
            'actionable_click',
            {
                tabId: this.requireCurrentTabId(),
                frameId: this.currentFrameId || undefined,
                refId,
                force: force ?? false,
                modifiers,
            },
            timeout
        )) as ActionableClickResult
    }

    async checkActionability(refId: string, timeout?: number): Promise<ActionableClickResult> {
        const result = (await this.httpServer.sendCommand(
            'check_actionability',
            { tabId: this.requireCurrentTabId(), frameId: this.currentFrameId || undefined, refId },
            timeout
        )) as ActionableClickResult & { actionable?: boolean }
        return { ...result, success: result.success ?? result.actionable === true }
    }

    async dispatchInput(refId: string, text: string): Promise<{ success: boolean; error?: string }> {
        const result = await this.httpServer.sendCommand('dispatch_input', {
            tabId: this.requireCurrentTabId(),
            frameId: this.currentFrameId || undefined,
            refId,
            text,
        })
        if (!result || typeof result !== 'object' || !('success' in result) || typeof result.success !== 'boolean') {
            throw new StructuredToolError(
                'ACTION_RESULT_INVALID',
                'controlled 输入已派发，但未返回有效的动作结果',
                '独立读取目标实际文本后再决定下一步，工具不会重放输入',
                { actionExecuted: 'unknown', actionStatus: 'unknown', retryable: false, failureStage: 'script_result' }
            )
        }
        return result as { success: boolean; error?: string }
    }

    async uploadNativeFiles(query: NativeUploadQuery, files: string[], timeout: number): Promise<NativeUploadResult> {
        const result = (await this.httpServer.sendCommand(
            'upload_native',
            {
                tabId: this.requireCurrentTabId(),
                frameId: this.currentFrameId,
                documentId: this.currentFrameDocumentId,
                query,
                files,
            },
            timeout,
            'input'
        )) as NativeUploadResult | null
        if (
            (result?.selectionStatus === 'observed' && Array.isArray(result.files)) ||
            (result?.selectionStatus === 'unavailable' && typeof result.selectionWarning === 'string')
        ) {
            return result
        }
        throw new StructuredToolError(
            'UPLOAD_RESULT_UNKNOWN',
            '原生选文件请求未返回有效结果',
            '核对页面上的文件选择和站点收件状态后再决定下一步',
            { actionExecuted: 'unknown', actionStatus: 'unknown', retryable: false }
        )
    }

    async dragAndDrop(
        srcRefId: string,
        dstRefId: string
    ): Promise<{ success: boolean; error?: string; code?: string }> {
        return (await this.httpServer.sendCommand('drag_and_drop', {
            tabId: this.requireCurrentTabId(),
            frameId: this.currentFrameId || undefined,
            srcRefId,
            dstRefId,
        })) as { success: boolean; error?: string; code?: string }
    }

    async getComputedStyle(refId: string, prop: string): Promise<string | null> {
        return (await this.httpServer.sendCommand('get_computed_style', {
            tabId: this.requireCurrentTabId(),
            frameId: this.currentFrameId || undefined,
            refId,
            prop,
        })) as string | null
    }

    async type(refId: string, text: string, clear = false): Promise<void> {
        const result = (await this.httpServer.sendCommand('type', {
            tabId: this.requireCurrentTabId(),
            frameId: this.currentFrameId || undefined,
            refId,
            text,
            clear,
        })) as { success: boolean; error?: string }

        if (!result.success) {
            throw new Error(result.error || 'Type failed')
        }
    }

    /** IBrowserDriver 接口别名（避开与字段名冲突的命名歧义） */
    typeRef(refId: string, text: string, clear = false): Promise<void> {
        return this.type(refId, text, clear)
    }

    async scroll(x: number, y: number, refId?: string): Promise<void> {
        await this.httpServer.sendCommand('scroll', {
            tabId: this.requireCurrentTabId(),
            frameId: this.currentFrameId || undefined,
            x,
            y,
            refId,
        })
    }

    /** IBrowserDriver 接口别名 */
    scrollAt(x: number, y: number, refId?: string): Promise<void> {
        return this.scroll(x, y, refId)
    }

    async evaluate(code: string, _args?: unknown[], timeout?: number, userAction?: UserActionKind): Promise<unknown> {
        // _args 参数仅满足 IBrowserDriver 接口签名；ExtensionBridge 不消费 args（stealth 路径上层已字符串拼接）
        const rpcTimeout = timeout !== undefined ? timeout + RPC_MARGIN : undefined
        const result = (await this.httpServer.sendCommand(
            'evaluate',
            {
                tabId: this.requireCurrentTabId(),
                frameId: this.currentFrameId || undefined,
                code,
                timeout,
                deadline: Date.now() + (timeout ?? DEFAULT_TIMEOUT),
            },
            rpcTimeout,
            userAction
        )) as {
            success: boolean
            result?: string
            error?: string
            errorMessage?: string
            errorSource?: 'page' | 'context' | 'output'
            errorCode?: 'CSP_BLOCKED' | 'NON_SERIALIZABLE_EVALUATE_RESULT'
            actionExecuted?: false
        }
        const outputError = (
            message: string,
            suggestion: string,
            context: Record<string, unknown>,
            cause?: unknown
        ): StructuredToolError => {
            const error = new StructuredToolError('NON_SERIALIZABLE_EVALUATE_RESULT', message, suggestion, {
                ...context,
                ...(result.errorMessage !== undefined ? { originalOutputError: result.errorMessage } : {}),
                actionExecuted: true,
                actionStatus: 'completed',
                failureStage: 'output',
                retryable: false,
            })
            if (cause !== undefined) {
                Object.defineProperty(error, 'cause', { value: cause, configurable: true, writable: true })
            }
            if (userAction === undefined) {
                setErrorPageContext(error, { contextPhase: 'preparation' })
            }
            return error
        }

        if (!result.success) {
            if (result.errorSource === 'context' && result.actionExecuted === false) {
                throw setErrorSource(
                    new StructuredToolError(
                        result.errorCode ?? 'UNKNOWN_ERROR',
                        result.error ?? 'Script compilation failed',
                        result.errorCode === 'CSP_BLOCKED'
                            ? '可使用 evaluate 的 mode="precise" 执行脚本；当前脚本未执行'
                            : '请检查脚本语法，当前脚本未执行',
                        {
                            actionExecuted: false,
                            actionStatus: 'not_started',
                            failureStage: 'context',
                            retryable: false,
                            phase: 'compile',
                        }
                    ),
                    'context'
                )
            }
            if (result.errorSource === 'output') {
                if (result.errorCode === 'NON_SERIALIZABLE_EVALUATE_RESULT') {
                    throw outputError(result.error ?? 'evaluate 输出处理失败', '请检查返回值及页面的 JSON 序列化行为', {
                        error: result.error,
                        detailSerializationFailed: true,
                    })
                }
                let detail: { message: string; suggestion: string; context: Record<string, unknown> }
                try {
                    const value = JSON.parse(result.error!)?.error as
                        | {
                              message?: unknown
                              suggestion?: unknown
                              context?: unknown
                          }
                        | undefined
                    if (
                        typeof value?.message !== 'string' ||
                        typeof value.suggestion !== 'string' ||
                        !value.context ||
                        typeof value.context !== 'object' ||
                        Array.isArray(value.context)
                    ) {
                        // noinspection ExceptionCaughtLocallyJS -- preserve the output-error parsing stage
                        throw new TypeError('浏览器返回的 evaluate 输出错误详情格式无效')
                    }
                    detail = {
                        message: value.message,
                        suggestion: value.suggestion,
                        context: value.context as Record<string, unknown>,
                    }
                } catch (error) {
                    throw outputError(
                        `evaluate 输出错误详情解析失败: ${error}`,
                        '请检查页面的 JSON 序列化行为',
                        {
                            error: result.error,
                            detailParsingError: String(error),
                        },
                        error
                    )
                }
                throw outputError(detail.message, detail.suggestion, detail.context)
            }
            const error = new Error(result.error ?? 'Evaluate failed')
            throw result.errorSource === 'page' ? setErrorSource(error, 'page') : error
        }

        if (result.result === undefined) {
            return undefined
        }
        try {
            if (typeof result.result !== 'string') {
                // noinspection ExceptionCaughtLocallyJS -- preserve the output-error parsing stage
                throw new TypeError('浏览器返回的 evaluate 结果不是 JSON 字符串')
            }
            return JSON.parse(result.result)
        } catch (err) {
            throw outputError(
                `evaluate 结果 JSON 解析失败: ${err}`,
                '请返回可 JSON 序列化的简单数据，并检查页面的 JSON 序列化行为',
                { error: String(err) },
                err
            )
        }
    }

    async find(
        selector?: string,
        text?: string,
        xpath?: string,
        timeout?: number,
        semanticOrPointOrMatchIndex?: SemanticTarget | { x: number; y: number } | number,
        matchIndex?: number,
        coordinateSpace?: 'viewport' | 'frame'
    ): Promise<
        Array<{
            refId: string
            tag: string
            text: string
            rect: { x: number; y: number; width: number; height: number }
        }>
    > {
        const point =
            typeof semanticOrPointOrMatchIndex === 'object' && 'x' in semanticOrPointOrMatchIndex
                ? semanticOrPointOrMatchIndex
                : undefined
        const semantic =
            typeof semanticOrPointOrMatchIndex === 'object' && !('x' in semanticOrPointOrMatchIndex)
                ? semanticOrPointOrMatchIndex
                : undefined
        matchIndex = typeof semanticOrPointOrMatchIndex === 'number' ? semanticOrPointOrMatchIndex : matchIndex
        return (await this.httpServer.sendCommand(
            'find',
            {
                tabId: this.requireCurrentTabId(),
                frameId: this.currentFrameId || undefined,
                selector,
                text,
                xpath,
                point,
                semantic,
                matchIndex,
                coordinateSpace,
            },
            timeout
        )) as Array<{
            refId: string
            tag: string
            text: string
            rect: { x: number; y: number; width: number; height: number }
        }>
    }

    async getText(selector?: string, refId?: string): Promise<string> {
        const result = (await this.httpServer.sendCommand('get_text', {
            tabId: this.requireCurrentTabId(),
            frameId: this.currentFrameId || undefined,
            selector,
            refId,
        })) as { text: string }
        return result.text
    }

    async getHtml(selector?: string, outer = true, refId?: string): Promise<string> {
        const result = (await this.httpServer.sendCommand('get_html', {
            tabId: this.requireCurrentTabId(),
            frameId: this.currentFrameId || undefined,
            selector,
            outer,
            refId,
        })) as { html: string }
        return result.html
    }

    getPageHtml(selector?: string, outer = true): Promise<string> {
        return this.getHtml(selector, outer)
    }

    getPageText(selector?: string): Promise<string> {
        return this.getText(selector)
    }

    async getConsoleLogs(
        options: { level?: string; pattern?: string; clear?: boolean } = {}
    ): Promise<ConsoleLogEntry[]> {
        const messages = await this.consoleGet(options)
        return messages as ConsoleLogEntry[]
    }

    async getNetworkRequests(options: { urlPattern?: string; clear?: boolean } = {}): Promise<NetworkRequestEntry[]> {
        const requests = await this.networkGet(options)
        return requests as NetworkRequestEntry[]
    }

    async getChallengeState(): Promise<boolean> {
        const result = (await this.httpServer.sendCommand('network_challenge_state', {
            tabId: this.requireCurrentTabId(),
        })) as { challengeRequired: boolean }
        return result.challengeRequired
    }

    async getScreenshotDocument(timeout?: number): Promise<ScreenshotDocument> {
        return (await this.httpServer.sendCommand(
            'screenshot_document',
            {
                tabId: this.requireCurrentTabId(),
                frameId: this.currentFrameId || undefined,
                frameDocumentId: this.currentFrameDocumentId,
            },
            timeout
        )) as ScreenshotDocument
    }

    async screenshot(options?: ScreenshotOptions, timeout?: number): Promise<ScreenshotResult> {
        return (await this.httpServer.sendCommand(
            'screenshot',
            { tabId: this.requireCurrentTabId(), frameId: this.currentFrameId || undefined, ...options },
            timeout
        )) as ScreenshotResult
    }

    async getHtmlWithImages(
        selector?: string,
        outer = true,
        refId?: string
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
        return (await this.httpServer.sendCommand('get_html_with_images', {
            tabId: this.requireCurrentTabId(),
            frameId: this.currentFrameId || undefined,
            selector,
            outer,
            refId,
        })) as {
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
        }
    }

    async getAttribute(
        selector: string | undefined,
        refId: string | undefined,
        attribute: string
    ): Promise<string | null> {
        const result = (await this.httpServer.sendCommand('get_attribute', {
            tabId: this.requireCurrentTabId(),
            frameId: this.currentFrameId || undefined,
            selector,
            refId,
            attribute,
        })) as { value: string | null }
        return result.value
    }

    async getMetadata(): Promise<Record<string, unknown>> {
        return (await this.httpServer.sendCommand('get_metadata', {
            tabId: this.requireCurrentTabId(),
            frameId: this.currentFrameId || undefined,
        })) as Record<string, unknown>
    }

    async getFrames(): Promise<Record<string, unknown>> {
        return (await this.httpServer.sendCommand('get_all_frames', {
            tabId: this.requireCurrentTabId(),
        })) as Record<string, unknown>
    }

    async getCookies(filter?: CookieFilter): Promise<
        Array<{
            name: string
            value: string
            domain: string
            path: string
            httpOnly: boolean
            secure: boolean
            sameSite?: string
            expirationDate?: number
            session?: boolean
        }>
    > {
        return (await this.httpServer.sendCommand('cookies_get', filter ?? {})) as Array<{
            name: string
            value: string
            domain: string
            path: string
            httpOnly: boolean
            secure: boolean
            sameSite?: string
            expirationDate?: number
            session?: boolean
        }>
    }

    // ==================== Cookies ====================

    async setCookie(params: SetCookieParams): Promise<void> {
        const sameSiteMap: Record<string, string> = { None: 'no_restriction', Lax: 'lax', Strict: 'strict' }
        const chromeSameSite = params.sameSite ? (sameSiteMap[params.sameSite] ?? params.sameSite) : undefined
        const url = params.url ?? this.state?.url ?? 'http://localhost'
        await this.httpServer.sendCommand('cookies_set', {
            ...params,
            url,
            ...(chromeSameSite !== undefined && { sameSite: chromeSameSite }),
        })
    }

    async deleteCookie(url: string, name: string, scope?: CookieScope): Promise<void> {
        await this.httpServer.sendCommand('cookies_delete', { url, name, ...scope })
    }

    async clearCookies(filter?: CookieFilter): Promise<{ count: number }> {
        return (await this.httpServer.sendCommand('cookies_clear', filter ?? {})) as { count: number }
    }

    async browserEvents(
        action: BrowserEventAction,
        command: EventCommand,
        targetId?: string,
        timeout?: number
    ): Promise<Record<string, unknown>> {
        const refTarget = command.ref ? eventRefTarget(command.ref) : undefined
        if (refTarget && (refTarget.backend !== 'extension' || (targetId && refTarget.targetId !== targetId))) {
            throw new DriverCapabilityError('Browser event ref target mismatch')
        }
        const id = refTarget?.targetId ?? targetId ?? this.getCurrentTargetId()
        if (!id || !/^\d+$/.test(id)) {
            throw new DriverCapabilityError('Browser events require an explicit target or observed ref')
        }
        const result = (await this.httpServer.sendCommand(
            'browser_events',
            { tabId: Number(id), action, command },
            timeout
        )) as Record<string, unknown>
        this.browserEventTargets.add(id)
        return result
    }

    hasBrowserEventObservation(targetId?: string): boolean {
        const id = targetId ?? this.getCurrentTargetId()
        return id !== null && id !== undefined && this.browserEventTargets.has(id)
    }

    async browserFetchCommand(method: string, params?: Record<string, unknown>, targetId?: string): Promise<unknown> {
        const id = targetId ?? this.getCurrentTargetId()
        if (!id || !/^\d+$/.test(id)) {
            throw new DriverCapabilityError('Explicit targetId required for Fetch control')
        }
        return this.httpServer.sendCommand('browser_events_raw', { tabId: Number(id), method, params })
    }

    async suspendBrowserEventsForChallenge(): Promise<Record<string, unknown>> {
        const id = String(this.requireCurrentTabId())
        if (!this.browserEventTargets.has(id)) {
            return { targetId: id, suspended: true, observations: [], cleanupFailures: [], fetchEnabled: false }
        }
        const result = (await this.httpServer.sendCommand('browser_events_suspend', { tabId: Number(id) })) as Record<
            string,
            unknown
        >
        if (result.suspended === true) {
            this.browserEventTargets.delete(id)
        }
        return result
    }

    async debuggerSend(
        method: string,
        params?: Record<string, unknown>,
        tabId?: number,
        timeout?: number,
        userAction?: UserActionKind
    ): Promise<unknown> {
        if (method === 'Fetch.enable') {
            await this.browserEvents(
                'read',
                { type: 'network', view: 'summary' },
                String(tabId ?? this.requireCurrentTabId()),
                timeout
            )
        }
        return await this.httpServer.sendCommand(
            'debugger_send',
            {
                tabId: tabId ?? this.requireCurrentTabId(),
                method,
                params,
            },
            timeout,
            userAction
        )
    }

    async debuggerDetach(tabId?: number, timeout = DEFAULT_TIMEOUT): Promise<void> {
        await this.sendBudgetedCommand(
            'debugger_detach',
            {
                tabId: tabId ?? this.requireCurrentTabId(),
            },
            timeout
        )
        this.browserEventTargets.delete(String(tabId ?? this.requireCurrentTabId()))
    }

    async getViewportMetrics(
        frameId?: number,
        pointerProbe?: {
            operation: 'start' | 'read' | 'stop'
            id: string
            documentId?: string
            since?: number
            position?: { x: number; y: number }
        },
        timeout?: number
    ): Promise<unknown> {
        if (pointerProbe) {
            return this.sendBudgetedCommand(
                'viewport_metrics',
                { tabId: this.requireCurrentTabId(), pointerProbe },
                timeout
            )
        }
        const selectedFrameId = frameId ?? this.currentFrameId
        return this.httpServer.sendCommand('viewport_metrics', {
            tabId: this.requireCurrentTabId(),
            frameId: selectedFrameId || undefined,
        })
    }

    async inspectChallenge(
        params: {
            challengeSelectors: string[]
            deniedSelectors: string[]
            widgetSelectors: string[]
            verifyButtonSelectors: string[]
            frameSelectors: string[]
            titleNeedles: string[]
            textMarkers: string[]
            originResponsePendingTextMarkers: string[]
        },
        timeout?: number
    ): Promise<unknown> {
        return this.sendBudgetedCommand(
            'challenge_inspect',
            {
                tabId: this.requireCurrentTabId(),
                frameId: this.currentFrameId || undefined,
                ...params,
            },
            timeout
        )
    }

    // ==================== Debugger (CDP via Extension) ====================

    async acquireKeyboardFocus(id: string, timeout?: number): Promise<{ changed: boolean }> {
        return (await this.sendBudgetedCommand(
            'keyboard_focus',
            {
                operation: 'acquire',
                id,
                tabId: this.requireCurrentTabId(),
                frameId: this.currentFrameId,
                documentId: this.currentFrameDocumentId,
            },
            timeout
        )) as { changed: boolean }
    }

    async releaseKeyboardFocus(
        focus: NonNullable<BrowserRequestContext['keyboardFocus']>,
        releaseKeys: boolean
    ): Promise<{ restored: boolean; errors: string[] }> {
        return (await this.sendBudgetedCommand(
            'keyboard_focus',
            {
                operation: 'release',
                id: focus.id,
                tabId: this.parseTargetId(focus.targetId),
                releaseKeys,
            },
            4000
        )) as { restored: boolean; errors: string[] }
    }

    async inputKey(
        type: 'keyDown' | 'keyUp' | 'rawKeyDown' | 'char',
        options: {
            key?: string
            code?: string
            text?: string
            unmodifiedText?: string
            location?: number
            isKeypad?: boolean
            autoRepeat?: boolean
            windowsVirtualKeyCode?: number
            modifiers?: number
            commands?: string[]
        } = {},
        timeout?: number
    ): Promise<void> {
        await this.sendBudgetedCommand(
            'input_key',
            {
                tabId: this.requireCurrentTabId(),
                keyboardFocusId: this.options.requestContext?.()?.keyboardFocus?.id,
                type,
                ...options,
            },
            timeout
        )
    }

    // ==================== 输入事件（通过 CDP）====================

    async inputMouse(
        type: 'mousePressed' | 'mouseReleased' | 'mouseMoved' | 'mouseWheel',
        x: number,
        y: number,
        options: {
            button?: 'left' | 'middle' | 'right' | 'back' | 'forward' | 'none'
            clickCount?: number
            deltaX?: number
            deltaY?: number
            modifiers?: number
        } = {},
        timeout?: number
    ): Promise<void> {
        const params = {
            tabId: this.requireCurrentTabId(),
            frameId: this.currentFrameId,
            documentId: this.currentFrameDocumentId,
            ...(type !== 'mouseWheel' && this.currentFrameId ? { coordinateSpace: 'frame' } : {}),
            type,
            x,
            y,
            ...options,
        }
        if (timeout === undefined) {
            await this.httpServer.sendCommand('input_mouse', params)
        } else {
            await this.sendBudgetedCommand('input_mouse', params, timeout)
        }
    }

    async inputTouch(
        type: 'touchStart' | 'touchMove' | 'touchEnd' | 'touchCancel',
        touchPoints: Array<{
            x: number
            y: number
            radiusX?: number
            radiusY?: number
            force?: number
            id?: number
        }>
    ): Promise<void> {
        await this.httpServer.sendCommand('input_touch', {
            tabId: this.requireCurrentTabId(),
            frameId: this.currentFrameId,
            documentId: this.currentFrameDocumentId,
            type,
            touchPoints,
        })
    }

    async inputType(text: string, delay = 0, timeout = DEFAULT_TIMEOUT): Promise<void> {
        await this.httpServer.sendCommand(
            'input_type',
            {
                tabId: this.requireCurrentTabId(),
                keyboardFocusId: this.options.requestContext?.()?.keyboardFocus?.id,
                text,
                delay,
                deadline: Date.now() + timeout,
            },
            timeout
        )
    }

    async consoleEnable(): Promise<void> {
        await this.httpServer.sendCommand('console_enable', {
            tabId: this.requireCurrentTabId(),
        })
    }

    // ==================== 控制台日志 ====================

    async consoleGet(
        options: {
            level?: string
            pattern?: string
            clear?: boolean
        } = {}
    ): Promise<
        Array<{
            source: string
            level: string
            text: string
            timestamp: number
            url?: string
            lineNumber?: number
        }>
    > {
        const result = (await this.httpServer.sendCommand('console_get', {
            tabId: this.requireCurrentTabId(),
            ...options,
        })) as {
            messages: Array<{
                source: string
                level: string
                text: string
                timestamp: number
                url?: string
                lineNumber?: number
            }>
        }
        return result.messages
    }

    async networkEnable(): Promise<void> {
        await this.httpServer.sendCommand('network_enable', {
            tabId: this.requireCurrentTabId(),
        })
    }

    // ==================== 网络日志 ====================

    async networkGet(
        options: {
            urlPattern?: string
            clear?: boolean
        } = {}
    ): Promise<
        Array<{
            url: string
            method: string
            status?: number
            type: string
            timestamp: number
            duration?: number
            errorText?: string
            sequence?: number
            challenge?: boolean
        }>
    > {
        const result = (await this.httpServer.sendCommand('network_get', {
            tabId: this.requireCurrentTabId(),
            ...options,
        })) as {
            requests: Array<{
                url: string
                method: string
                status?: number
                type: string
                timestamp: number
                duration?: number
                errorText?: string
                sequence?: number
                challenge?: boolean
            }>
        }
        return result.requests
    }

    async stealthType(text: string, delay = 0, timeout = DEFAULT_TIMEOUT): Promise<void> {
        const params = {
            ...this.stealthFrameScope(),
            text,
            delay,
            deadline: Date.now() + timeout,
        }
        await this.httpServer.sendCommand('stealth_type', params, timeout)
    }

    async stealthKey(
        key: string,
        type: 'down' | 'up' | 'press' = 'press',
        modifiers: string[] = [],
        timeout?: number
    ): Promise<void> {
        await this.sendBudgetedCommand('stealth_key', { ...this.stealthFrameScope(), key, type, modifiers }, timeout)
    }

    // ==================== Stealth 模式（JS 事件模拟，无 debugger）====================

    async stealthClick(
        x: number,
        y: number,
        button = 'left',
        clickCount = 1,
        refId?: string,
        timeout = DEFAULT_TIMEOUT,
        modifiers = 0
    ): Promise<void> {
        await this.sendBudgetedCommand(
            'stealth_click',
            {
                ...this.stealthFrameScope(),
                x,
                y,
                button,
                clickCount,
                modifiers,
                ...(typeof refId === 'string' && { refId }),
            },
            timeout
        )
    }

    async stealthMouse(
        type: string,
        x: number,
        y: number,
        button = 'left',
        timeout?: number,
        modifiers = 0
    ): Promise<void> {
        const params = { ...this.stealthFrameScope(), type, x, y, button, modifiers }
        if (timeout === undefined) {
            await this.httpServer.sendCommand('stealth_mouse', params)
        } else {
            await this.sendBudgetedCommand('stealth_mouse', params, timeout)
        }
    }

    async stealthInject(): Promise<void> {
        await this.httpServer.sendCommand('stealth_inject', this.stealthFrameScope())
    }

    getState(): SimplePageState | null {
        return this.state
    }

    getCurrentFrameId(): number {
        return this.currentFrameId
    }

    // ==================== 状态管理 ====================

    getCurrentFrameDocumentId(): string | undefined {
        return this.currentFrameDocumentId
    }

    setCurrentFrameId(frameId: number, documentId?: string): void {
        this.currentFrameId = frameId
        this.currentFrameDocumentId = documentId
    }

    /**
     * 在指定 iframe 中以 precise 模式执行 JS（通过 contextId 绕过 CSP）
     */
    async evaluateInFrame(
        frameId: number,
        expression: string,
        timeout?: number,
        staleContextRetry: StaleContextRetryPolicy = 'never',
        userAction?: UserActionKind
    ): Promise<{
        result?: { value?: unknown }
        exceptionDetails?: { text: string }
        retryAttempted?: boolean
        retryReason?: string
        staleContextRetry?: StaleContextRetryPolicy
        frameContext?: Record<string, unknown>
    }> {
        const deadline = timeout === undefined ? undefined : Date.now() + timeout
        const remaining = () => (deadline === undefined ? undefined : remainingNavigationTimeout(deadline))
        let preparedContext: Record<string, unknown> | undefined
        try {
            const prepared = (await this.httpServer.sendCommand(
                'prepare_frame_evaluation',
                { tabId: this.requireCurrentTabId(), frameId, deadline, timeout: remaining() },
                remaining()
            )) as { preparedContext?: Record<string, unknown> } | null
            if (
                !prepared?.preparedContext ||
                typeof prepared.preparedContext !== 'object' ||
                Array.isArray(prepared.preparedContext)
            ) {
                throw new StructuredToolError(
                    'ACTION_RESULT_INVALID',
                    'iframe 执行准备未返回有效上下文，未发送脚本',
                    '请读取 frame 列表和当前连接状态',
                    { actionExecuted: false, actionStatus: 'not_started', retryable: false }
                )
            }
            preparedContext = prepared.preparedContext
        } catch (error) {
            if (error instanceof Error && error.message === 'Unknown action: prepare_frame_evaluation') {
                console.warn('[MCP] 当前连接使用单阶段 iframe 兼容路径，准备期间取消的执行结果将标记为 unknown')
            } else {
                throw setErrorPageContext(error, { contextPhase: 'preparation', frameResolutionPreparation: true })
            }
        }
        try {
            this.options.requestContext?.()?.signal?.throwIfAborted()
            return (await this.httpServer.sendCommand(
                'evaluate_in_frame',
                {
                    tabId: this.requireCurrentTabId(),
                    frameId,
                    expression,
                    returnByValue: true,
                    awaitPromise: true,
                    deadline,
                    timeout: remaining(),
                    staleContextRetry,
                    ...(preparedContext ? { preparedContext } : {}),
                },
                remaining(),
                userAction
            )) as {
                result?: { value?: unknown }
                exceptionDetails?: { text: string }
                retryAttempted?: boolean
                retryReason?: string
                staleContextRetry?: StaleContextRetryPolicy
                frameContext?: Record<string, unknown>
            }
        } catch (error) {
            const action = this.options.requestContext?.()?.userAction
            if (action && !action.dispatched) {
                throw setErrorPageContext(error, { contextPhase: 'preparation', frameResolutionPreparation: true })
            }
            throw error
        }
    }

    /**
     * 解析 iframe 选择器/索引 → frameId
     */
    async resolveFrame(
        frame: FrameSelection,
        timeout?: number
    ): Promise<{
        frameId: number
        offset: { x: number; y: number } | null
        frameContext?: Record<string, unknown>
    }> {
        return (await this.sendBudgetedCommand(
            'resolve_frame',
            {
                tabId: this.requireCurrentTabId(),
                frame,
            },
            timeout
        )) as { frameId: number; offset: { x: number; y: number } | null; frameContext?: Record<string, unknown> }
    }

    async getFrameScreenshotGeometry(
        frameContext: Record<string, unknown>,
        timeout: number
    ): Promise<{ visibleClip: NonNullable<ScreenshotOptions['clip']>; offset: { x: number; y: number } }> {
        const scope = this.options.requestContext?.()
        const deadline = Math.min(Date.now() + timeout, scope?.deadline ?? Infinity)
        const remaining = () => {
            scope?.signal?.throwIfAborted()
            return remainingNavigationTimeout(deadline)
        }
        if (!this.currentFrameId || !this.currentFrameDocumentId) {
            throw new StructuredToolError(
                'FRAME_GEOMETRY_UNAVAILABLE',
                'Selected frame document identity is unavailable',
                '重新读取 frame 文档和布局',
                { actionExecuted: false, actionStatus: 'not_started' }
            )
        }
        try {
            const response = (await this.httpServer.sendCommand(
                'frame_visible_clip',
                {
                    tabId: this.requireCurrentTabId(),
                    frameId: this.currentFrameId,
                    documentId: this.currentFrameDocumentId,
                    frameContext,
                    deadline,
                    timeout: remaining(),
                },
                remaining()
            )) as {
                visibleClip?: { x?: unknown; y?: unknown; width?: unknown; height?: unknown }
                offset?: { x?: unknown; y?: unknown }
            }
            remaining()
            const clip = response?.visibleClip
            if (
                !clip ||
                typeof clip.x !== 'number' ||
                typeof clip.y !== 'number' ||
                typeof clip.width !== 'number' ||
                typeof clip.height !== 'number' ||
                ![clip.x, clip.y, clip.width, clip.height].every(Number.isFinite) ||
                clip.width < 0 ||
                clip.height < 0
            ) {
                throw new Error('Extension did not return a valid frame visible clip')
            }
            const offset = response?.offset
            if (offset === undefined) {
                throw new DriverCapabilityError(
                    'Extension 未提供与可见区域同时读取的 frame 偏移，请成套更新 Server 和 Extension'
                )
            }
            if (
                !offset ||
                typeof offset.x !== 'number' ||
                typeof offset.y !== 'number' ||
                ![offset.x, offset.y].every(Number.isFinite)
            ) {
                throw new Error('Extension did not return a valid frame offset')
            }
            return {
                visibleClip: { x: clip.x, y: clip.y, width: clip.width, height: clip.height },
                offset: { x: offset.x, y: offset.y },
            }
        } catch (error) {
            remaining()
            if (error instanceof DriverCapabilityError) {
                throw error
            }
            throw new StructuredToolError(
                'FRAME_GEOMETRY_UNAVAILABLE',
                error instanceof Error ? error.message : String(error),
                '重新读取 frame 文档和布局',
                { actionExecuted: false, actionStatus: 'not_started' }
            )
        }
    }

    private stealthFrameScope() {
        const tabId = this.requireCurrentTabId()
        const frameId = this.currentFrameId
        const documentId = this.currentFrameDocumentId
        if (frameId && !documentId) {
            throw new StructuredToolError(
                'ACTION_PRECONDITION_FAILED',
                '无法确认选定 frame 的文档，未执行合成动作',
                '重新选择 frame 后执行操作',
                { actionExecuted: false, actionStatus: 'not_started', targetId: String(tabId), frameId }
            )
        }
        return { tabId, frameId, documentId }
    }

    private async sendBudgetedCommand(
        action:
            | 'navigate'
            | 'go_back'
            | 'go_forward'
            | 'reload'
            | 'stealth_click'
            | 'input_mouse'
            | 'input_key'
            | 'keyboard_focus'
            | 'stealth_key'
            | 'resolve_frame'
            | 'stealth_mouse'
            | 'debugger_detach'
            | 'challenge_inspect'
            | 'viewport_metrics',
        params: Record<string, unknown>,
        timeout = DEFAULT_TIMEOUT
    ): Promise<unknown> {
        const deadline = Date.now() + timeout
        const kind = isReadOnlyRpcAction(action) ? 'read' : 'navigation'
        const remaining = remainingNavigationTimeout(deadline, kind)
        const scope = this.options?.requestContext?.()
        const condition = scope ? scope.pendingPageCondition : this.pendingPageCondition
        try {
            const result = await this.httpServer.sendCommand(
                action,
                { ...params, timeout: remaining, deadline },
                remaining
            )
            remainingNavigationTimeout(deadline, kind)
            return result
        } catch (error) {
            if (
                condition &&
                ['navigate', 'reload', 'go_back', 'go_forward'].includes(action) &&
                error instanceof Error &&
                !(error instanceof StructuredToolError) &&
                error.message === 'ACTION_PRECONDITION_FAILED: 无法确认页面文档，未执行动作'
            ) {
                throw new StructuredToolError(
                    'ACTION_PRECONDITION_FAILED',
                    '无法确认当前页面的主文档，未执行导航',
                    '用 browse(action="list") 核对目标；若状态为 unloaded，待页面加载后重新核对 URL 和 revision',
                    {
                        targetId: condition.targetId,
                        reason: 'document_unavailable',
                        actionExecuted: false,
                        actionStatus: 'not_started',
                        failureStage: 'precondition',
                        retryable: false,
                    }
                )
            }
            if (
                error instanceof Error &&
                !(error instanceof StructuredToolError) &&
                error.message.startsWith(`Request timeout for action: ${action} (`)
            ) {
                throw new StructuredToolError('TIMEOUT', error.message, '请回读实际页面，勿自动重放操作', {
                    actionExecuted: 'unknown',
                    actionStatus: 'unknown',
                    failureStage: 'rpc',
                    retryable: false,
                })
            }
            throw error
        }
    }

    private requireCurrentTabId(): number {
        if (this.currentTabId === null) {
            throw new DriverCapabilityError('没有当前页面，请先 browse attach 或先 browse open 创建受控页面')
        }
        return this.currentTabId
    }

    private normalizePageChange(result: ExtensionPageChangeResult): PageManagementResult {
        return {
            targetId: result.targetId,
            windowId: result.windowId,
            before: this.normalizeAffected(result.before),
            after: this.normalizeAffected(result.after),
        }
    }

    private normalizeGroupChange(result: ExtensionGroupChangeResult): GroupManagementResult {
        return {
            groupId: result.groupId,
            before: result.before,
            after: result.after,
            tabsBefore: result.tabsBefore.map((tab) => this.tabToTarget(tab)),
            tabsAfter: result.tabsAfter.map((tab) => this.tabToTarget(tab)),
        }
    }

    private normalizeAffected(
        value: ExtensionTabSummary | BrowserTopology['windows'][number] | null | undefined
    ): ListedTarget | BrowserTopology['windows'][number] | null | undefined {
        if (!value) {
            return value
        }
        if ('url' in value) {
            return this.tabToTarget(value)
        }
        return {
            ...value,
            tabs: value.tabs.map((tab) => this.tabToTarget(tab as ExtensionTabSummary)),
        }
    }

    private parseTargetId(targetId: string): number {
        if (!/^(?:0|[1-9]\d*)$/.test(targetId)) {
            throw new DriverCapabilityError(`无效的 Tab ID: ${targetId}`)
        }
        const parsed = Number(targetId)
        if (!Number.isSafeInteger(parsed)) {
            throw new DriverCapabilityError(`无效的 Tab ID: ${targetId}`)
        }
        return parsed
    }

    private tabToTarget(tab: ExtensionTabSummary): ListedTarget {
        return {
            ...tab,
            targetId: String(tab.id),
            type: 'page',
        }
    }

    private updateState({ url, title, managed, status }: SimplePageState): void {
        this.state = { url, title, managed, status }
    }
}
