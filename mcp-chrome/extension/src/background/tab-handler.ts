import type {
    BrowserTopology,
    ManagedGroupChangeResult,
    ManagedTabChangeResult,
    ManagedWindowChangeResult,
    TabGroupInfo,
    TabInfo,
    WindowInfo,
} from '../types'
import { ExpectedOperationError } from '../types/expected-errors'
import {
    TabGroupAddSchema,
    TabGroupCreateSchema,
    TabGroupMoveSchema,
    TabGroupRemoveSchema,
    TabGroupUpdateSchema,
    TabsActivateSchema,
    TabsAdoptSchema,
    TabsCloseSchema,
    TabsCreateSchema,
    TabsListSchema,
    TabsMetadataSchema,
    TabsMoveSchema,
    TabsPinSchema,
    TabsReleaseSchema,
    TabsReorderSchema,
    TabsUpdateSchema,
    WindowCloseSchema,
    WindowCreateSchema,
    WindowFocusSchema,
    WindowUpdateSchema,
} from '../types/schemas'
import {
    type ActionContext,
    assertActionActive,
    assertActionConnection,
    assertActionPage,
    assertManagedTab,
    tabToInfo,
    waitForAction,
    withActionLocks,
} from './action-utils'
import { NavigationHandler } from './navigation-handler'
import { getExistingTab } from './page-revision'
import {
    getManagedTabMetadata,
    getManagedTabRecord,
    getMcpWindowId,
    isManagedTab,
    markManagedTab,
    refreshManagedTabRelations,
    setManagedTabGroup,
    setMcpTabGroupId,
    setMcpWindowId,
    unmarkManagedTab,
    updateManagedTabMetadata,
} from './tab-state'

function windowToInfo(window: chrome.windows.Window): WindowInfo {
    const tabs = (window.tabs ?? [])
        .filter((tab) => tab.id !== undefined)
        .map((tab) => tabToInfo(tab))
        .sort((a, b) => a.index - b.index)
    const activeTab = tabs.find((tab) => tab.active)
    return {
        id: window.id!,
        focused: window.focused ?? false,
        type: window.type ?? 'normal',
        state: window.state,
        incognito: window.incognito ?? false,
        alwaysOnTop: window.alwaysOnTop ?? false,
        left: window.left,
        top: window.top,
        width: window.width,
        height: window.height,
        tabCount: tabs.length,
        activeTabId: activeTab?.id,
        tabs,
    }
}

async function getWindowInfo(windowId: number): Promise<WindowInfo> {
    const window = await chrome.windows.get(windowId, { populate: true })
    return windowToInfo(window)
}

function groupToInfo(group: chrome.tabGroups.TabGroup, tabs: chrome.tabs.Tab[]): TabGroupInfo {
    const members = tabs
        .filter((tab) => tab.groupId === group.id && tab.id !== undefined)
        .sort((a, b) => a.index - b.index)
    return {
        id: group.id,
        title: group.title ?? '',
        color: group.color,
        windowId: group.windowId,
        collapsed: group.collapsed,
        shared: group.shared,
        index: members[0]?.index,
        tabIds: members.map((tab) => tab.id!),
        targetIds: members.map((tab) => String(tab.id)),
    }
}

function assertWindowOptions(options: chrome.windows.CreateData | chrome.windows.UpdateInfo, creating = false): void {
    const hasBounds = [options.left, options.top, options.width, options.height].some((value) => value !== undefined)
    if (hasBounds && ['minimized', 'maximized', 'fullscreen', 'locked-fullscreen'].includes(options.state ?? '')) {
        throw new ExpectedOperationError('INVALID_ARGUMENT: 非 normal 窗口状态不能与窗口位置或尺寸同时设置，未执行')
    }
    if (
        !creating &&
        ((options.focused === true && options.state === 'minimized') ||
            (options.focused === false &&
                ['maximized', 'fullscreen', 'locked-fullscreen'].includes(options.state ?? '')))
    ) {
        throw new ExpectedOperationError('INVALID_ARGUMENT: focused 与窗口状态冲突，未执行')
    }
}

function structuredOperationError(
    code: string,
    message: string,
    suggestion: string,
    context: Record<string, unknown>
): ExpectedOperationError {
    return new ExpectedOperationError(
        JSON.stringify({ error: { code, message, suggestion, context } }),
        context.actionExecuted === false ? false : undefined
    )
}

async function operationPreflight<T>(action: string, validate: () => Promise<T>, context?: ActionContext): Promise<T> {
    try {
        return await validate()
    } catch (error) {
        assertActionActive(context)
        throw structuredOperationError(
            error instanceof ExpectedOperationError ? 'INVALID_ARGUMENT' : 'PREFLIGHT_FAILED',
            error instanceof Error ? error.message : String(error),
            '请检查操作参数与目标状态后重试',
            { action, actionExecuted: false, actionStatus: 'not_started', failureStage: 'preflight' }
        )
    }
}

function isOwnerConnected(ownerId: string, context: ActionContext): boolean {
    return context.isServerConnected?.(ownerId) ?? context.connectedServerInstanceIds?.includes(ownerId) ?? true
}

function isWorkGroupMember(tab: chrome.tabs.Tab, context: ActionContext): boolean {
    const record = tab.id === undefined ? undefined : getManagedTabRecord(tab.id)
    return (
        record?.managed === true &&
        record.origin === 'created' &&
        tab.groupId >= 0 &&
        record.trustedGroupId === tab.groupId &&
        record.trustedWindowId === tab.windowId &&
        (!record.groupOwnerId ||
            record.groupOwnerId === context.serverInstanceId ||
            !isOwnerConnected(record.groupOwnerId, context))
    )
}

const WINDOW_OBSERVE_TIMEOUT_MS = 1000
const WINDOW_OBSERVE_INTERVAL_MS = 100

async function delay(ms: number): Promise<void> {
    await new Promise((resolve) => setTimeout(resolve, ms))
}

async function waitForWindowFocus(windowId: number): Promise<WindowInfo> {
    const deadline = Date.now() + WINDOW_OBSERVE_TIMEOUT_MS
    let info = await getWindowInfo(windowId)

    while (!info.focused && Date.now() < deadline) {
        await delay(WINDOW_OBSERVE_INTERVAL_MS)
        info = await getWindowInfo(windowId)
    }

    return info
}

async function waitForWindowGeometry(
    windowId: number,
    state: chrome.windows.UpdateInfo['state'],
    deadline: number
): Promise<WindowInfo> {
    let info = await getWindowInfo(windowId)
    let stable = 0
    while (Date.now() < deadline) {
        await delay(Math.min(WINDOW_OBSERVE_INTERVAL_MS, deadline - Date.now()))
        const next = await getWindowInfo(windowId)
        stable = (['state', 'left', 'top', 'width', 'height'] as const).every((key) => next[key] === info[key])
            ? stable + 1
            : 0
        info = next
        if ((state === undefined || info.state === state) && stable >= 2) {
            return info
        }
    }
    throw structuredOperationError(
        'WINDOW_UPDATE_NOT_OBSERVED',
        '窗口更新已请求，但 Chrome 未观测到稳定的目标状态和几何',
        '请用 browse list 核对窗口实际状态，勿自动重复更新',
        {
            action: 'window_update',
            windowId,
            requestedState: state ?? null,
            after: info,
            actionExecuted: true,
            actionStatus: 'partial',
            failureStage: 'observation',
        }
    )
}

export class TabHandler {
    private readonly workGroupLocks = new Map<number, Promise<void>>()

    constructor(private navigationHandler: NavigationHandler) {}

    async tabsList(params: unknown): Promise<TabInfo[]> {
        const p = TabsListSchema.parse(params) ?? {}
        const queryInfo: chrome.tabs.QueryInfo = {}

        if (p.windowId !== undefined) {
            queryInfo.windowId = p.windowId
        }
        if (p.active !== undefined) {
            queryInfo.active = p.active
        }

        const tabs = await chrome.tabs.query(queryInfo)

        return tabs.filter((tab) => tab.id !== undefined).map((tab) => tabToInfo(tab))
    }

    async tabsTopology(): Promise<BrowserTopology> {
        const [windows, tabGroups] = await Promise.all([
            chrome.windows.getAll({ populate: true }),
            chrome.tabGroups.query({}),
        ])
        const tree: WindowInfo[] = windows
            .filter((window) => window.id !== undefined)
            .map((window) => windowToInfo(window))
        const focusedWindow = tree.find((window) => window.focused)
        const activeTarget = focusedWindow?.tabs.find((tab) => tab.active)
        const tabs = windows.flatMap((window) => window.tabs ?? [])
        const groups = tabGroups.map((group) => groupToInfo(group, tabs))
        return {
            windowCount: tree.length,
            focusedWindowId: focusedWindow?.id,
            activeTargetId: activeTarget ? String(activeTarget.id) : undefined,
            windows: tree,
            groups,
        }
    }

    async tabsCreate(params: unknown, context: ActionContext): Promise<TabInfo> {
        const { p, explicitGroup, windowId } = await operationPreflight(
            'tabs_create',
            async () => {
                const p = TabsCreateSchema.parse(params) ?? {}
                if (p.groupId !== undefined && p.groupId < -1) {
                    throw new ExpectedOperationError('groupId 必须是 -1 或现有分组 ID，未创建页面')
                }
                if (p.pinned === true && p.groupId !== undefined && p.groupId >= 0) {
                    throw new ExpectedOperationError('pinned=true 与标签分组不兼容，未创建页面')
                }
                const explicitGroup =
                    p.groupId !== undefined && p.groupId >= 0
                        ? await waitForAction(chrome.tabGroups.get(p.groupId), context)
                        : null
                const opener =
                    p.openerTabId !== undefined ? await waitForAction(getExistingTab(p.openerTabId), context) : null
                const windowId = p.windowId ?? explicitGroup?.windowId ?? opener?.windowId
                if (
                    (explicitGroup && explicitGroup.windowId !== windowId) ||
                    (opener && opener.windowId !== windowId)
                ) {
                    throw new ExpectedOperationError('windowId、groupId 或 openerTabId 不属于同一窗口，未创建页面')
                }
                return { p, explicitGroup, windowId }
            },
            context
        )
        const createProps: chrome.tabs.CreateProperties = {
            url: p.waitUntil === 'networkidle' && p.url ? 'about:blank' : (p.url ?? 'about:blank'),
            active: p.active ?? false,
            index: p.index,
            pinned: p.pinned,
            openerTabId: p.openerTabId,
        }
        let effectiveGroupId: number | null = null
        const autoGroup =
            p.groupId === undefined &&
            p.windowId === undefined &&
            p.openerTabId === undefined &&
            p.index === undefined &&
            p.pinned !== true
        await operationPreflight(
            'tabs_create',
            async () => {
                await refreshManagedTabRelations(
                    () => assertActionActive(context),
                    (read) => waitForAction(read, context)
                )
                if (windowId !== undefined) {
                    createProps.windowId = windowId
                    return
                }
                const windows = await waitForAction(
                    chrome.windows.getAll({ populate: true, windowTypes: ['normal'] }),
                    context
                )
                const normal = windows.filter((window) => window.type === 'normal' && window.id !== undefined)
                const tabs = normal.flatMap((window) => window.tabs ?? [])
                const groups = new Map<number, chrome.tabs.Tab[]>()
                if (autoGroup) {
                    for (const tab of tabs) {
                        if (tab.groupId >= 0) {
                            const members = groups.get(tab.groupId) ?? []
                            members.push(tab)
                            groups.set(tab.groupId, members)
                        }
                    }
                    for (const [groupId, members] of groups) {
                        if (members.some((tab) => !isWorkGroupMember(tab, context))) {
                            groups.delete(groupId)
                        }
                    }
                }
                const source = tabs.find((tab) => tab.id === p.sourceTabId)
                const preferredWindow = normal.find((window) => window.id === (source?.windowId ?? getMcpWindowId()))
                const sourceGroup = source && groups.has(source.groupId) ? source.groupId : undefined
                const ownedGroup = context.serverInstanceId
                    ? [...groups].find(
                          ([, members]) =>
                              (!preferredWindow || members[0]?.windowId === preferredWindow.id) &&
                              members.some(
                                  (tab) => getManagedTabRecord(tab.id!)?.groupOwnerId === context.serverInstanceId
                              )
                      )?.[0]
                    : undefined
                effectiveGroupId = sourceGroup ?? ownedGroup ?? null
                const groupedWindow =
                    effectiveGroupId === null ? undefined : groups.get(effectiveGroupId)?.[0]?.windowId
                const selected = normal.find((window) => window.id === groupedWindow) ?? preferredWindow ?? normal[0]
                if (!selected) {
                    throw new ExpectedOperationError('没有可用的普通 Chrome 窗口，未创建页面', false)
                }
                createProps.windowId = selected.id
                setMcpWindowId(selected.id!)
            },
            context
        )
        assertActionActive(context)
        const tab = await chrome.tabs.create(createProps).catch((error: unknown) => {
            throw structuredOperationError(
                'CREATE_RESULT_UNKNOWN',
                String(error),
                '请用 browse list 核对实际页面，勿自动重复创建或删除',
                {
                    action: 'tabs_create',
                    createdTargetId: null,
                    windowId: createProps.windowId,
                    createdTargetIds: [],
                    managed: null,
                    actionExecuted: 'unknown',
                    actionStatus: 'unknown',
                    failureStage: 'create',
                }
            )
        })
        if (tab.id === undefined) {
            throw structuredOperationError(
                'CREATE_RESULT_UNKNOWN',
                '创建页面未返回 tabId',
                '请用 browse list 核对实际页面',
                {
                    action: 'tabs_create',
                    createdTargetId: null,
                    windowId: tab.windowId,
                    managed: null,
                    actionExecuted: 'unknown',
                    actionStatus: 'unknown',
                    failureStage: 'create',
                }
            )
        }
        let failureStage = 'storage'
        try {
            await markManagedTab(tab.id, 'created', { taskHint: p.taskHint, note: p.note })
            const progress = { action: 'tabs_create', targetId: String(tab.id), windowId: tab.windowId }
            assertActionActive(context, progress)
            const warnings: string[] = []
            // noinspection JSUnusedAssignment -- Read by catch after the awaited operation fails
            failureStage = 'group'
            if (explicitGroup) {
                await chrome.tabs.group({ tabIds: [tab.id], groupId: explicitGroup.id })
                if (p.index !== undefined) {
                    // noinspection JSUnusedAssignment -- Read by catch after the awaited operation fails
                    failureStage = 'placement'
                    assertActionActive(context, progress)
                    await chrome.tabs.move(tab.id, { index: p.index })
                }
            } else if (p.groupId === -1 && tab.groupId >= 0) {
                await chrome.tabs.ungroup(tab.id)
            } else if (autoGroup) {
                const assignGroup = async () => {
                    if (effectiveGroupId !== null) {
                        const members = await waitForAction(chrome.tabs.query({ groupId: effectiveGroupId }), context)
                        if (
                            !members.length ||
                            members.some(
                                (member) => member.windowId !== tab.windowId || !isWorkGroupMember(member, context)
                            )
                        ) {
                            effectiveGroupId = null
                        }
                    }
                    assertActionActive(context, progress)
                    let groupId: number
                    try {
                        groupId = await chrome.tabs.group({
                            tabIds: [tab.id!],
                            ...(effectiveGroupId !== null
                                ? { groupId: effectiveGroupId }
                                : { createProperties: { windowId: tab.windowId } }),
                        })
                    } catch (error) {
                        assertActionActive(context, progress)
                        const message = `默认分组未完成：${error instanceof Error ? error.message : String(error)}`
                        warnings.push(message)
                        console.warn('[MCP]', message)
                        return
                    }
                    // noinspection JSUnusedAssignment -- Read by catch after the awaited operation fails
                    failureStage = 'storage'
                    await setManagedTabGroup(
                        tab.id!,
                        groupId,
                        tab.windowId,
                        context.serverInstanceId,
                        undefined,
                        undefined,
                        (ownerId) => isOwnerConnected(ownerId, context)
                    )
                    const owner = getManagedTabRecord(tab.id!)?.groupOwnerId
                    if (
                        context.serverInstanceId &&
                        owner &&
                        owner !== context.serverInstanceId &&
                        isOwnerConnected(owner, context)
                    ) {
                        throw new ExpectedOperationError('分组归属已变化，页面已创建并记录实际归属', false)
                    }
                    setMcpTabGroupId(groupId)
                    if (effectiveGroupId === null) {
                        try {
                            let purpose = p.taskHint?.trim()
                            if (!purpose && p.url && URL.canParse(p.url)) {
                                purpose = new URL(p.url).hostname
                            }
                            const characters = Array.from(purpose || '浏览')
                            const shortPurpose =
                                characters.slice(0, 12).join('').trimEnd() + (characters.length > 12 ? '…' : '')
                            const baseTitle = `MCP · ${shortPurpose}`
                            const groups = await waitForAction(
                                chrome.tabGroups.query({ windowId: tab.windowId }),
                                context
                            )
                            const titles = new Set(groups.map((group) => group.title))
                            let title = baseTitle
                            for (let number = 2; titles.has(title); ++number) {
                                title = `${baseTitle} ${number}`
                            }
                            assertActionActive(context, { ...progress, groupId })
                            await chrome.tabGroups.update(groupId, { title, color: 'cyan', collapsed: false })
                        } catch (error) {
                            assertActionActive(context, { ...progress, groupId })
                            const message = `默认分组未完成：${error instanceof Error ? error.message : String(error)}`
                            warnings.push(message)
                            console.warn('[MCP]', message)
                        }
                    }
                }
                if (effectiveGroupId === null) {
                    await assignGroup()
                } else {
                    await this.withWorkGroup(effectiveGroupId, context, assignGroup)
                }
            }
            // 等待页面加载
            // noinspection JSUnusedAssignment -- Read by catch after the awaited operation fails
            failureStage = 'navigation'
            assertActionActive(context, progress)
            if (p.waitUntil === 'networkidle' && p.url) {
                await this.navigationHandler.navigate(
                    {
                        tabId: tab.id,
                        url: p.url,
                        waitUntil: p.waitUntil,
                        timeout: p.timeout,
                        deadline: context.deadline,
                    },
                    context
                )
            } else if (p.waitUntil) {
                await this.navigationHandler.waitForNavigation(tab.id, p.waitUntil, p.timeout, context, true)
            }
            // noinspection JSUnusedAssignment -- Read by catch after the awaited operation fails
            failureStage = 'snapshot'
            return { ...tabToInfo(await getExistingTab(tab.id)), ...(warnings.length ? { warnings } : {}) }
        } catch (error) {
            throw structuredOperationError(
                'CREATE_INCOMPLETE',
                error instanceof Error ? error.message : String(error),
                '页面已创建，请用 browse list 核对状态，勿自动重复创建或删除',
                {
                    action: 'tabs_create',
                    targetId: String(tab.id),
                    createdTargetId: String(tab.id),
                    windowId: tab.windowId,
                    managed: isManagedTab(tab),
                    actionExecuted: true,
                    actionStatus: 'partial',
                    failureStage,
                }
            )
        }
    }

    async prepareWorkGroup(tabId: number, context: ActionContext): Promise<void> {
        const groupId = getManagedTabRecord(tabId)?.trustedGroupId
        if (groupId === undefined) {
            return
        }
        await this.withWorkGroup(groupId, context, async () => {
            const record = getManagedTabRecord(tabId)
            const tab = await waitForAction(getExistingTab(tabId), context)
            if (!record?.managed || record.trustedGroupId !== groupId || !isWorkGroupMember(tab, context)) {
                return
            }
            const bindOwner = context.serverInstanceId && record.groupOwnerId !== context.serverInstanceId
            const frozen = 'frozen' in tab && tab.frozen
            if (!bindOwner && !frozen) {
                return
            }
            const members = await waitForAction(chrome.tabs.query({ groupId }), context)
            if (!members.length || members.some((member) => !isWorkGroupMember(member, context))) {
                return
            }
            assertActionActive(context)
            if (
                bindOwner &&
                !(await setManagedTabGroup(
                    tabId,
                    groupId,
                    tab.windowId,
                    context.serverInstanceId,
                    record.groupOwnerId ?? null,
                    () => assertActionActive(context),
                    (ownerId) => isOwnerConnected(ownerId, context),
                    (read) => waitForAction(read, context)
                ))
            ) {
                return
            }
            if (frozen) {
                assertActionActive(context)
                const group = await waitForAction(chrome.tabGroups.get(groupId), context)
                if (group.collapsed) {
                    assertActionActive(context)
                    await chrome.tabGroups.update(groupId, { collapsed: false })
                }
            }
        })
    }

    async tabsMetadata(params: unknown, context?: ActionContext): Promise<ReturnType<typeof getManagedTabMetadata>> {
        const { tabId, ...updates } = TabsMetadataSchema.parse(params)
        const assertActive = () => assertActionActive(context)
        const waitForRead = <T>(read: Promise<T>) => waitForAction(read, context)
        await waitForRead(getExistingTab(tabId))
        await refreshManagedTabRelations(assertActive, waitForRead)
        assertActive()
        return updateManagedTabMetadata(
            tabId,
            updates,
            assertActive,
            waitForRead,
            context?.pageCondition ? () => assertActionPage(context, tabId) : undefined
        )
    }

    async tabsUpdate(params: unknown, context: ActionContext): Promise<ManagedTabChangeResult> {
        const { tabId, properties, tab } = await operationPreflight('tabs_update', async () => {
            const { tabId, ...properties } = TabsUpdateSchema.parse(params)
            if (Object.values(properties).every((value) => value === undefined)) {
                throw new ExpectedOperationError('updatePage 需要至少一个页面配置参数，未执行')
            }
            if (properties.active === false) {
                throw new ExpectedOperationError(
                    'updatePage 不支持 active=false；激活其他页面请使用 activatePage，未执行'
                )
            }
            const tab = await assertManagedTab(tabId, context, 'tabs_update')
            if (properties.openerTabId !== undefined) {
                const opener = await getExistingTab(properties.openerTabId)
                if (opener.windowId !== tab.windowId || opener.id === tabId) {
                    throw new ExpectedOperationError('openerTabId 必须是同一窗口内的其他页面，未执行')
                }
            }
            return { tabId, properties, tab }
        })
        const before = tabToInfo(tab)
        assertActionActive(context)
        await chrome.tabs.update(tabId, properties)
        const after = tabToInfo(await getExistingTab(tabId))
        return { success: true, targetId: String(tabId), windowId: after.windowId, before, after }
    }

    async tabsClose(params: unknown, context: ActionContext): Promise<ManagedTabChangeResult> {
        const p = TabsCloseSchema.parse(params)
        const tab = await assertManagedTab(p.tabId, context, 'tabs_close')
        const before = tabToInfo(tab)
        assertActionConnection(context)
        await chrome.tabs.remove(p.tabId)
        void unmarkManagedTab(p.tabId).catch((error) => {
            console.warn('[MCP] managed tab storage cleanup after close failed:', error)
        })
        return { success: true, targetId: String(p.tabId), windowId: before.windowId, before, after: null }
    }

    async tabsActivate(params: unknown, context: ActionContext): Promise<TabInfo> {
        const p = TabsActivateSchema.parse(params)
        await assertManagedTab(p.tabId, context, 'tabs_activate')
        assertActionActive(context)

        const tab = await chrome.tabs.update(p.tabId, { active: true })
        if (!tab) {
            throw new ExpectedOperationError('激活 tab 失败，Chrome 未返回 tab')
        }

        // 聚焦窗口
        if (tab.windowId !== undefined) {
            assertActionActive(context, { action: 'tabs_activate', targetId: String(p.tabId) })
            await chrome.windows.update(tab.windowId, { focused: true })
        }

        return tabToInfo(await getExistingTab(p.tabId))
    }

    async tabsActivateManaged(params: unknown, context: ActionContext): Promise<ManagedTabChangeResult> {
        const p = TabsActivateSchema.parse(params)
        const tab = await assertManagedTab(p.tabId, context, 'tabs_activate')
        const before = tabToInfo(tab)
        assertActionActive(context)
        const updatedTab = await chrome.tabs.update(p.tabId, { active: true })
        if (!updatedTab) {
            throw new ExpectedOperationError('激活 tab 失败，Chrome 未返回 tab')
        }
        if (updatedTab.windowId !== undefined) {
            assertActionActive(context, { action: 'tabs_activate_managed', targetId: String(p.tabId) })
            await chrome.windows.update(updatedTab.windowId, { focused: true })
        }
        const after = tabToInfo(await getExistingTab(p.tabId))
        return { success: true, targetId: String(p.tabId), windowId: after.windowId, before, after }
    }

    async tabsAdopt(
        params: unknown,
        context?: ActionContext
    ): Promise<{ success: boolean; tab: TabInfo; managedBefore: boolean; managedAfter: boolean }> {
        const p = TabsAdoptSchema.parse(params)
        const tab = await getExistingTab(p.tabId)
        const managedBefore = isManagedTab(tab)
        assertActionActive(context)
        await markManagedTab(p.tabId, 'adopted', {}, () => assertActionActive(context))
        const updatedTab = await getExistingTab(p.tabId)
        return {
            success: true,
            tab: tabToInfo(updatedTab),
            managedBefore,
            managedAfter: true,
        }
    }

    async tabsRelease(
        params: unknown,
        context?: ActionContext
    ): Promise<{ success: boolean; tab: TabInfo; managedBefore: boolean; managedAfter: boolean }> {
        const p = TabsReleaseSchema.parse(params)
        const tab = await getExistingTab(p.tabId)
        const managedBefore = isManagedTab(tab)
        assertActionActive(context)
        await unmarkManagedTab(p.tabId, () => assertActionActive(context))
        const updatedTab = await getExistingTab(p.tabId)
        return {
            success: true,
            tab: tabToInfo(updatedTab),
            managedBefore,
            managedAfter: isManagedTab(updatedTab),
        }
    }

    async tabsMove(params: unknown, context: ActionContext): Promise<ManagedTabChangeResult> {
        const p = TabsMoveSchema.parse(params)
        const tab = await assertManagedTab(p.tabId, context, 'tabs_move')
        const before = tabToInfo(tab)
        assertActionActive(context)
        await chrome.tabs.move(p.tabId, {
            index: p.index ?? -1,
            ...(p.windowId !== undefined ? { windowId: p.windowId } : {}),
        })
        if (p.active !== undefined) {
            assertActionActive(context, { action: 'tabs_move', targetId: String(p.tabId) })
            await chrome.tabs.update(p.tabId, { active: p.active })
        }
        const after = tabToInfo(await getExistingTab(p.tabId))
        return { success: true, targetId: String(p.tabId), windowId: after.windowId, before, after }
    }

    async tabsReorder(params: unknown, context: ActionContext): Promise<ManagedTabChangeResult> {
        const p = TabsReorderSchema.parse(params)
        const tab = await assertManagedTab(p.tabId, context, 'tabs_reorder')
        const before = tabToInfo(tab)
        assertActionActive(context)
        await chrome.tabs.move(p.tabId, { index: p.index })
        const after = tabToInfo(await getExistingTab(p.tabId))
        return { success: true, targetId: String(p.tabId), windowId: after.windowId, before, after }
    }

    async tabsPin(params: unknown, context: ActionContext): Promise<ManagedTabChangeResult> {
        const p = TabsPinSchema.parse(params)
        const tab = await assertManagedTab(p.tabId, context, 'tabs_pin')
        const before = tabToInfo(tab)
        assertActionActive(context)
        await chrome.tabs.update(p.tabId, { pinned: p.pinned })
        const after = tabToInfo(await getExistingTab(p.tabId))
        return { success: true, targetId: String(p.tabId), windowId: after.windowId, before, after }
    }

    async windowFocus(params: unknown, context?: ActionContext): Promise<ManagedWindowChangeResult> {
        const p = WindowFocusSchema.parse(params)
        const before = await getWindowInfo(p.windowId)
        assertActionActive(context)
        await chrome.windows.update(p.windowId, { focused: true })
        const after = await waitForWindowFocus(p.windowId)
        if (!after.focused) {
            throw structuredOperationError(
                'WINDOW_FOCUS_NOT_OBSERVED',
                'focusWindow 已请求聚焦窗口，但 Chrome 未观测到目标窗口获得焦点',
                '请检查桌面环境是否允许 Chrome 聚焦目标窗口，并用 browse list 核对实际焦点状态',
                {
                    windowId: p.windowId,
                    beforeFocused: before.focused,
                    afterFocused: after.focused,
                    activeTabId: after.activeTabId,
                }
            )
        }
        return { success: true, windowId: p.windowId, before, after }
    }

    async windowResize(params: unknown, context?: ActionContext): Promise<ManagedWindowChangeResult> {
        return this.windowUpdate(params, context)
    }

    async windowUpdate(params: unknown, context?: ActionContext): Promise<ManagedWindowChangeResult> {
        const { windowId, ...properties } = WindowUpdateSchema.parse(params)
        assertWindowOptions(properties)
        if (Object.values(properties).every((value) => value === undefined)) {
            throw new ExpectedOperationError('updateWindow 需要至少一个窗口配置参数，未执行')
        }
        const before = await getWindowInfo(windowId)
        const deadline = Date.now() + WINDOW_OBSERVE_TIMEOUT_MS
        const requestedState = properties.state
        const hasBounds = [properties.left, properties.top, properties.width, properties.height].some(
            (value) => value !== undefined
        )
        assertActionActive(context)
        if (hasBounds && requestedState === 'normal' && before.state !== 'normal') {
            await chrome.windows.update(windowId, { state: 'normal' })
            await waitForWindowGeometry(windowId, requestedState, deadline)
            assertActionActive(context, { action: 'window_update', windowId })
            delete properties.state
        }
        await chrome.windows.update(windowId, properties)
        let after =
            hasBounds || requestedState !== undefined
                ? await waitForWindowGeometry(windowId, requestedState, deadline)
                : await getWindowInfo(windowId)
        if (properties.focused && !after.focused) {
            after = await waitForWindowFocus(windowId)
        }
        if (properties.focused && !after.focused) {
            throw structuredOperationError(
                'WINDOW_FOCUS_NOT_OBSERVED',
                'Chrome 未观测到目标窗口获得焦点',
                '请检查桌面环境是否允许聚焦窗口',
                { windowId, beforeFocused: before.focused, afterFocused: after.focused }
            )
        }
        return { success: true, windowId, before, after }
    }

    async windowCreate(params: unknown, context: ActionContext): Promise<ManagedWindowChangeResult> {
        const p = await operationPreflight('window_create', async () => {
            const p = WindowCreateSchema.parse(params)
            assertWindowOptions(p, true)
            const urlCount = Array.isArray(p.url) ? p.url.length : p.url !== undefined ? 1 : 0
            if (p.type === 'popup' && urlCount + (p.tabId !== undefined ? 1 : 0) > 1) {
                throw new ExpectedOperationError('popup 窗口只支持一个页面；多个页面请使用 normal 窗口，未创建窗口')
            }
            if (p.tabId !== undefined) {
                const tab = await assertManagedTab(p.tabId, context, 'window_create')
                if (p.incognito !== undefined && p.incognito !== tab.incognito) {
                    throw new ExpectedOperationError('已有页面不能迁移到不同的隐身状态，未创建窗口')
                }
            }
            return p
        })
        assertActionActive(context)
        const window = await chrome.windows
            .create({
                url: p.url ?? (p.tabId === undefined ? 'about:blank' : undefined),
                tabId: p.tabId,
                focused: p.focused ?? false,
                incognito: p.incognito,
                left: p.left,
                top: p.top,
                width: p.width,
                height: p.height,
                state: p.state,
                type: p.type ?? 'normal',
                setSelfAsOpener: p.setSelfAsOpener,
            })
            .catch((error: unknown) => {
                throw structuredOperationError(
                    'CREATE_RESULT_UNKNOWN',
                    String(error),
                    '请用 browse list 核对实际窗口，勿自动重复创建或删除',
                    {
                        action: 'window_create',
                        createdTargetId: null,
                        managed: null,
                        actionExecuted: 'unknown',
                        actionStatus: 'unknown',
                        failureStage: 'create',
                    }
                )
            })
        if (window?.id === undefined) {
            throw structuredOperationError(
                'CREATE_RESULT_UNKNOWN',
                '创建窗口未返回 windowId',
                '请用 browse list 核对实际窗口',
                {
                    action: 'window_create',
                    createdTargetId: null,
                    managed: null,
                    actionExecuted: 'unknown',
                    actionStatus: 'unknown',
                    failureStage: 'create',
                }
            )
        }
        if ((window.type ?? p.type ?? 'normal') === 'normal') {
            setMcpWindowId(window.id)
        }
        let tabs = window.tabs ?? []
        let failureStage = 'snapshot'
        try {
            tabs = window.tabs ?? (await chrome.windows.get(window.id, { populate: true })).tabs ?? []
            const tabId = p.tabId ?? tabs[0]?.id
            // noinspection JSUnusedAssignment -- Read by catch after the awaited operation fails
            failureStage = 'storage'
            for (const tab of tabs) {
                if (tab.id !== undefined) {
                    await markManagedTab(tab.id, tab.id === p.tabId ? 'adopted' : 'created')
                }
            }
            // noinspection JSUnusedAssignment -- Read by catch after the awaited operation fails
            failureStage = 'snapshot'
            assertActionActive(context, { action: 'window_create', windowId: window.id })
            const after = p.focused ? await waitForWindowFocus(window.id) : await getWindowInfo(window.id)
            return {
                success: true,
                windowId: window.id,
                targetId: tabId !== undefined ? String(tabId) : undefined,
                before: null,
                after,
            }
        } catch (error) {
            const tabId = p.tabId ?? tabs[0]?.id
            throw structuredOperationError(
                'CREATE_INCOMPLETE',
                error instanceof Error ? error.message : String(error),
                '窗口已创建，请用 browse list 核对状态，勿自动重复创建或删除',
                {
                    action: 'window_create',
                    windowId: window.id,
                    targetId: tabId !== undefined ? String(tabId) : null,
                    createdTargetId: tabId !== undefined && tabId !== p.tabId ? String(tabId) : null,
                    createdTargetIds: tabs
                        .filter((tab) => tab.id !== undefined && tab.id !== p.tabId)
                        .map((tab) => String(tab.id)),
                    managed: tabId !== undefined ? isManagedTab({ id: tabId }) : null,
                    targets: tabs.map((tab) => ({ targetId: String(tab.id), managed: isManagedTab(tab) })),
                    actionExecuted: true,
                    actionStatus: 'partial',
                    failureStage,
                }
            )
        }
    }

    async windowClose(params: unknown, context: ActionContext): Promise<ManagedWindowChangeResult> {
        const p = WindowCloseSchema.parse(params)
        const before = await getWindowInfo(p.windowId)
        const unmanagedTabs = before.tabs.filter((tab) => !tab.managed)
        if (unmanagedTabs.length > 0) {
            throw structuredOperationError(
                'WINDOW_HAS_UNMANAGED_TABS',
                'closeWindow 拒绝关闭含非托管 tab 的窗口',
                '请逐页关闭已获授权的受控页并保留其他页，整窗关闭需要全部成员页面的明确授权',
                {
                    windowId: p.windowId,
                    unmanagedTabIds: unmanagedTabs.map((tab) => tab.id),
                    managedTabIds: before.tabs.filter((tab) => tab.managed).map((tab) => tab.id),
                }
            )
        }
        assertActionActive(context)
        await chrome.windows.remove(p.windowId)
        for (const tab of before.tabs) {
            await unmarkManagedTab(tab.id)
        }
        if (context.mcpWindowId === p.windowId) {
            setMcpWindowId(null)
        }
        return { success: true, windowId: p.windowId, before, after: null }
    }

    async getGroupLockSnapshot(action: string, params: unknown, context: ActionContext): Promise<chrome.tabs.Tab[]> {
        let tabIds: number[] = []
        let groupId: number | undefined
        switch (action) {
            case 'tabgroup_create':
                tabIds = TabGroupCreateSchema.parse(params).tabIds
                break
            case 'tabgroup_add': {
                const p = TabGroupAddSchema.parse(params)
                tabIds = p.tabIds ?? (p.tabId === undefined ? [] : [p.tabId])
                groupId = p.groupId ?? context.mcpTabGroupId ?? undefined
                break
            }
            case 'tabgroup_remove':
                tabIds = TabGroupRemoveSchema.parse(params).tabIds
                break
            case 'tabgroup_move':
                groupId = TabGroupMoveSchema.parse(params).groupId
                break
        }
        const requested = await waitForAction(Promise.all(tabIds.map((id) => getExistingTab(id))), context)
        const groups = new Set(requested.map((tab) => tab.groupId).filter((id) => id >= 0))
        if (groupId !== undefined) {
            groups.add(groupId)
        }
        const tabs = await waitForAction(chrome.tabs.query({}), context)
        const all = new Map(requested.map((tab) => [tab.id!, tab]))
        for (const tab of tabs) {
            if (groups.has(tab.groupId)) {
                all.set(tab.id!, tab)
            }
        }
        return [...all.values()].sort((a, b) => a.id! - b.id!)
    }

    async tabGroupCreate(params: unknown, context: ActionContext): Promise<ManagedGroupChangeResult> {
        const p = TabGroupCreateSchema.parse(params)
        return this.changeGroups(p.tabIds, context, 'tabgroup_create', async (tabs) => {
            const windowId = p.windowId ?? tabs[0]!.windowId
            if (p.windowId === undefined && tabs.some((tab) => tab.windowId !== windowId)) {
                throw new ExpectedOperationError('跨窗口创建分组需要指定 windowId，未执行')
            }
            const groupId = await chrome.tabs.group({
                tabIds: p.tabIds as [number, ...number[]],
                createProperties: { windowId },
            })
            assertActionActive(context, { action: 'tabgroup_create', groupId, windowId })
            await chrome.tabGroups.update(groupId, {
                title: p.title ?? 'MCP Chrome',
                color: p.color ?? 'cyan',
                collapsed: p.collapsed,
            })
            return groupId
        })
    }

    async tabGroupAdd(params: unknown, context: ActionContext): Promise<ManagedGroupChangeResult> {
        const p = TabGroupAddSchema.parse(params)

        const groupId = p.groupId ?? context.mcpTabGroupId
        if (groupId === null || groupId === undefined) {
            throw new ExpectedOperationError('groupPages 需要 groupId，未执行')
        }

        if ((p.tabId !== undefined) === (p.tabIds !== undefined)) {
            throw new ExpectedOperationError('tabId 与 tabIds 必须提供且只能提供一个，未执行')
        }
        const tabIds = p.tabIds ?? [p.tabId!]
        await waitForAction(chrome.tabGroups.get(groupId), context)
        return this.changeGroups(
            tabIds,
            context,
            'tabgroup_add',
            async () => {
                await chrome.tabs.group({ tabIds: tabIds as [number, ...number[]], groupId })
                return groupId
            },
            groupId
        )
    }

    async tabGroupRemove(params: unknown, context: ActionContext): Promise<ManagedGroupChangeResult> {
        const p = TabGroupRemoveSchema.parse(params)
        return this.changeGroups(p.tabIds, context, 'tabgroup_remove', async () => {
            await chrome.tabs.ungroup(p.tabIds as [number, ...number[]])
        })
    }

    async tabGroupUpdate(params: unknown, context?: ActionContext): Promise<ManagedGroupChangeResult> {
        const { groupId, ...properties } = TabGroupUpdateSchema.parse(params)
        if (Object.values(properties).every((value) => value === undefined)) {
            throw new ExpectedOperationError('updateGroup 需要 title、color 或 collapsed，未执行')
        }
        const before = await waitForAction(chrome.tabGroups.get(groupId), context)
        const tabsBefore = await waitForAction(chrome.tabs.query({ groupId }), context)
        assertActionActive(context)
        await chrome.tabGroups.update(groupId, properties)
        const after = await chrome.tabGroups.get(groupId)
        const tabsAfter = await chrome.tabs.query({ groupId })
        return {
            success: true,
            groupId,
            before: [groupToInfo(before, tabsBefore)],
            after: [groupToInfo(after, tabsAfter)],
            tabsBefore: tabsBefore.map((tab) => tabToInfo(tab)),
            tabsAfter: tabsAfter.map((tab) => tabToInfo(tab)),
        }
    }

    async tabGroupMove(params: unknown, context: ActionContext): Promise<ManagedGroupChangeResult> {
        const { groupId, ...properties } = TabGroupMoveSchema.parse(params)
        await waitForAction(chrome.tabGroups.get(groupId), context)
        const tabs = await waitForAction(chrome.tabs.query({ groupId }), context)
        return this.changeGroups(
            tabs.map((tab) => tab.id!),
            context,
            'tabgroup_move',
            async () => {
                await chrome.tabGroups.move(groupId, properties)
                return groupId
            },
            groupId
        )
    }

    private withWorkGroup<T>(groupId: number, context: ActionContext, action: () => Promise<T>): Promise<T> {
        return withActionLocks(this.workGroupLocks, [groupId], action, context)
    }

    private async changeGroups(
        tabIds: number[],
        context: ActionContext,
        action: string,
        operation: (tabs: chrome.tabs.Tab[]) => Promise<number | void>,
        destinationGroupId?: number
    ): Promise<ManagedGroupChangeResult> {
        const ids = [...new Set(tabIds)]
        if (!ids.length) {
            throw new ExpectedOperationError('分组没有可操作的页面，未执行')
        }
        const readMembers = () =>
            waitForAction(Promise.all(ids.map((id) => assertManagedTab(id, context, action))), context)
        const tabs = await readMembers()
        const groupIds = new Set(tabs.map((tab) => tab.groupId).filter((id) => id >= 0))
        if (destinationGroupId !== undefined) {
            groupIds.add(destinationGroupId)
        }
        const before = await waitForAction(this.groupInfos(groupIds), context)
        const tabsBefore = tabs.map((tab) => tabToInfo(tab))
        const current = await readMembers()
        if (
            current.some((tab, index) => tab.groupId !== tabs[index]!.groupId || tab.windowId !== tabs[index]!.windowId)
        ) {
            throw new ExpectedOperationError('分组成员或窗口已变化，未执行分组操作')
        }
        assertActionActive(context)
        const groupId = await operation(tabs)
        if (groupId !== undefined) {
            groupIds.add(groupId)
        }
        const tabsAfter = await Promise.all(ids.map(async (id) => tabToInfo(await getExistingTab(id))))
        const after = await this.groupInfos(groupIds)
        return { success: true, ...(groupId !== undefined ? { groupId } : {}), before, after, tabsBefore, tabsAfter }
    }

    private async groupInfos(groupIds: Set<number>): Promise<TabGroupInfo[]> {
        const [groups, tabs] = await Promise.all([chrome.tabGroups.query({}), chrome.tabs.query({})])
        return groups.filter((group) => groupIds.has(group.id)).map((group) => groupToInfo(group, tabs))
    }
}
