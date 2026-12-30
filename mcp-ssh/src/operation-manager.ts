import { randomBytes, randomUUID } from 'node:crypto'
import { abortSshChannel } from './ssh-channel.js'
import type {
    CommandChannel,
    OperationCancelResult,
    OperationInfo,
    OperationReadResult,
    OperationStartOptions,
    OperationStatus,
    SyncOperation,
    SyncOperationResult,
    TransferProgress,
} from './types.js'
import { ensureUtf8Boundary, utf8SafeEnd } from './utf8.js'

export const DEFAULT_OPERATION_MAX_OUTPUT_BYTES = 1024 * 1024
export const HARD_OPERATION_MAX_OUTPUT_BYTES = 8 * 1024 * 1024
export const DEFAULT_OPERATION_READ_BYTES = 64 * 1024
export const HARD_OPERATION_READ_BYTES = 1024 * 1024
export const DEFAULT_OPERATION_RETENTION_MS = 60 * 60_000
export const MAX_OPERATION_RETENTION_MS = 24 * 60 * 60_000
export const DEFAULT_OPERATION_START_TIMEOUT_MS = 30_000
export const MAX_OPERATION_START_TIMEOUT_MS = 600_000
export const MAX_OPERATION_WAIT_MS = 30_000

export class OperationStartError extends Error {
    constructor(
        message: string,
        readonly details: Record<string, unknown>
    ) {
        super(message)
        this.name = 'OperationStartError'
    }
}

const MARKER_PREFIX = '__MCP_SSH_OPERATION__'
const MARKER_LINE_LIMIT = 512

export interface OperationDependencies {
    openStream(
        alias: string,
        command: string,
        marker: string,
        options: OperationStartOptions,
        adopt: (stream: CommandChannel) => void
    ): Promise<void>
    cancelRemote(
        alias: string,
        pid: number,
        marker: string,
        processGroup: boolean,
        options: OperationStartOptions,
        processCreatedAt?: string
    ): Promise<{ success: boolean; error?: string; cancellationStatus?: 'unsupported' | 'unknown' }>
}

type PendingTermination =
    { type: 'close'; code: number | null; signal: string | null } | { type: 'error'; error: Error }

interface OperationRecord {
    operationId: string
    alias: string
    marker: string
    sync?: {
        controller: AbortController
        completion?: Promise<void>
        disconnected?: boolean
        dispatched?: boolean
        lastProgress?: TransferProgress
    }
    waiters?: Set<() => void>
    status: OperationStatus
    pid: number | null
    processGroup: boolean
    markerVerified: boolean
    processCreatedAt?: string
    cancelRequested: boolean
    cancelInFlight: boolean
    pendingTermination: PendingTermination | null
    startedAt: number
    finishedAt: number | null
    expiresAt: number | null
    retentionMs: number
    exitCode: number | null
    signal: string | null
    stdout: Buffer
    stderr: Buffer
    stdoutBytes: number
    stderrBytes: number
    stdoutTruncated: boolean
    stderrTruncated: boolean
    maxOutputBytes: number
    markerBuffer: Buffer
    stream?: CommandChannel
    options: OperationStartOptions
    error?: string
}

export class OperationManager {
    private readonly operations = new Map<string, OperationRecord>()
    private readonly pendingStarts = new Map<string, string>()
    private readonly sweeper: NodeJS.Timeout

    constructor(
        private readonly dependencies: OperationDependencies,
        private readonly now: () => number = Date.now
    ) {
        this.sweeper = setInterval(() => this.sweepExpired(), 60_000)
        this.sweeper.unref?.()
    }

    async start(alias: string, command: string, options: OperationStartOptions = {}): Promise<OperationInfo> {
        const pendingOperationId = this.pendingStarts.get(alias)
        if (pendingOperationId) {
            throw new OperationStartError(
                `Alias '${alias}' already has an operation start awaiting SSH channel setup`,
                {
                    alias,
                    operationId: pendingOperationId,
                    retryable: true,
                    suggestion: '等待当前 operation start 完成，或断开该 alias 以释放未完成的 SSH channel request',
                }
            )
        }

        const startTimeoutMs = this.normalizeStartTimeoutMs(options.startTimeoutMs)
        const record = this.createRecord(alias, { ...options, startTimeoutMs })
        const { operationId, marker } = record
        this.pendingStarts.set(alias, operationId)

        const opening = this.dependencies.openStream(alias, command, marker, record.options, (stream) => {
            if (record.stream) {
                abortSshChannel(stream)
                throw new Error('Operation stream was adopted more than once')
            }
            if (record.finishedAt !== null) {
                abortSshChannel(stream)
                throw new Error('Operation stream arrived after operation start finished')
            }
            record.stream = stream
            this.attachStream(record, stream)
        })
        void opening.then(
            () => this.clearPendingStart(alias, operationId),
            () => this.clearPendingStart(alias, operationId)
        )

        let timer: NodeJS.Timeout | undefined
        try {
            await Promise.race([
                opening,
                new Promise<never>((_resolve, reject) => {
                    timer = setTimeout(() => {
                        reject(
                            new OperationStartError(`Operation start timed out after ${startTimeoutMs}ms`, {
                                alias,
                                operationId,
                                startTimeoutMs,
                                status: 'unknown',
                                retryable: false,
                                suggestion:
                                    'SSH channel request 状态无法确认；使用 ssh_operation_status 查询记录，' +
                                    '必要时用 ssh_disconnect 释放底层 pending channel',
                            })
                        )
                    }, startTimeoutMs)
                }),
            ])
        } catch (error) {
            if (record.finishedAt === null) {
                record.status = error instanceof OperationStartError ? 'unknown' : 'failed'
                record.error = error instanceof Error ? error.message : String(error)
                this.finish(record)
            }
            abortSshChannel(record.stream)
            if (error instanceof OperationStartError) {
                throw error
            }
            throw new OperationStartError(record.error ?? 'Operation start failed', {
                alias,
                operationId,
                status: record.status,
                retryable: false,
            })
        } finally {
            if (timer) {
                clearTimeout(timer)
            }
        }

        if (!record.stream) {
            record.status = 'failed'
            record.error = 'Operation stream was not adopted'
            this.finish(record)
            throw new OperationStartError(record.error, {
                alias,
                operationId,
                status: record.status,
                retryable: false,
            })
        }
        return this.info(record)
    }

    startSync(alias: string, run: SyncOperation): OperationInfo {
        this.sweepExpired()
        const active = Array.from(this.operations.values()).find(
            (record) => record.alias === alias && record.sync && record.finishedAt === null
        )
        if (active) {
            throw new OperationStartError(`Alias '${alias}' already has an active background sync`, {
                alias,
                operationId: active.operationId,
                retryable: false,
            })
        }
        const record = this.createRecord(alias)
        const sync: NonNullable<OperationRecord['sync']> = { controller: new AbortController() }
        record.sync = sync
        const { signal } = sync.controller
        sync.completion = new Promise<void>((resolve) => setImmediate(resolve)).then(async () => {
            try {
                signal.throwIfAborted()
                record.status = 'running'
                const result = await run(
                    signal,
                    (progress) => {
                        sync.lastProgress = progress
                    },
                    () => {
                        sync.dispatched = true
                    }
                )
                this.settleSync(record, result)
            } catch (error) {
                record.error = error instanceof Error ? error.message : String(error)
                this.settleSync(record, {
                    success: false,
                    operationStatus: sync.dispatched ? 'unknown' : 'failed',
                    cancelled: record.cancelRequested || undefined,
                    error: record.error,
                })
            } finally {
                sync.completion = undefined
                this.finish(record)
            }
        })
        return this.info(record)
    }

    status(operationId: string): OperationInfo {
        return this.info(this.requireOperation(operationId))
    }

    async wait(operationId: string, waitMs: number, signal?: AbortSignal): Promise<OperationInfo> {
        if (!Number.isSafeInteger(waitMs) || waitMs <= 0 || waitMs > MAX_OPERATION_WAIT_MS) {
            throw new Error(`waitMs must be between 1 and ${MAX_OPERATION_WAIT_MS}`)
        }
        signal?.throwIfAborted()
        const record = this.requireOperation(operationId)
        if (record.finishedAt !== null) {
            return this.info(record)
        }
        return new Promise((resolve, reject) => {
            const waiters = (record.waiters ??= new Set())
            const cleanup = (): void => {
                clearTimeout(timer)
                signal?.removeEventListener('abort', cancelWait)
                waiters.delete(notify)
                if (waiters.size === 0) {
                    record.waiters = undefined
                }
            }
            const notify = (): void => {
                cleanup()
                resolve(this.info(record))
            }
            const cancelWait = (): void => {
                cleanup()
                reject(signal!.reason)
            }
            const timer = setTimeout(notify, waitMs)
            waiters.add(notify)
            signal?.addEventListener('abort', cancelWait, { once: true })
        })
    }

    read(
        operationId: string,
        options: { stdoutOffset?: number; stderrOffset?: number; maxBytes?: number } = {}
    ): OperationReadResult {
        const record = this.requireOperation(operationId)
        const maxReadBytes = this.normalizeReadBytes(options.maxBytes)
        const stdoutOffset = this.normalizeOffset(options.stdoutOffset, record.stdout.length, 'stdoutOffset')
        const stderrOffset = this.normalizeOffset(options.stderrOffset, record.stderr.length, 'stderrOffset')
        ensureUtf8Boundary(record.stdout, stdoutOffset, 'stdoutOffset')
        ensureUtf8Boundary(record.stderr, stderrOffset, 'stderrOffset')
        const stdoutRequestedEnd = Math.min(record.stdout.length, stdoutOffset + maxReadBytes)
        const stdoutEnd = utf8SafeEnd(record.stdout, stdoutOffset, stdoutRequestedEnd, 'stdout')
        if (
            record.finishedAt !== null &&
            !record.stdoutTruncated &&
            stdoutRequestedEnd === record.stdout.length &&
            stdoutEnd < stdoutRequestedEnd
        ) {
            throw new Error('Operation output contains an incomplete UTF-8 sequence in stdout')
        }
        const stdout = record.stdout.subarray(stdoutOffset, stdoutEnd)
        const nextStdoutOffset =
            record.stdoutTruncated && stdoutRequestedEnd === record.stdout.length ? stdoutRequestedEnd : stdoutEnd
        const remaining = maxReadBytes - stdout.length
        const stderrRequestedEnd = Math.min(record.stderr.length, stderrOffset + remaining)
        const stderrEnd = utf8SafeEnd(
            record.stderr,
            stderrOffset,
            stderrRequestedEnd,
            'stderr',
            stderrRequestedEnd < record.stderr.length,
            nextStdoutOffset > stdoutOffset
        )
        if (
            record.finishedAt !== null &&
            !record.stderrTruncated &&
            stderrRequestedEnd === record.stderr.length &&
            stderrEnd < stderrRequestedEnd
        ) {
            throw new Error('Operation output contains an incomplete UTF-8 sequence in stderr')
        }
        const stderr = record.stderr.subarray(stderrOffset, stderrEnd)
        const nextStderrOffset =
            record.stderrTruncated && stderrRequestedEnd === record.stderr.length ? stderrRequestedEnd : stderrEnd

        return {
            ...this.info(record),
            stdout: stdout.toString('utf8'),
            stderr: stderr.toString('utf8'),
            stdoutOffset,
            stderrOffset,
            nextStdoutOffset,
            nextStderrOffset,
            readBytes: stdout.length + stderr.length,
            maxReadBytes,
        }
    }

    async cancel(operationId: string): Promise<OperationCancelResult> {
        const record = this.requireOperation(operationId)
        if (record.status !== 'starting' && record.status !== 'running') {
            return {
                ...this.info(record),
                success: false,
                cancelRequested: record.cancelRequested,
                retryable: false,
                cancellationStatus: 'not_applicable',
                verificationError: `Operation is ${record.status}`,
            }
        }
        if (record.sync) {
            if (record.sync.controller.signal.aborted) {
                return {
                    ...this.info(record),
                    success: false,
                    retryable: false,
                    cancellationStatus: 'unknown',
                    verificationError: 'Sync is already stopping; check its final status',
                }
            }
            record.cancelRequested = true
            record.sync.controller.abort(new Error('Background sync cancelled'))
            return {
                ...this.info(record),
                success: true,
                retryable: false,
                cancellationStatus: 'requested',
            }
        }
        if (!record.markerVerified || record.pid === null) {
            return {
                ...this.info(record),
                success: false,
                cancelRequested: false,
                retryable: true,
                cancellationStatus: 'unknown',
                verificationError: 'Remote operation marker has not been verified',
            }
        }

        if (record.cancelInFlight) {
            return {
                ...this.info(record),
                success: false,
                cancelRequested: record.cancelRequested,
                retryable: true,
                cancellationStatus: 'unknown',
                verificationError: 'Remote cancellation is already in progress',
            }
        }

        record.cancelInFlight = true
        let result: { success: boolean; error?: string; cancellationStatus?: 'unsupported' | 'unknown' }
        try {
            result = await this.dependencies.cancelRemote(
                record.alias,
                record.pid,
                record.marker,
                record.processGroup,
                record.options,
                record.processCreatedAt
            )
        } catch (error) {
            record.cancelInFlight = false
            this.finishPendingTermination(record)
            throw error
        }
        record.cancelInFlight = false
        if (result.success) {
            record.cancelRequested = true
        }
        this.finishPendingTermination(record)
        return {
            ...this.info(record),
            success: result.success,
            cancelRequested: record.cancelRequested,
            retryable: !result.success,
            cancellationStatus: result.success ? 'requested' : (result.cancellationStatus ?? 'unknown'),
            ...(result.error ? { verificationError: result.error } : {}),
        }
    }

    list(alias?: string): OperationInfo[] {
        this.sweepExpired()
        return Array.from(this.operations.values())
            .filter((record) => alias === undefined || record.alias === alias)
            .map((record) => this.info(record))
    }

    markAliasDisconnected(alias: string): void {
        this.pendingStarts.delete(alias)
        for (const record of this.operations.values()) {
            if (record.alias === alias && record.finishedAt === null) {
                if (record.sync) {
                    record.sync.disconnected = true
                    record.sync.controller.abort(new Error('SSH session disconnected during background sync'))
                } else {
                    record.status = 'unknown'
                    record.error = 'SSH session disconnected before remote process state could be confirmed'
                    this.finish(record)
                }
            }
        }
    }

    async waitForSyncs(): Promise<void> {
        await Promise.all(Array.from(this.operations.values(), (record) => record.sync?.completion))
    }

    sweepExpired(): void {
        const now = this.now()
        for (const [operationId, record] of this.operations) {
            if (record.expiresAt !== null && record.expiresAt <= now) {
                this.operations.delete(operationId)
            }
        }
    }

    close(): void {
        clearInterval(this.sweeper)
    }

    private settleSync(record: OperationRecord, result: SyncOperationResult): void {
        const sync = record.sync!
        const transferSuccess = result.success || result.transferSuccess === true
        const transferUnconfirmed =
            sync.dispatched &&
            (result.operationStatus === 'unknown' || (sync.disconnected && result.operationStatus === undefined))
        const operationStatus = transferSuccess ? 'completed' : transferUnconfirmed ? 'unknown' : 'failed'
        const cancelled = !result.success && (result.cancelled || (!sync.dispatched && sync.controller.signal.aborted))
        const status = result.success
            ? 'completed'
            : operationStatus === 'unknown'
              ? 'unknown'
              : cancelled
                ? 'cancelled'
                : 'failed'
        const output = Buffer.from(
            JSON.stringify(
                {
                    ...result,
                    status,
                    operationStatus,
                    transferSuccess,
                    cancelled: cancelled || undefined,
                    ...(result.phaseStatus && { phaseStatus: { ...result.phaseStatus, operation: operationStatus } }),
                },
                null,
                2
            )
        )
        record.status = status
        record.stdoutBytes = output.length
        this.appendOutput(record, 'stdout', output)
    }

    private createRecord(alias: string, options: OperationStartOptions = {}): OperationRecord {
        const operationId = `op_${randomUUID()}`
        const marker = randomBytes(32).toString('hex')
        const maxOutputBytes = this.normalizeMaxOutputBytes(options.maxOutputBytes)
        const retentionMs = this.normalizeRetentionMs(options.retentionMs)
        const record: OperationRecord = {
            operationId,
            alias,
            marker,
            status: 'starting',
            pid: null,
            processGroup: false,
            markerVerified: false,
            cancelRequested: false,
            cancelInFlight: false,
            pendingTermination: null,
            startedAt: this.now(),
            finishedAt: null,
            expiresAt: null,
            retentionMs,
            exitCode: null,
            signal: null,
            stdout: Buffer.alloc(0),
            stderr: Buffer.alloc(0),
            stdoutBytes: 0,
            stderrBytes: 0,
            stdoutTruncated: false,
            stderrTruncated: false,
            maxOutputBytes,
            markerBuffer: Buffer.alloc(0),
            options: { ...options, maxOutputBytes, retentionMs },
        }
        this.operations.set(operationId, record)
        return record
    }

    private attachStream(record: OperationRecord, stream: CommandChannel): void {
        stream.on('data', (data: Buffer) => {
            record.stdoutBytes += data.length
            this.appendOutput(record, 'stdout', data)
        })
        stream.stderr.on('data', (data: Buffer) => {
            this.consumeMarker(record, data)
        })
        stream.on('error', (error: Error) => {
            if (record.cancelInFlight) {
                record.pendingTermination ??= { type: 'error', error }
                return
            }
            this.finishStreamError(record, error)
        })
        stream.on('close', (code?: number | null, signal?: string) => {
            const close = { type: 'close' as const, code: code ?? null, signal: signal || null }
            if (record.cancelInFlight) {
                record.pendingTermination ??= close
                return
            }
            this.finishStreamClose(record, close.code, close.signal)
        })
    }

    private finishPendingTermination(record: OperationRecord): void {
        const pending = record.pendingTermination
        record.pendingTermination = null
        if (!pending) {
            return
        }
        if (pending.type === 'error') {
            this.finishStreamError(record, pending.error)
            return
        }
        this.finishStreamClose(record, pending.code, pending.signal)
    }

    private finishStreamError(record: OperationRecord, error: Error): void {
        if (record.status === 'unknown' || record.finishedAt !== null) {
            return
        }
        this.flushMarkerBuffer(record)
        const details = 'details' in error ? error.details : undefined
        record.status =
            details &&
            typeof details === 'object' &&
            'operationStatus' in details &&
            details.operationStatus === 'unknown'
                ? 'unknown'
                : 'failed'
        record.error = error.message
        this.finish(record)
    }

    private finishStreamClose(record: OperationRecord, code: number | null, signal: string | null): void {
        if (record.status === 'unknown' || record.finishedAt !== null) {
            return
        }
        record.exitCode = code
        record.signal = signal
        this.flushMarkerBuffer(record)
        if (record.cancelRequested) {
            record.status = 'cancelled'
        } else if (code === null && signal === null) {
            record.status = 'unknown'
            record.error =
                'SSH channel closed without an exit status or signal; inspect the remote operation before repeating it'
        } else if (!record.markerVerified) {
            record.status = 'failed'
            record.error ??= 'Remote operation exited before its marker was verified'
        } else {
            record.status = code === 0 ? 'completed' : 'failed'
        }
        this.finish(record)
    }

    private consumeMarker(record: OperationRecord, data: Buffer): void {
        if (record.markerVerified || record.status !== 'starting') {
            this.appendStderr(record, data)
            return
        }

        const markerPrefix = Buffer.from(MARKER_PREFIX)
        record.markerBuffer = Buffer.concat([record.markerBuffer, data])
        while (!record.markerVerified) {
            const markerIndex = record.markerBuffer.indexOf(markerPrefix)
            if (markerIndex > 0) {
                this.appendStderr(record, record.markerBuffer.subarray(0, markerIndex))
                record.markerBuffer = record.markerBuffer.subarray(markerIndex)
                continue
            }
            if (markerIndex < 0) {
                const newline = record.markerBuffer.indexOf(0x0a)
                if (newline >= 0) {
                    this.appendStderr(record, record.markerBuffer.subarray(0, newline + 1))
                    record.markerBuffer = record.markerBuffer.subarray(newline + 1)
                    continue
                }
                const retainedBytes = Math.min(record.markerBuffer.length, markerPrefix.length - 1)
                const streamedBytes = record.markerBuffer.length - retainedBytes
                if (streamedBytes > 0) {
                    this.appendStderr(record, record.markerBuffer.subarray(0, streamedBytes))
                    record.markerBuffer = record.markerBuffer.subarray(streamedBytes)
                }
                return
            }

            const newline = record.markerBuffer.indexOf(0x0a)
            if (newline < 0) {
                if (record.markerBuffer.length > MARKER_LINE_LIMIT) {
                    this.appendStderr(record, record.markerBuffer)
                    record.markerBuffer = Buffer.alloc(0)
                    this.failMarker(record, 'Remote operation marker exceeded the allowed length')
                }
                return
            }

            const lineBytes = record.markerBuffer.subarray(0, newline + 1)
            const line = record.markerBuffer.subarray(0, newline).toString('utf8').trim()
            record.markerBuffer = record.markerBuffer.subarray(newline + 1)
            if (newline > MARKER_LINE_LIMIT) {
                this.appendStderr(record, lineBytes)
                this.appendStderr(record, record.markerBuffer)
                record.markerBuffer = Buffer.alloc(0)
                this.failMarker(record, 'Remote operation marker exceeded the allowed length')
                return
            }

            const expectedPrefix = `${MARKER_PREFIX}:${record.marker}:`
            if (!line.startsWith(expectedPrefix)) {
                this.appendStderr(record, lineBytes)
                this.appendStderr(record, record.markerBuffer)
                record.markerBuffer = Buffer.alloc(0)
                this.failMarker(record, 'Remote operation marker did not match the local operation')
                return
            }

            const metadata = line
                .slice(expectedPrefix.length)
                .match(/^(?<pid>[1-9]\d*):(?<processGroup>[01])(?::(?<createdAt>[1-9]\d*))?$/)
            const pid = metadata ? Number(metadata[1]) : Number.NaN
            if (!metadata || !Number.isSafeInteger(pid)) {
                this.appendStderr(record, lineBytes)
                this.appendStderr(record, record.markerBuffer)
                record.markerBuffer = Buffer.alloc(0)
                this.failMarker(record, 'Remote operation marker contained invalid process metadata')
                return
            }
            record.pid = pid
            record.processGroup = metadata[2] === '1'
            record.processCreatedAt = metadata[3]
            record.markerVerified = true
            record.status = 'running'
            this.appendStderr(record, record.markerBuffer)
            record.markerBuffer = Buffer.alloc(0)
        }
    }

    private failMarker(record: OperationRecord, error: string): void {
        record.status = 'failed'
        record.error = error
        this.finish(record)
        abortSshChannel(record.stream)
    }

    private flushMarkerBuffer(record: OperationRecord): void {
        if (record.markerBuffer.length === 0) {
            return
        }
        this.appendStderr(record, record.markerBuffer)
        record.markerBuffer = Buffer.alloc(0)
    }

    private appendStderr(record: OperationRecord, data: Buffer): void {
        record.stderrBytes += data.length
        this.appendOutput(record, 'stderr', data)
    }

    private appendOutput(record: OperationRecord, stream: 'stdout' | 'stderr', data: Buffer): void {
        const storedBytes = record.stdout.length + record.stderr.length
        const available = Math.max(0, record.maxOutputBytes - storedBytes)
        const stored = data.subarray(0, available)
        if (stored.length > 0) {
            record[stream] = Buffer.concat([record[stream], stored])
        }
        if (stored.length < data.length) {
            if (stream === 'stdout') {
                record.stdoutTruncated = true
            } else {
                record.stderrTruncated = true
            }
        }
    }

    private finish(record: OperationRecord): void {
        if (record.finishedAt !== null) {
            return
        }
        record.finishedAt = this.now()
        record.expiresAt = record.finishedAt + record.retentionMs
        for (const notify of record.waiters ?? []) {
            notify()
        }
    }

    private info(record: OperationRecord): OperationInfo {
        return {
            operationId: record.operationId,
            alias: record.alias,
            ...(record.sync ? { kind: 'sync' as const, lastProgress: record.sync.lastProgress } : {}),
            status: record.status,
            pid: record.pid,
            processGroup: record.processGroup,
            markerVerified: record.markerVerified,
            processCreatedAt: record.processCreatedAt,
            cancelRequested: record.cancelRequested,
            startedAt: record.startedAt,
            finishedAt: record.finishedAt,
            expiresAt: record.expiresAt,
            retentionMs: record.retentionMs,
            exitCode: record.exitCode,
            signal: record.signal,
            stdoutBytes: record.stdoutBytes,
            stderrBytes: record.stderrBytes,
            stdoutStoredBytes: record.stdout.length,
            stderrStoredBytes: record.stderr.length,
            stdoutTruncated: record.stdoutTruncated,
            stderrTruncated: record.stderrTruncated,
            maxOutputBytes: record.maxOutputBytes,
            ...(record.error ? { error: record.error } : {}),
        }
    }

    private clearPendingStart(alias: string, operationId: string): void {
        if (this.pendingStarts.get(alias) === operationId) {
            this.pendingStarts.delete(alias)
        }
    }

    private requireOperation(operationId: string): OperationRecord {
        this.sweepExpired()
        const record = this.operations.get(operationId)
        if (!record) {
            throw Object.assign(new Error(`Operation '${operationId}' not found or expired`), {
                details: {
                    code: 'operation_not_tracked',
                    operationId,
                    operationStatus: 'unknown',
                    remoteProcessKnown: false,
                    retryable: false,
                    suggestion: '用 ssh_operation_list 核对本实例的 operationId；无匹配时检查原服务实例及远端任务状态',
                },
            })
        }
        return record
    }

    private normalizeMaxOutputBytes(value: number | undefined): number {
        const normalized = value ?? DEFAULT_OPERATION_MAX_OUTPUT_BYTES
        if (!Number.isSafeInteger(normalized) || normalized <= 0 || normalized > HARD_OPERATION_MAX_OUTPUT_BYTES) {
            throw new Error(`maxOutputBytes must be between 1 and ${HARD_OPERATION_MAX_OUTPUT_BYTES}`)
        }
        return normalized
    }

    private normalizeReadBytes(value: number | undefined): number {
        const normalized = value ?? DEFAULT_OPERATION_READ_BYTES
        if (!Number.isSafeInteger(normalized) || normalized <= 0 || normalized > HARD_OPERATION_READ_BYTES) {
            throw new Error(`maxBytes must be between 1 and ${HARD_OPERATION_READ_BYTES}`)
        }
        return normalized
    }

    private normalizeRetentionMs(value: number | undefined): number {
        const normalized = value ?? DEFAULT_OPERATION_RETENTION_MS
        if (!Number.isSafeInteger(normalized) || normalized <= 0 || normalized > MAX_OPERATION_RETENTION_MS) {
            throw new Error(`retentionMs must be between 1 and ${MAX_OPERATION_RETENTION_MS}`)
        }
        return normalized
    }

    private normalizeStartTimeoutMs(value: number | undefined): number {
        const normalized = value ?? DEFAULT_OPERATION_START_TIMEOUT_MS
        if (!Number.isSafeInteger(normalized) || normalized <= 0 || normalized > MAX_OPERATION_START_TIMEOUT_MS) {
            throw new Error(`startTimeoutMs must be between 1 and ${MAX_OPERATION_START_TIMEOUT_MS}`)
        }
        return normalized
    }

    private normalizeOffset(value: number | undefined, length: number, field: string): number {
        const normalized = value ?? 0
        if (!Number.isSafeInteger(normalized) || normalized < 0 || normalized > length) {
            throw new Error(`${field} must be between 0 and ${length}`)
        }
        return normalized
    }
}
