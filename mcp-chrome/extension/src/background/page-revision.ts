import {
    pageConditionFailureMessage,
    type PageConditionField,
    pageConditionMismatches,
} from '../../../src/core/browser-driver.js'
import { ExpectedOperationError } from '../types/expected-errors'

const epoch = crypto.randomUUID()
const revisions = new Map<number, number>()

export function pageRevision(tabId: number): string {
    return `${epoch}:${revisions.get(tabId) ?? 0}`
}

export function advancePageRevision(tabId: number): void {
    revisions.set(tabId, (revisions.get(tabId) ?? 0) + 1)
}

export function forgetPageRevision(tabId: number): void {
    revisions.delete(tabId)
}

export async function getExistingTab(tabId: number): Promise<chrome.tabs.Tab> {
    try {
        return await chrome.tabs.get(tabId)
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        if (message === `No tab with id: ${tabId}.` || message === `No tab with id: ${tabId}`) {
            throw new ExpectedOperationError(message)
        }
        throw error
    }
}

export async function pageSnapshot(tabId: number): Promise<{ targetId: string; url: string; revision: string }> {
    const tab = await getExistingTab(tabId)
    return { targetId: String(tabId), url: tab.url ?? '', revision: pageRevision(tabId) }
}

export function pageConditionError(
    tabId: number,
    mismatches: PageConditionField[] = [],
    context?: Record<string, unknown>
): ExpectedOperationError {
    return new ExpectedOperationError(
        JSON.stringify({
            error: {
                code: 'ACTION_PRECONDITION_FAILED',
                message:
                    context?.reason === 'document_unavailable'
                        ? '无法确认当前页面的主文档，未执行动作'
                        : pageConditionFailureMessage(mismatches),
                ...(context?.reason === 'document_unavailable'
                    ? { suggestion: '用 browse(action="list") 查看页面状态，待文档加载后重新核对 URL 和 revision' }
                    : {}),
                context: {
                    targetId: String(tabId),
                    ...context,
                    ...(mismatches.length ? { mismatchedConditions: mismatches } : {}),
                    actionExecuted: false,
                    actionStatus: 'not_started',
                    retryable: false,
                },
            },
        }),
        false
    )
}

export async function assertPageCondition(
    tabId: number,
    expectedUrl?: string,
    expectedRevision?: string
): Promise<void> {
    const current = await pageSnapshot(tabId)
    const mismatches = pageConditionMismatches({ url: expectedUrl, revision: expectedRevision }, current)
    if (mismatches.length) {
        throw pageConditionError(tabId, mismatches, {
            expectedUrl: expectedUrl ?? null,
            expectedRevision: expectedRevision ?? null,
            actualUrl: current.url,
            actualRevision: current.revision,
        })
    }
}
