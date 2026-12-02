import { browserEventCommandSchema } from '../../../src/core/browser-event-schema'
import {
    type BrowserEventAction,
    BrowserEventController,
    type EventCommand,
    eventRefTarget,
} from '../../../src/core/browser-events'
import { StructuredToolError } from '../../../src/core/errors'
import { DEFAULT_TIMEOUT } from '../../../src/core/types'
import { ExpectedOperationError } from '../types/expected-errors'
import {
    type ActionContext,
    assertActionConnection,
    assertActionPage,
    assertManagedTab,
    assertReadableTab,
    waitForAction,
} from './action-utils'
import type { DebuggerManager } from './debugger-manager'

interface FetchOwner {
    controller: BrowserEventController
    pending: number
}

export class BrowserEventHandler {
    private readonly controllers = new Map<string, BrowserEventController>()
    private readonly fetchOwners = new Map<number, FetchOwner>()
    private readonly controllerReleases = new Map<string, Promise<void>>()
    private readonly controllerReleaseFailures = new Set<string>()
    constructor(
        private readonly debuggerManager: Pick<
            DebuggerManager,
            'addEventConsumer' | 'ensureAttached' | 'beforeDetach' | 'onCleanup'
        >
    ) {
        debuggerManager.addEventConsumer((tabId, method, params, sessionId) => {
            for (const controller of this.controllers.values()) {
                if (controller.identity.targetId !== String(tabId)) {
                    continue
                }
                if (method.startsWith('Fetch.') && this.fetchOwners.get(tabId)?.controller !== controller) {
                    continue
                }
                controller.handle(method, params, sessionId)
            }
        })
        debuggerManager.beforeDetach = (tabId, reason, owner) => this.suspendTab(tabId, reason, owner)
        debuggerManager.onCleanup = (tabId) => {
            void this.cleanupTab(tabId)
        }
    }

    controller(tabId: number, context: ActionContext): BrowserEventController {
        assertActionConnection(context)
        const owner = context.serverInstanceId
        if (!owner) {
            throw new ExpectedOperationError('Browser events require a server instance identity', false)
        }
        const key = this.key(tabId, owner)
        if (this.controllerReleases.has(key) || this.controllerReleaseFailures.has(key)) {
            throw new ExpectedOperationError('Browser event owner cleanup must complete before reuse', false)
        }
        let controller = this.controllers.get(key)
        if (!controller) {
            if (this.controllers.size >= 128) {
                throw new ExpectedOperationError(
                    'Browser event observation capacity reached; stop unused observations',
                    false
                )
            }
            controller = new BrowserEventController(
                { backend: 'extension', targetId: String(tabId), owner, generation: crypto.randomUUID() },
                (method, params, sessionId) => this.sendNative(tabId, method, params, sessionId)
            )
            this.controllers.set(key, controller)
        }
        return controller
    }

    async execute(raw: unknown, context: ActionContext): Promise<unknown> {
        const p = raw as { tabId?: number; action?: BrowserEventAction; command?: EventCommand; deadline?: number }
        const parsed = browserEventCommandSchema.parse({ action: p.action, command: p.command })
        let tabId = p.tabId
        const ref = 'ref' in parsed.command ? parsed.command.ref : undefined
        if (typeof ref === 'string') {
            const identity = eventRefTarget(ref)
            if (identity.backend !== 'extension' || (tabId !== undefined && String(tabId) !== identity.targetId)) {
                throw new ExpectedOperationError('Browser event ref target mismatch', false)
            }
            tabId = Number(identity.targetId)
        }
        if (!Number.isSafeInteger(tabId) || tabId! < 0) {
            throw new ExpectedOperationError('Browser events require an explicit tabId or ref', false)
        }
        const target = tabId!
        await this.waitForOwner(context, target)
        assertActionConnection(context)
        if (parsed.action === 'read') {
            await assertReadableTab(target, context, 'browser_events')
        } else {
            await waitForAction(assertManagedTab(target, context, 'browser_events'), context)
            assertActionConnection(context)
            if (this.usesFetch(parsed.action)) {
                this.assertFetchOwner(target, context)
            }
            await this.debuggerManager.ensureAttached(target, context)
        }
        return this.withController(target, context, parsed.action, (controller, assertActive) =>
            controller.command(parsed.action, parsed.command as EventCommand, context.signal, assertActive)
        )
    }

    async rawFetch(
        tabId: number,
        method: string,
        params: Record<string, unknown> | undefined,
        context: ActionContext
    ): Promise<unknown> {
        await this.waitForOwner(context, tabId)
        await assertActionPage(context, tabId)
        return this.withController(tabId, context, 'raw', (controller, assertActive) =>
            controller.rawFetch(method, params, assertActive)
        )
    }

    async suspendTab(tabId: number, reason: string, owner?: string | null): Promise<Record<string, unknown>> {
        const fetchOwner = this.fetchOwners.get(tabId)
        if (owner && fetchOwner && fetchOwner.controller.identity.owner !== owner) {
            return {
                targetId: String(tabId),
                suspended: false,
                reason: 'Fetch is controlled by another server instance',
                cleanupFailures: [],
                cleanupFailureDetails: [],
            }
        }
        const states = []
        for (const controller of this.controllers.values()) {
            if (controller.identity.targetId === String(tabId) && (!owner || controller.identity.owner === owner)) {
                states.push(await controller.suspend(reason))
            }
        }
        const suspended = states.every((state) => state.suspended === true)
        if (suspended && fetchOwner && !fetchOwner.pending && this.fetchOwners.get(tabId) === fetchOwner) {
            this.fetchOwners.delete(tabId)
        }
        return {
            targetId: String(tabId),
            suspended,
            observations: states,
            cleanupFailures: states.flatMap((state) => (state.cleanupFailures as string[]) ?? []),
            cleanupFailureDetails: states.flatMap(
                (state) => (state.cleanupFailureDetails as Array<Record<string, unknown>>) ?? []
            ),
        }
    }

    async cleanupTab(tabId: number): Promise<void> {
        for (const [key, controller] of this.controllers) {
            if (controller.identity.targetId === String(tabId)) {
                await controller
                    .dispose('debugger detached or page released')
                    .catch((error) =>
                        console.warn(
                            '[MCP] Browser event detach cleanup outcome unknown:',
                            controller.identity.targetId,
                            error
                        )
                    )
                if (this.controllers.get(key) === controller) {
                    this.controllers.delete(key)
                    if (this.fetchOwners.get(tabId)?.controller === controller) {
                        this.fetchOwners.delete(tabId)
                    }
                }
                this.controllerReleaseFailures.delete(key)
            }
        }
    }

    async waitForOwner(context: ActionContext, tabId?: number): Promise<void> {
        assertActionConnection(context)
        const owner = context.serverInstanceId
        if (!owner) {
            return
        }
        const keys =
            tabId === undefined
                ? [...this.controllers]
                      .filter(([, controller]) => controller.identity.owner === owner)
                      .map(([key]) => key)
                : [this.key(tabId, owner)]
        const pending = keys.flatMap((key) => {
            const controller = this.controllers.get(key)
            if (controller && this.controllerReleaseFailures.has(key) && !this.controllerReleases.has(key)) {
                return [this.releaseController(key, controller)]
            }
            const release = this.controllerReleases.get(key)
            return release ? [release] : []
        })
        if (!pending.length) {
            return
        }
        await waitForAction(Promise.all(pending), context)
        assertActionConnection(context)
    }

    async releaseOwner(owner: string): Promise<void> {
        const releases = [...this.controllers]
            .filter(([, controller]) => controller.identity.owner === owner)
            .map(([key, controller]) => this.releaseController(key, controller))
        const results = await Promise.allSettled(releases)
        const failure = results.find((result) => result.status === 'rejected')
        if (failure?.status === 'rejected') {
            throw failure.reason
        }
    }

    private releaseController(key: string, controller: BrowserEventController): Promise<void> {
        const pending = this.controllerReleases.get(key)
        if (pending) {
            return pending
        }
        const cleanup = controller.dispose('server disconnected').then(() => {
            if (this.controllers.get(key) === controller) {
                this.controllers.delete(key)
                const tabId = Number(controller.identity.targetId)
                if (this.fetchOwners.get(tabId)?.controller === controller) {
                    this.fetchOwners.delete(tabId)
                }
            }
        })
        this.controllerReleases.set(key, cleanup)
        void cleanup.then(
            () => {
                if (this.controllerReleases.get(key) === cleanup) {
                    this.controllerReleases.delete(key)
                    this.controllerReleaseFailures.delete(key)
                }
            },
            () => {
                if (this.controllerReleases.get(key) === cleanup) {
                    this.controllerReleases.delete(key)
                    this.controllerReleaseFailures.add(key)
                }
            }
        )
        return cleanup
    }

    private async sendNative(
        tabId: number,
        method: string,
        params?: Record<string, unknown>,
        sessionId?: string
    ): Promise<unknown> {
        const result = chrome.debugger.sendCommand({ tabId, ...(sessionId ? { sessionId } : {}) }, method, params)
        if (!method.startsWith('Fetch.') && method !== 'Page.enable') {
            return result
        }
        // A dispatched command keeps its own acknowledgement deadline after RPC cancellation.
        let timer: ReturnType<typeof setTimeout> | undefined
        try {
            return await Promise.race([
                result,
                new Promise<never>((_, reject) => {
                    timer = setTimeout(() => {
                        reject(
                            new StructuredToolError(
                                'EXECUTION_RESULT_UNKNOWN',
                                `Native acknowledgement timed out: ${method}`,
                                'Check the current browser event state before issuing another command',
                                {
                                    targetId: String(tabId),
                                    nativeSessionId: sessionId,
                                    method,
                                    actionExecuted: 'unknown',
                                    actionStatus: 'unknown',
                                    retryable: false,
                                }
                            )
                        )
                    }, DEFAULT_TIMEOUT)
                }),
            ])
        } finally {
            clearTimeout(timer)
        }
    }

    private key(tabId: number, owner: string): string {
        return `${tabId}\0${owner}`
    }

    private usesFetch(action: string): boolean {
        return ['route', 'httpAuth', 'download', 'raw'].includes(action)
    }

    private assertFetchOwner(tabId: number, context: ActionContext): void {
        const owner = this.fetchOwners.get(tabId)
        if (owner && owner.controller.identity.owner !== context.serverInstanceId) {
            throw new ExpectedOperationError('Fetch is controlled by another server instance on this page', false)
        }
    }

    private async withController<T>(
        tabId: number,
        context: ActionContext,
        action: string,
        run: (controller: BrowserEventController, assertActive: () => void) => Promise<T>
    ): Promise<T> {
        assertActionConnection(context)
        const usesFetch = this.usesFetch(action)
        if (usesFetch) {
            this.assertFetchOwner(tabId, context)
        }
        const controller = this.controller(tabId, context)
        const key = this.key(tabId, controller.identity.owner)
        const assertActive = () => {
            assertActionConnection(context)
            if (this.controllers.get(key) !== controller || this.controllerReleases.has(key)) {
                throw new ExpectedOperationError('Browser event owner changed before dispatch', false)
            }
        }
        if (!usesFetch) {
            return run(controller, assertActive)
        }
        const fetch = this.fetchOwners.get(tabId) ?? { controller, pending: 0 }
        this.fetchOwners.set(tabId, fetch)
        fetch.pending++
        try {
            return await run(controller, assertActive)
        } finally {
            fetch.pending--
            if (!fetch.pending && !controller.hasFetchState && this.fetchOwners.get(tabId) === fetch) {
                this.fetchOwners.delete(tabId)
            }
        }
    }
}
