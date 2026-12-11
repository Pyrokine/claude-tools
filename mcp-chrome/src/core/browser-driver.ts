/**
 * IBrowserDriver — 浏览器驱动抽象接口
 *
 * 定义 ExtensionBridge 和 SessionManager 的共同操作契约，
 * UnifiedSessionManager 通过此接口消除 Extension/CDP 双路分支
 *
 * 迁移完成：UnifiedSessionManager 通过 driver 屏蔽 Extension/CDP 差异，
 * 业务操作统一走 driver.X，状态管理（getDriver/ensureExtensionConnected）保留作为入口
 */

import type { BrowserEventAction, EventCommand } from './browser-events.js'
import type { SemanticTarget } from './dom-helpers.js'
import type { ConsoleLogEntry, NetworkRequestEntry } from './types.js'

export type { SemanticTarget } from './dom-helpers.js'

export type UserActionKind = 'evaluate' | 'input'

const PAGE_CONDITION_FIELDS = ['url', 'revision', 'targetId', 'documentId', 'frameId'] as const
export type PageConditionField = (typeof PAGE_CONDITION_FIELDS)[number]

export function pageConditionMismatches(
    expected: Partial<Record<PageConditionField, string | number>>,
    actual: Partial<Record<PageConditionField, string | number | null>>
): PageConditionField[] {
    return PAGE_CONDITION_FIELDS.filter((field) => expected[field] !== undefined && expected[field] !== actual[field])
}

export function pageConditionFailureMessage(mismatches: readonly PageConditionField[]): string {
    return mismatches.length
        ? `页面前置条件不匹配（${mismatches.join('、')}），未执行动作`
        : '无法确认页面前置条件，未执行动作'
}

export interface BrowserRequestContext {
    signal?: AbortSignal
    deadline?: number
    budgetError?: Error
    keyboardFocus?: { id: string; targetId: string; warning?: string }
    pendingPageCondition?: { targetId: string; expectedUrl?: string; expectedRevision?: string } | null
    userAction?: {
        kind: UserActionKind
        dispatched: boolean
        acknowledged?: boolean
        phase: 'preparation' | 'precondition'
    }
}

export type FrameSelection = string | number | Array<string | number>
export interface CookieScope {
    targetId?: string
    storeId?: string
    browserContextId?: string
    partitionKey?: { topLevelSite?: string; hasCrossSiteAncestor?: boolean }
}

// ==================== 共享类型 ====================

export interface NavigateOptions {
    wait?: 'load' | 'domcontentloaded' | 'networkidle'
    timeout?: number
}

export interface GoBackResult {
    navigated: boolean
    url?: string
    title?: string
}

export interface ScreenshotDocument {
    root: string
    frame?: string
}

export interface ScreenshotOptions {
    fullPage?: boolean
    scale?: number
    format?: 'png' | 'jpeg' | 'webp' | string
    quality?: number
    clip?: { x: number; y: number; width: number; height: number }
    document?: ScreenshotDocument
}

export interface ScreenshotResult {
    data: string
    format: string
    degraded?: boolean
    fallback?: string
    limitations?: string[]
}

export interface ConsoleLogOptions {
    level?: string
    pattern?: string
    clear?: boolean
}

export interface NetworkRequestOptions {
    urlPattern?: string
    clear?: boolean
}

export interface CookieFilter extends CookieScope {
    url?: string
    name?: string
    domain?: string
    path?: string
    secure?: boolean
    session?: boolean
}

export interface SetCookieParams extends CookieScope {
    name: string
    value: string
    url?: string
    domain?: string
    path?: string
    httpOnly?: boolean
    secure?: boolean
    sameSite?: string
    expirationDate?: number
    session?: boolean
}

export interface FindResult {
    refId: string
    tag: string
    text: string
    rect: { x: number; y: number; width: number; height: number }
}

export interface ImageInfo {
    index: number
    src: string
    dataSrc: string
    alt: string
    width: number
    height: number
    naturalWidth: number
    naturalHeight: number
}

export interface HtmlWithImagesResult {
    html: string
    images: ImageInfo[]
}

export interface InteractiveElementInfo {
    refId: string
    role: string
    name: string
    type?: string
    value?: string
    selector: string
    visible: boolean
    disabled: boolean
    bounds: { x: number; y: number; width: number; height: number }
    covered: boolean
    frameId?: number
}

export interface ReadPageResult {
    pageContent: string
    viewport: { width: number; height: number }
    interactiveElements?: InteractiveElementInfo[]
    error?: string
}

export interface ReadPageOptions {
    filter?: string
    depth?: number
    maxLength?: number
    refId?: string
}

export interface ActionabilityDiagnosticCandidate {
    tag: string
    selector: string
    text: string
    rect: { x: number; y: number; width: number; height: number }
}

export interface ActionableClickResult {
    success: boolean
    warning?: string
    error?: string
    reason?: string
    coveringElement?: string
    coveringRect?: { x: number; y: number; width: number; height: number }
    rect?: { x: number; y: number; width: number; height: number }
    clickPoint?: { x: number; y: number }
    candidates?: ActionabilityDiagnosticCandidate[]
    suggestions?: string[]
}

export interface DispatchInputResult {
    success: boolean
    error?: string
}

export interface DragAndDropResult {
    success: boolean
    error?: string
    code?: string
}

export interface InputKeyOptions {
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
}

export type InputKeyType = 'keyDown' | 'keyUp' | 'rawKeyDown' | 'char'
export type InputMouseType = 'mousePressed' | 'mouseReleased' | 'mouseMoved' | 'mouseWheel'
export type InputTouchType = 'touchStart' | 'touchMove' | 'touchEnd' | 'touchCancel'

export interface InputMouseOptions {
    button?: 'left' | 'middle' | 'right' | 'back' | 'forward' | 'none'
    clickCount?: number
    deltaX?: number
    deltaY?: number
    modifiers?: number
}

export interface InputTouchPoint {
    x: number
    y: number
    radiusX?: number
    radiusY?: number
    force?: number
    id?: number
}

export type StaleContextRetryPolicy = 'never' | 'readOnly'

export interface FrameResolveResult {
    frameId: number
    offset: { x: number; y: number } | null
    frameContext?: Record<string, unknown>
}

export interface DriverState {
    url: string
    title: string
    managed?: boolean
}

export interface PageMetadata {
    origin: 'created' | 'adopted' | 'unknown'
    createdBy: 'mcp-chrome' | 'unknown'
    createdAt: string | null
    lastUsedAt: string | null
    taskHint?: string
    note?: string
}

export interface TargetListOptions {
    preserveDefaultTarget?: boolean
}

export interface ListedTarget {
    metadata?: PageMetadata
    id: number | string
    targetId?: string
    url: string
    title: string
    type?: string
    active?: boolean
    windowId?: number
    index?: number
    groupId?: number
    pinned?: boolean
    highlighted?: boolean
    autoDiscardable?: boolean
    muted?: boolean
    mutedInfo?: { muted: boolean; reason?: string; extensionId?: string }
    audible?: boolean
    discarded?: boolean
    frozen?: boolean
    openerTabId?: number
    pendingUrl?: string
    favIconUrl?: string
    lastAccessed?: number
    width?: number
    height?: number
    splitViewId?: number
    warnings?: string[]
    incognito?: boolean
    managed?: boolean
    status?: string
    revision?: string
}

export interface BrowserWindowInfo {
    id: number
    focused: boolean
    type: string
    state?: string
    incognito: boolean
    alwaysOnTop: boolean
    left?: number
    top?: number
    width?: number
    height?: number
    tabCount: number
    activeTabId?: number
    tabs: ListedTarget[]
}

export interface BrowserTopology {
    windowCount: number
    focusedWindowId?: number
    activeTargetId?: string
    windows: BrowserWindowInfo[]
    groups?: BrowserTabGroupInfo[]
}

export interface BrowserTabGroupInfo {
    id: number
    title: string
    color: string
    windowId: number
    collapsed: boolean
    shared?: boolean
    index?: number
    tabIds: number[]
    targetIds: string[]
}

export interface GroupManagementResult {
    groupId?: number
    before: BrowserTabGroupInfo[]
    after: BrowserTabGroupInfo[]
    tabsBefore: ListedTarget[]
    tabsAfter: ListedTarget[]
}

export interface GroupPagesOptions {
    groupId?: number
    windowId?: number
    title?: string
    color?: 'blue' | 'cyan' | 'green' | 'grey' | 'orange' | 'pink' | 'purple' | 'red' | 'yellow'
    collapsed?: boolean
}

export type UpdateGroupOptions = Pick<GroupPagesOptions, 'title' | 'color' | 'collapsed'>

export interface NewPageOptions {
    taskHint?: string | null
    note?: string | null
    windowId?: number
    index?: number
    groupId?: number
    active?: boolean
    pinned?: boolean
    openerTabId?: number
}

export interface UpdatePageOptions {
    url?: string
    active?: boolean
    pinned?: boolean
    highlighted?: boolean
    muted?: boolean
    autoDiscardable?: boolean
    openerTabId?: number
}

export interface ManagedPageResult {
    target: ListedTarget
    managedBefore: boolean
    managedAfter: boolean
    warnings?: string[]
}

export interface PageManagementResult {
    targetId?: string
    windowId?: number
    before?: ListedTarget | BrowserWindowInfo | null
    after?: ListedTarget | BrowserWindowInfo | null
}

export interface NewWindowOptions {
    url?: string | string[]
    targetId?: string
    type?: 'normal' | 'popup'
    setSelfAsOpener?: boolean
    focused?: boolean
    incognito?: boolean
    left?: number
    top?: number
    width?: number
    height?: number
    state?: string
}

export interface ResizeWindowOptions {
    left?: number
    top?: number
    width?: number
    height?: number
    state?: string
    focused?: boolean
    drawAttention?: boolean
}

export interface MovePageOptions {
    windowId?: number
    index?: number
    activate?: boolean
}

export interface NewTabResult extends Omit<ListedTarget, 'id'> {
    targetId: string
    url: string
    title: string
    type?: string
    managed?: boolean
}

// ==================== 接口定义 ====================

/**
 * 浏览器驱动接口
 *
 * 实现者：ExtensionBridge（bridge.ts），SessionManager（session.ts）
 * 消费者：UnifiedSessionManager（unified-session.ts）
 *
 * 设计约定：
 * - Extension 独有的能力（refId 操作、stealth、actionable、dispatch、drag/drop）
 *   在 CDP 实现里 throw（保持业务语义而非伪造结果）
 * - precise 输入接口（inputKey/inputMouse/inputTouch/inputType）两侧实现一致语义
 * - modifiers 由调用方维护并通过 options 传入，driver 不持有键盘修饰键状态
 */
export interface IBrowserDriver {
    // ---- 导航 ----
    navigate(url: string, options?: NavigateOptions): Promise<void>
    goBack(timeout?: number): Promise<GoBackResult>
    goForward(timeout?: number): Promise<GoBackResult>
    reload(ignoreCache?: boolean, waitUntil?: string, timeout?: number): Promise<void>

    // ---- 截图 ----
    getScreenshotDocument(timeout?: number): Promise<ScreenshotDocument>
    screenshot(options?: ScreenshotOptions, timeout?: number): Promise<ScreenshotResult>

    // ---- 页面读取 ----
    readPage(options?: ReadPageOptions): Promise<ReadPageResult>
    getPageHtml(selector?: string, outer?: boolean): Promise<string>
    getPageText(selector?: string): Promise<string>
    getHtmlWithImages(selector?: string, outer?: boolean): Promise<HtmlWithImagesResult>
    getMetadata(): Promise<Record<string, unknown>>
    getFrames?(): Promise<Record<string, unknown>>

    // ---- 元素查找 ----
    find(
        selector?: string,
        text?: string,
        xpath?: string,
        timeout?: number,
        semanticOrMatchIndex?: SemanticTarget | number,
        matchIndex?: number
    ): Promise<FindResult[]>

    // ---- 元素操作（refId 类，仅 Extension 真实支持，CDP 实现 throw） ----
    /** Extension 真做；CDP throw（CDP 模式应通过 input 工具坐标点击） */
    click(refId: string, timeout?: number, modifiers?: number): Promise<void>
    actionableClick(
        refId: string,
        force?: boolean,
        timeout?: number,
        modifiers?: number
    ): Promise<ActionableClickResult>
    checkActionability(refId: string, timeout?: number): Promise<ActionableClickResult>
    dispatchInput(refId: string, text: string): Promise<DispatchInputResult>
    dragAndDrop(srcRefId: string, dstRefId: string): Promise<DragAndDropResult>
    getComputedStyle(refId: string, prop: string): Promise<string | null>
    typeRef(refId: string, text: string, clear?: boolean): Promise<void>
    scrollAt(x: number, y: number, refId?: string): Promise<void>
    getAttribute(selector: string | undefined, refId: string | undefined, attribute: string): Promise<string | null>

    // ---- 输入（precise） ----
    inputKey(type: InputKeyType, options?: InputKeyOptions, timeout?: number): Promise<void>
    inputMouse(type: InputMouseType, x: number, y: number, options?: InputMouseOptions, timeout?: number): Promise<void>
    inputTouch(type: InputTouchType, touchPoints: InputTouchPoint[]): Promise<void>
    inputType(text: string, delay?: number, timeout?: number): Promise<void>

    // ---- Stealth (仅 Extension，CDP 实现 throw) ----
    stealthKey(key: string, type: 'down' | 'up' | 'press', modifiers: string[], timeout?: number): Promise<void>
    stealthClick(
        x: number,
        y: number,
        button?: string,
        clickCount?: number,
        refId?: string,
        timeout?: number,
        modifiers?: number
    ): Promise<void>
    stealthMouse(
        type: string,
        x: number,
        y: number,
        button?: string,
        timeout?: number,
        modifiers?: number
    ): Promise<void>
    stealthType(text: string, delay?: number, timeout?: number): Promise<void>
    stealthInject(): Promise<void>

    // ---- Cookie ----
    getCookies(filter?: CookieFilter): Promise<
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
    >
    setCookie(params: SetCookieParams): Promise<void>
    deleteCookie(url: string, name: string, scope?: CookieScope): Promise<void>
    /**
     * 清除 cookies，合同条款：filter 必须含 url 或 domain，name 只能进一步缩小范围,
     * 实现层应拒绝无站点范围的清除（防止跨站误清同名登录态）
     */
    clearCookies(filter?: CookieFilter): Promise<{ count: number }>

    // ---- 日志 ----
    consoleEnable(): Promise<void>
    networkEnable(): Promise<void>
    getConsoleLogs(options?: ConsoleLogOptions): Promise<ConsoleLogEntry[]>
    getNetworkRequests(options?: NetworkRequestOptions): Promise<NetworkRequestEntry[]>
    getChallengeState(): Promise<boolean>

    // ---- Tab / 状态 ----
    listTargets(timeout?: number, options?: TargetListOptions): Promise<ListedTarget[]>
    listWindows?(timeout?: number, options?: TargetListOptions): Promise<BrowserTopology>
    setReadAccess?(targetId: string, allow: boolean): Promise<Record<string, unknown>>
    adoptPage?(targetId: string): Promise<ManagedPageResult>
    releasePage?(targetId: string): Promise<ManagedPageResult>
    updatePage?(targetId: string, options: UpdatePageOptions): Promise<PageManagementResult>
    movePage?(targetId: string, options: MovePageOptions): Promise<PageManagementResult>
    reorderPage?(targetId: string, index: number): Promise<PageManagementResult>
    pinPage?(targetId: string, pinned: boolean): Promise<PageManagementResult>
    focusWindow?(windowId: number): Promise<PageManagementResult>
    resizeWindow?(windowId: number, options: ResizeWindowOptions): Promise<PageManagementResult>
    newWindow?(options: NewWindowOptions): Promise<PageManagementResult>
    closeWindow?(windowId: number): Promise<PageManagementResult>
    updateWindow?(windowId: number, options: ResizeWindowOptions): Promise<PageManagementResult>
    groupPages?(targetIds: string[], options: GroupPagesOptions): Promise<GroupManagementResult>
    ungroupPages?(targetIds: string[]): Promise<GroupManagementResult>
    updateGroup?(groupId: number, options: UpdateGroupOptions): Promise<GroupManagementResult>
    moveGroup?(groupId: number, options: Pick<MovePageOptions, 'windowId' | 'index'>): Promise<GroupManagementResult>
    newPage(url?: string, timeout?: number, options?: NewPageOptions): Promise<NewTabResult>
    setPageMetadata?(
        targetId: string,
        updates: { taskHint?: string | null; note?: string | null }
    ): Promise<PageMetadata>
    closePage(targetId: string): Promise<void | PageManagementResult>
    activatePage(targetId: string): Promise<void>
    activatePageWithAffected?(targetId: string): Promise<PageManagementResult>
    selectPage(targetId: string, timeout?: number): Promise<void>
    getCurrentTargetId(): string | null
    setCurrentTargetId(targetId: string | null): void
    getPageSnapshot(
        targetId: string,
        timeout?: number
    ): Promise<{ targetId: string; url: string; revision: string | null; warning?: string }>
    setPageCondition(condition: { targetId: string; expectedUrl?: string; expectedRevision?: string } | null): void
    getState(): DriverState | null

    // ---- frame scope ----
    /** Extension 使用原生 frame/document 身份；CDP 使用 frame tree、执行上下文和所属 target session */
    resolveFrame(frame: FrameSelection, timeout?: number): Promise<FrameResolveResult>
    getCurrentFrameId(): number
    setCurrentFrameId(frameId: number): void
    /**
     * 在已解析的 frame scope 中执行 JS，保留原生异常与 stale-context 状态
     */
    evaluateInFrame(
        frameId: number,
        expression: string,
        timeout?: number,
        staleContextRetry?: StaleContextRetryPolicy
    ): Promise<{
        result?: { value?: unknown }
        exceptionDetails?: { text: string; exception?: { className?: string; description?: string } }
        retryAttempted?: boolean
        retryReason?: string
        staleContextRetry?: StaleContextRetryPolicy
        frameContext?: Record<string, unknown>
    }>

    browserEvents(
        action: BrowserEventAction,
        command: EventCommand,
        targetId?: string,
        timeout?: number
    ): Promise<Record<string, unknown>>
    browserFetchCommand?(method: string, params?: Record<string, unknown>, targetId?: string): Promise<unknown>
    suspendBrowserEventsForChallenge?(): Promise<Record<string, unknown>>

    // ---- CDP 命令直通 ----
    /**
     * 发送 CDP 命令；
     * Extension：经 chrome.debugger.sendCommand 转发；
     * CDP：自动识别 browser-level 域（Target/Browser/SystemInfo/DeviceAccess/IO）走 sendBrowserCommand，其他走 send
     */
    debuggerSend(method: string, params?: Record<string, unknown>, tabId?: number, timeout?: number): Promise<unknown>

    // ---- 通用 evaluate ----
    /**
     * 执行 JS 代码（一次性调用），返回 JSON 反序列化的结果，
     * Extension stealth 路径：通过 chrome.scripting.executeScript（受 CSP 限制）；
     * Extension precise 路径：通过 debugger.Runtime.evaluate（绕 CSP）；
     * CDP：通过 Runtime.evaluate / callFunctionOn
     */
    evaluate(code: string, args?: unknown[], timeout?: number): Promise<unknown>
}

// ==================== 通用错误 ====================

/**
 * 当某个接口能力在当前 driver 实现下不可用时抛出，
 * 上层 (UnifiedSessionManager) 据此分支 fallback 或转换错误信息
 */
export class DriverCapabilityError extends Error {
    readonly code = 'DRIVER_CAPABILITY_ERROR'
    readonly suggestion = '请检查当前连接模式、目标页面和工具参数'

    constructor(
        message: string,
        readonly context?: Record<string, unknown>
    ) {
        super(message)
        this.name = 'DriverCapabilityError'
    }

    // noinspection JSUnusedGlobalSymbols — formatErrorResponse 通过结构化 toJSON 调用
    toJSON(): object {
        return {
            error: {
                code: this.code,
                message: this.message,
                suggestion: this.suggestion,
                ...(this.context ? { context: this.context } : {}),
            },
        }
    }
}
