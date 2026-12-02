import { type PageConditionField, pageConditionMismatches } from '../../../src/core/browser-driver.js'
import { installDomHelpers } from '../../../src/core/dom-helpers.js'
import { ExpectedOperationError } from '../types/expected-errors'
import {
    StealthClickSchema,
    StealthInjectSchema,
    StealthKeySchema,
    StealthMouseSchema,
    StealthTypeSchema,
} from '../types/schemas'
import {
    type ActionContext,
    assertActionConnection,
    assertActionPage,
    assertManagedTab,
    assertScriptable,
    getTargetTabId,
    waitForAction,
} from './action-utils'
import { remainingNavigationTimeout } from './navigation-handler'
import { pageConditionError, pageRevision } from './page-revision'
import {
    injectStealthScripts,
    simulateKeyboardType,
    simulateKeyEvent,
    simulateMouseClick,
    simulateMouseEvent,
    type StealthScriptResult,
} from './page-scripts'

type StealthTarget = NonNullable<ActionContext['stealthTarget']>

function stealthTargetChanged(tabId: number, frameId: number, mismatches: PageConditionField[] = []) {
    return pageConditionError(tabId, mismatches, { frameId })
}

export class StealthHandler {
    async bindTarget(
        tabId: number,
        frameId: number,
        context: ActionContext,
        documentId?: string
    ): Promise<StealthTarget> {
        assertActionConnection(context)
        const revision = pageRevision(tabId)
        const frame = await this.readFrame(tabId, frameId, context)
        assertActionConnection(context)
        if (!frame?.documentId) {
            throw stealthTargetChanged(tabId, frameId)
        }
        const condition = frameId === 0 ? context.pageCondition : undefined
        const mismatches = pageConditionMismatches(
            { documentId, url: condition?.expectedUrl, revision },
            { documentId: frame.documentId, url: frame.url, revision: pageRevision(tabId) }
        )
        if (condition && frame.documentId !== condition.documentId && !mismatches.includes('documentId')) {
            mismatches.push('documentId')
        }
        if (mismatches.length) {
            throw stealthTargetChanged(tabId, frameId, mismatches)
        }
        return { tabId, frameId, documentId: frame.documentId, url: frame.url, revision }
    }

    async stealthClick(params: unknown, context: ActionContext): Promise<{ success: boolean }> {
        const p = StealthClickSchema.parse(params)
        const bound = await this.prepareTarget(p, context, 'stealth_click')
        return this.dispatch(bound, context, simulateMouseClick, [
            p.x,
            p.y,
            p.button || 'left',
            p.clickCount ?? 1,
            p.refId ?? null,
            {
                altKey: Boolean((p.modifiers ?? 0) & 1),
                ctrlKey: Boolean((p.modifiers ?? 0) & 2),
                metaKey: Boolean((p.modifiers ?? 0) & 4),
                shiftKey: Boolean((p.modifiers ?? 0) & 8),
            },
            bound.deadline ?? null,
            bound.url,
        ])
    }

    async stealthType(params: unknown, context: ActionContext): Promise<{ success: boolean }> {
        const p = StealthTypeSchema.parse(params)
        const bound = await this.prepareTarget(p, context, 'stealth_type')
        const result = await this.dispatch(bound, context, simulateKeyboardType, [
            p.text,
            p.delay ?? 0,
            bound.deadline ?? null,
            bound.url,
        ])
        if (!result.success) {
            throw new ExpectedOperationError(result.error ?? 'stealth_type 未返回成功结果')
        }
        return result
    }

    async stealthKey(params: unknown, context: ActionContext): Promise<{ success: boolean }> {
        const p = StealthKeySchema.parse(params)
        const bound = await this.prepareTarget(p, context, 'stealth_key')
        return this.dispatch(bound, context, simulateKeyEvent, [
            p.key,
            p.type || 'press',
            p.modifiers || [],
            bound.deadline ?? null,
            bound.url,
        ])
    }

    async stealthMouse(params: unknown, context: ActionContext): Promise<{ success: boolean }> {
        const p = StealthMouseSchema.parse(params)
        const bound = await this.prepareTarget(p, context, 'stealth_mouse')
        return this.dispatch(bound, context, simulateMouseEvent, [
            p.type,
            p.x,
            p.y,
            p.button || 'left',
            bound.deadline ?? null,
            {
                altKey: Boolean((p.modifiers ?? 0) & 1),
                ctrlKey: Boolean((p.modifiers ?? 0) & 2),
                metaKey: Boolean((p.modifiers ?? 0) & 4),
                shiftKey: Boolean((p.modifiers ?? 0) & 8),
            },
            bound.url,
        ])
    }

    async stealthInject(params: unknown, context: ActionContext): Promise<{ success: boolean }> {
        const p = StealthInjectSchema.parse(params) ?? {}
        const bound = await this.prepareTarget(p, context, 'stealth_inject')
        return this.dispatch(bound, context, injectStealthScripts, [bound.deadline ?? null, bound.url])
    }

    private async dispatch<Args extends unknown[]>(
        bound: StealthTarget & Pick<ActionContext, 'deadline'>,
        context: ActionContext,
        func: (...args: [...Args, string | null]) => StealthScriptResult | Promise<StealthScriptResult>,
        args: Args
    ): Promise<StealthScriptResult> {
        assertActionConnection({ ...context, deadline: bound.deadline })
        const { tabId, frameId, documentId } = bound
        const [ack] = await chrome.scripting.executeScript({
            target: { tabId, documentIds: [documentId] },
            world: 'MAIN',
            func,
            args: [...args, frameId === 0 ? null : (context.pageCondition?.expectedUrl ?? null)],
        })
        const result = ack?.result as StealthScriptResult | undefined
        if (!result || typeof result.success !== 'boolean') {
            throw new ExpectedOperationError('未收到合成动作的执行结果')
        }
        if (result.stopped) {
            const actionExecuted = result.actionExecuted === true
            const timedOut = result.stopped === 'timeout'
            const mismatches: PageConditionField[] = result.stopped === 'url_mismatch' ? ['url'] : []
            if (!timedOut && !actionExecuted) {
                throw stealthTargetChanged(tabId, frameId, mismatches)
            }
            throw new ExpectedOperationError(
                JSON.stringify({
                    error: {
                        code: timedOut ? 'TIMEOUT' : 'ACTION_INTERRUPTED',
                        message: result.error ?? '合成动作在派发前超时',
                        context: {
                            targetId: String(tabId),
                            frameId,
                            ...(mismatches.length ? { mismatchedConditions: mismatches } : {}),
                            actionExecuted,
                            actionStatus: actionExecuted ? 'partial' : 'not_started',
                            retryable: false,
                        },
                    },
                }),
                actionExecuted ? undefined : false
            )
        }
        return result
    }

    private async prepareTarget(
        {
            tabId,
            frameId = 0,
            documentId,
            deadline: suppliedDeadline,
        }: {
            tabId?: number
            frameId?: number
            documentId?: string
            deadline?: number
        },
        context: ActionContext,
        operation: string
    ): Promise<StealthTarget & Pick<ActionContext, 'deadline'>> {
        assertActionConnection(context)
        const deadline =
            suppliedDeadline === undefined
                ? context.deadline
                : Math.min(suppliedDeadline, context.deadline ?? suppliedDeadline)
        if (deadline !== undefined) {
            remainingNavigationTimeout(deadline)
        }
        context = { ...context, deadline }
        const resolvedTabId = context.stealthTarget?.tabId ?? (await waitForAction(getTargetTabId(tabId), context))
        await waitForAction(assertManagedTab(resolvedTabId, context, operation), context)
        await waitForAction(assertScriptable(resolvedTabId), context)
        const bound = context.stealthTarget ?? (await this.bindTarget(resolvedTabId, frameId, context, documentId))
        const verify = async () => {
            await assertActionPage(context, resolvedTabId)
            const current = await this.readFrame(resolvedTabId, frameId, context)
            assertActionConnection(context)
            if (!current?.documentId) {
                throw stealthTargetChanged(resolvedTabId, frameId)
            }
            const mismatches = pageConditionMismatches(bound, {
                frameId,
                documentId: current.documentId,
                url: current.url,
                revision: pageRevision(resolvedTabId),
            })
            if (documentId !== undefined && documentId !== bound.documentId && !mismatches.includes('documentId')) {
                mismatches.push('documentId')
            }
            if (mismatches.length) {
                throw stealthTargetChanged(resolvedTabId, frameId, mismatches)
            }
        }
        await verify()
        const target = { tabId: resolvedTabId, documentIds: [bound.documentId] }
        const setup = await waitForAction(
            chrome.scripting.executeScript({ target, world: 'MAIN', func: installDomHelpers }),
            context
        ).catch((error: unknown) => {
            assertActionConnection(context)
            throw new ExpectedOperationError(error instanceof Error ? error.message : String(error), false)
        })
        if (!setup[0] || (setup[0] as { error?: unknown }).error) {
            throw new ExpectedOperationError('DOM helper installation failed before stealth input', false)
        }
        await verify()
        return { ...bound, deadline }
    }

    private async readFrame(tabId: number, frameId: number, context: ActionContext) {
        return waitForAction(chrome.webNavigation.getFrame({ tabId, frameId }), context).catch((error: unknown) => {
            assertActionConnection(context)
            throw new ExpectedOperationError(error instanceof Error ? error.message : String(error), false)
        })
    }
}
