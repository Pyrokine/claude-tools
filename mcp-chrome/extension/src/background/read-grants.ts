import { pageConditionMismatches } from '../../../src/core/browser-driver.js'
import { getExistingTab, pageConditionError, pageRevision } from './page-revision'

const KEY_PREFIX = 'mcp_read_grants_v4_'
const locks = new Map<string, Promise<void>>()
const revokedInstances = new Set<string>()

interface ReadGrant {
    tabId: number
    url: string
    documentId: string
    revision: string
}

const waitWithoutDeadline = <T>(read: Promise<T>): Promise<T> => read

type WaitForRead = typeof waitWithoutDeadline

async function getGrants(
    instanceId: string,
    assertActive?: () => void,
    waitForRead: WaitForRead = waitWithoutDeadline
): Promise<ReadGrant[]> {
    const key = KEY_PREFIX + instanceId
    const value: unknown = (await waitForRead(chrome.storage.session.get(key)))[key]
    assertActive?.()
    return Array.isArray(value)
        ? value.filter(
              (item): item is ReadGrant =>
                  item !== null &&
                  typeof item === 'object' &&
                  Number.isSafeInteger(item.tabId) &&
                  item.tabId >= 0 &&
                  typeof item.url === 'string' &&
                  typeof item.documentId === 'string' &&
                  item.documentId.length > 0 &&
                  typeof item.revision === 'string'
          )
        : []
}

async function update(
    instanceId: string,
    action: () => Promise<void>,
    assertActive?: () => void,
    waitForRead: WaitForRead = waitWithoutDeadline
): Promise<void> {
    // noinspection ES6MissingAwait -- 前一次更新同时用于顺序执行和等待更新结束
    const previous = locks.get(instanceId) ?? Promise.resolve()
    const next = waitForRead(previous).then(() => {
        assertActive?.()
        return action()
    })
    const settled = Promise.allSettled([previous, next]).then(() => {})
    locks.set(instanceId, settled)
    void settled.then(() => {
        if (locks.get(instanceId) === settled) {
            locks.delete(instanceId)
        }
    })
    await next
}

export async function readGrantDocumentId(
    instanceId: string | null | undefined,
    tabId: number,
    assertActive?: () => void,
    waitForRead: WaitForRead = waitWithoutDeadline
): Promise<string | null> {
    assertActive?.()
    if (!instanceId || revokedInstances.has(instanceId)) {
        return null
    }
    const tab = await waitForRead(getExistingTab(tabId))
    assertActive?.()
    const frame = await waitForRead(chrome.webNavigation.getFrame({ tabId, frameId: 0 }))
    assertActive?.()
    if (!frame?.documentId) {
        return null
    }
    const revision = pageRevision(tabId)
    const grant = (await getGrants(instanceId, assertActive, waitForRead)).find(
        (item) => item.tabId === tabId && item.url === tab.url && item.documentId === frame.documentId
    )
    if (!grant || revokedInstances.has(instanceId)) {
        return null
    }
    if (grant.revision === revision) {
        return frame.documentId
    }
    if (grant.revision.split(':', 1)[0] === revision.split(':', 1)[0]) {
        return null
    }

    let documentId: string | null = null
    await update(
        instanceId,
        async () => {
            if (revokedInstances.has(instanceId)) {
                return
            }
            const currentTab = await waitForRead(getExistingTab(tabId))
            assertActive?.()
            const currentFrame = await waitForRead(chrome.webNavigation.getFrame({ tabId, frameId: 0 }))
            assertActive?.()
            const currentRevision = pageRevision(tabId)
            const grants = await getGrants(instanceId, assertActive, waitForRead)
            const currentGrant = grants.find(
                (item) =>
                    item.tabId === tabId &&
                    item.url === currentTab.url &&
                    item.documentId === currentFrame?.documentId &&
                    (item.revision === currentRevision ||
                        item.revision.split(':', 1)[0] !== currentRevision.split(':', 1)[0])
            )
            if (!currentGrant || !currentFrame?.documentId) {
                return
            }
            currentGrant.revision = currentRevision
            assertActive?.()
            await chrome.storage.session.set({ [KEY_PREFIX + instanceId]: grants })
            documentId = currentFrame.documentId
        },
        assertActive,
        waitForRead
    )
    assertActive?.()
    return revokedInstances.has(instanceId) ? null : documentId
}

export async function hasReadGrant(
    instanceId: string | null | undefined,
    tabId: number,
    assertActive?: () => void,
    waitForRead?: WaitForRead
): Promise<boolean> {
    return (await readGrantDocumentId(instanceId, tabId, assertActive, waitForRead)) !== null
}

export async function setReadGrant(
    instanceId: string,
    tabId: number,
    allow: boolean,
    expected?: { url?: string; revision?: string; documentId?: string },
    assertActive?: () => void,
    waitForRead: WaitForRead = waitWithoutDeadline
): Promise<void> {
    await update(
        instanceId,
        async () => {
            const grants = (
                revokedInstances.has(instanceId) ? [] : await getGrants(instanceId, assertActive, waitForRead)
            ).filter((grant) => grant.tabId !== tabId)
            if (allow || expected?.documentId !== undefined) {
                const tab = await waitForRead(getExistingTab(tabId))
                assertActive?.()
                const frame = await waitForRead(chrome.webNavigation.getFrame({ tabId, frameId: 0 }))
                assertActive?.()
                if (!frame?.documentId) {
                    throw expected ? pageConditionError(tabId) : new Error('无法确认当前页面身份，未授予只读权限')
                }
                const initial = { url: tab.url ?? '', documentId: frame.documentId, revision: pageRevision(tabId) }
                const currentTab = await waitForRead(getExistingTab(tabId))
                assertActive?.()
                const currentFrame = await waitForRead(chrome.webNavigation.getFrame({ tabId, frameId: 0 }))
                assertActive?.()
                if (!currentFrame?.documentId || (expected && currentTab.url === undefined)) {
                    throw expected ? pageConditionError(tabId) : new Error('无法确认当前页面身份，未授予只读权限')
                }
                const current = {
                    url: currentTab.url ?? '',
                    documentId: currentFrame.documentId,
                    revision: pageRevision(tabId),
                }
                const mismatches = new Set([
                    ...pageConditionMismatches(expected ?? {}, current),
                    ...pageConditionMismatches(initial, current),
                ])
                if (currentFrame.url !== undefined && currentFrame.url !== current.url) {
                    mismatches.add('url')
                }
                if (mismatches.size) {
                    throw expected
                        ? pageConditionError(tabId, [...mismatches])
                        : new Error('页面身份已变化，未授予只读权限')
                }
                if (allow) {
                    grants.push({ tabId, ...current })
                }
            }
            assertActive?.()
            await chrome.storage.session.set({ [KEY_PREFIX + instanceId]: grants })
            if (allow) {
                revokedInstances.delete(instanceId)
            }
        },
        assertActive,
        waitForRead
    )
}

export async function revokeReadGrants(instanceId: string): Promise<void> {
    revokedInstances.add(instanceId)
    await update(instanceId, () => chrome.storage.session.remove(KEY_PREFIX + instanceId))
}

export async function revokeTabReadGrants(tabId: number): Promise<void> {
    const all = await chrome.storage.session.get(null)
    for (const key of Object.keys(all).filter((item) => item.startsWith(KEY_PREFIX))) {
        await setReadGrant(key.slice(KEY_PREFIX.length), tabId, false)
    }
}
