import type { UserActionKind } from '../core/browser-driver.js'
import { sanitizeErrorMessage } from '../core/error-sanitizer.js'
import {
    formatErrorResponse,
    getErrorPageContext,
    getErrorSource,
    getUnconfirmedAction,
    setErrorPageContext,
} from '../core/errors.js'
import type { getUnifiedSession } from '../core/index.js'
import { isControlledTempOutput, remainingNavigationTimeout, TEMP_OUTPUT_RETENTION } from '../core/utils.js'
import { sanitizeUrlRecord } from './network-sanitizer.js'

type Session = ReturnType<typeof getUnifiedSession>
type Snapshot = Awaited<ReturnType<Session['getPageSnapshot']>>
type ToolResponse = {
    content: Array<{ type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string }>
    isError?: boolean
}

export async function withPageResponse<T extends ToolResponse>(
    session: Session,
    targetId: string | undefined,
    action: () => Promise<T>,
    creatingPage = false,
    deadline?: number,
    signal?: AbortSignal,
    independentMetadata = false,
    afterTimeout?: number
): Promise<T> {
    const requestDeadline = deadline === undefined ? undefined : deadline + (afterTimeout ?? 0)
    const withContext = independentMetadata
        ? session.withMetadataContext.bind(session)
        : session.withTabLock.bind(session)
    return withContext(
        async () => {
            let contextDeadline = deadline
            const remaining = () =>
                contextDeadline === undefined ? undefined : remainingNavigationTimeout(contextDeadline)
            const defaultTargetIdBefore = session.getCurrentTargetId()
            const targetIdBefore = creatingPage ? null : (targetId ?? defaultTargetIdBefore)
            let before: Snapshot | null = null
            let response: T | undefined
            let failure: unknown
            let failed = false
            let beforeReadFailed = false
            try {
                try {
                    const readBefore = () => session.getPageSnapshot(targetIdBefore!, remaining())
                    before = targetIdBefore
                        ? afterTimeout !== undefined && deadline !== undefined
                            ? await session.withRequestDeadline(readBefore, deadline)
                            : await readBefore()
                        : null
                } catch (error) {
                    beforeReadFailed = true
                    // noinspection ExceptionCaughtLocallyJS -- 外层保留读取阶段，随后统一生成页面上下文
                    throw error
                }
                signal?.throwIfAborted()
                session.assertRequestActive?.()
                response = await action()
            } catch (error) {
                failure = error
                failed = true
            }
            if (afterTimeout !== undefined) {
                contextDeadline = Math.min(requestDeadline ?? Infinity, Date.now() + afterTimeout)
            }
            const first = response?.content[0]
            const data: unknown = first?.type === 'text' ? JSON.parse(first.text) : null
            const payload =
                data && typeof data === 'object' && !Array.isArray(data) ? (data as Record<string, unknown>) : null
            const failureBody = failed ? JSON.parse(formatErrorResponse(failure).content[0]!.text) : null
            const responseError = payload?.error as { context?: Record<string, unknown> } | undefined
            const creationContext = (failureBody?.error?.context ?? responseError?.context) as
                Record<string, unknown> | undefined
            const createdId = payload?.createdTargetId ?? creationContext?.createdTargetId
            const createdTargetId = typeof createdId === 'string' ? createdId : null
            const defaultTargetIdAfter = session.getCurrentTargetId()
            const actualTargetId = creatingPage
                ? (createdTargetId ?? (failed || response?.isError ? null : defaultTargetIdAfter))
                : (targetId ?? targetIdBefore ?? defaultTargetIdAfter)
            let after: Snapshot | null = null
            let contextError: string | undefined
            let contextFailure: ReturnType<typeof getUnconfirmedAction>
            const recordContextFailure = (error: unknown, stage: string) => {
                if (!contextFailure) {
                    contextError = sanitizeErrorMessage(error)
                    contextFailure = getUnconfirmedAction(error, stage)
                }
            }
            const requestActive = () => {
                try {
                    signal?.throwIfAborted()
                    session.assertRequestActive?.()
                    if (
                        (afterTimeout === undefined && failed && getErrorSource(failure) === 'budget') ||
                        (contextDeadline !== undefined && Date.now() >= contextDeadline)
                    ) {
                        contextError ??= '请求已结束，未继续读取页面状态'
                        return false
                    }
                    return true
                } catch (error) {
                    contextError ??= sanitizeErrorMessage(error)
                    return false
                }
            }
            const activeAfterAction = requestActive()
            if (actualTargetId && failed && targetIdBefore && !before) {
                contextError = '操作前页面状态读取失败，未继续读取页面状态'
            }
            if (activeAfterAction && actualTargetId && (!failed || before || !targetIdBefore)) {
                let stage = 'context_targets'
                try {
                    const targets = await session.listTargets(remaining(), { preserveDefaultTarget: true })
                    if (requestActive() && targets.some((page) => page.targetId === actualTargetId)) {
                        stage = 'context_snapshot'
                        after = await session.getPageSnapshot(actualTargetId, remaining())
                    }
                } catch (error) {
                    recordContextFailure(error, stage)
                }
            }
            let browserActiveTargetId: string | null = null
            let browserActiveTargetStatus: 'reported' | 'unavailable' = 'unavailable'
            if (requestActive() && session.getMode() === 'extension') {
                try {
                    const topology = await session.listTopology(remaining(), { preserveDefaultTarget: true })
                    if (topology) {
                        browserActiveTargetId = topology.activeTargetId ?? null
                        browserActiveTargetStatus = 'reported'
                    }
                } catch (error) {
                    recordContextFailure(error, 'context_topology')
                }
            }
            const targetRestoration = session.getTargetRestoration()
            const pageContext = {
                targetId: actualTargetId ?? null,
                targetSource: creatingPage
                    ? createdTargetId
                        ? 'created'
                        : failed || response?.isError
                          ? 'unconfirmed'
                          : 'reused'
                    : targetId
                      ? 'explicit'
                      : defaultTargetIdBefore
                        ? 'default'
                        : actualTargetId
                          ? 'created'
                          : 'none',
                before: before ? sanitizeUrlRecord(before) : null,
                after: after ? sanitizeUrlRecord(after) : null,
                defaultTargetIdBefore,
                defaultTargetIdAfter,
                defaultTargetChanged: defaultTargetIdBefore !== defaultTargetIdAfter,
                browserActiveTargetId,
                browserActiveTargetStatus,
                ...(contextError ? { contextError } : {}),
                ...(contextFailure ? { contextFailure } : {}),
                ...(failed
                    ? {
                          contextPhase: beforeReadFailed
                              ? 'before'
                              : getErrorPageContext(failure)?.contextPhase === 'precondition'
                                ? 'precondition'
                                : getErrorPageContext(failure)?.contextPhase === 'preparation'
                                  ? 'preparation'
                                  : 'action',
                      }
                    : {}),
                ...(targetRestoration ? { targetRestoration } : {}),
            }
            if (failed) {
                throw setErrorPageContext(failure, pageContext)
            }
            if (first?.type === 'text' && payload) {
                const comparison = (payload.metadata as Record<string, unknown> | undefined)?.comparison as
                    Record<string, unknown> | undefined
                const temporaryOutput =
                    !response?.isError &&
                    [payload.output, payload.path, comparison?.diffOutput].some(
                        (path) => typeof path === 'string' && isControlledTempOutput(path)
                    )
                first.text = JSON.stringify(
                    { ...payload, pageContext, ...(temporaryOutput ? { retention: TEMP_OUTPUT_RETENTION } : {}) },
                    null,
                    2
                )
            }
            return response!
        },
        requestDeadline,
        signal,
        deadline
    )
}

export function withPageContext<T extends ToolResponse>(
    session: Session,
    targetId: string | undefined,
    action: () => Promise<T>,
    deadline?: number,
    signal?: AbortSignal,
    userAction?: UserActionKind,
    afterTimeout?: number
): Promise<T> {
    const requestDeadline = deadline === undefined ? undefined : deadline + (afterTimeout ?? 0)
    const run = () =>
        session.withTabId(
            targetId,
            afterTimeout !== undefined && deadline !== undefined
                ? () => session.withRequestDeadline(action, deadline)
                : action,
            deadline,
            afterTimeout === undefined ? undefined : requestDeadline
        )
    return withPageResponse(
        session,
        targetId,
        userAction ? () => session.withUserAction(userAction, run) : run,
        false,
        deadline,
        signal,
        false,
        afterTimeout
    )
}
