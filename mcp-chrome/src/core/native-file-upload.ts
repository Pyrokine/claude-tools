import { type DomQuery, installDomHelpers } from './dom-helpers.js'
import { BrowserError, StructuredToolError } from './errors.js'

export type NativeUploadQuery = DomQuery & { nth?: number }

type FileSelection = { name: string; size: number; mimeType: string; lastModified: number }
export type NativeUploadResult =
    | { selectionStatus: 'observed'; files: FileSelection[] }
    | { selectionStatus: 'unavailable'; selectionWarning: string }

export type NativeFileCommand = <T>(
    method: string,
    params: Record<string, unknown>,
    stage?: 'assignment' | 'observation' | 'cleanup'
) => Promise<T>

const NOT_STARTED = { actionExecuted: false, actionStatus: 'not_started', retryable: false }

function nativeFileNames(paths: string[]): string[] {
    return paths.map((path, index) => {
        const posix = path.startsWith('/')
        const windows = /^[a-z]:[/\\]|^\\\\[^./?\\][^/\\]*[/\\][^/\\]+[/\\]/i.test(path)
        const name = path.split(posix ? '/' : /[/\\]/).at(-1)
        if ((!posix && !windows) || !name || name === '.' || name === '..' || path.includes('\0')) {
            throw new StructuredToolError(
                'INVALID_ARGUMENT',
                `第 ${index + 1} 个原生选文件路径必须是 Chrome 主机上的文件绝对路径`,
                '提供 Chrome 可读取的已授权文件绝对路径；Server 路径使用 uploadMethod="relay"',
                { ...NOT_STARTED, fileIndex: index }
            )
        }
        return name
    })
}

export function uploadNativeError(error: unknown, assignmentAttempted: boolean): StructuredToolError {
    const explicit = error instanceof BrowserError || error instanceof StructuredToolError ? error : undefined
    if (explicit?.code === 'UNKNOWN_ACTION' || explicit?.context.nativeCode === -32601) {
        return new StructuredToolError(
            'UPLOAD_NATIVE_UNAVAILABLE',
            '当前浏览器连接不提供原生选文件，未执行文件选择',
            '文件在 Server 上可读且总大小小于 50 MiB 时，显式使用 uploadMethod="relay"',
            NOT_STARTED
        )
    }
    if (explicit?.context.actionExecuted === true && explicit instanceof StructuredToolError) {
        return explicit
    }
    if (!assignmentAttempted || explicit?.context.actionExecuted === false) {
        if (explicit instanceof StructuredToolError && explicit.context.actionStatus === 'not_started') {
            return explicit
        }
        return new StructuredToolError(
            explicit?.code ?? 'UPLOAD_NATIVE_PREPARATION_FAILED',
            explicit?.message ?? '未能准备原生选文件，未执行文件选择',
            explicit?.suggestion ?? '检查当前受控页、目标控件和 Chrome 调试连接',
            { ...explicit?.context, ...NOT_STARTED }
        )
    }
    return new StructuredToolError(
        'UPLOAD_RESULT_UNKNOWN',
        '未收到原生选文件回执',
        '核对控件和站点收件状态后再决定下一步，勿自动重发或改用 Server 中转',
        { actionExecuted: 'unknown', actionStatus: 'unknown', retryable: false }
    )
}

// These functions are serialized into the isolated world of the selected document.
function resolveFileInput(query: NativeUploadQuery, count: number): HTMLInputElement | null {
    if (!query.selector && !query.text && !query.xpath) {
        return null
    }
    const candidate = globalThis.__mcpDomHelpers!.query(query)[query.nth ?? 0]
    const element = candidate instanceof HTMLLabelElement ? candidate.control : candidate
    return element instanceof HTMLInputElement &&
        element.type === 'file' &&
        !element.webkitdirectory &&
        (count <= 1 || element.multiple) &&
        element.isConnected &&
        element.ownerDocument === document
        ? element
        : null
}

function clearFileInput(this: HTMLInputElement, deadline: number): boolean {
    if (Date.now() >= deadline || !this.isConnected || this.ownerDocument !== document || this.type !== 'file') {
        return false
    }
    this.value = ''
    this.dispatchEvent(new Event('input', { bubbles: true, composed: true }))
    this.dispatchEvent(new Event('change', { bubbles: true }))
    return true
}

async function inspectFileInput(
    this: HTMLInputElement,
    names: string[]
): Promise<{ files: FileSelection[] } | { unreadable: number } | null> {
    if (!this.isConnected || this.ownerDocument !== document || this.type !== 'file') {
        return null
    }
    const selected = Array.from(this.files ?? [])
    if (selected.length !== names.length || selected.some((file, index) => file.name !== names[index])) {
        return null
    }
    const files: FileSelection[] = []
    for (const [index, file] of selected.entries()) {
        try {
            // An absent path also has size zero. Reading a zero-byte slice would hide the error.
            await (file.size === 0 ? file : file.slice(0, 1)).arrayBuffer()
        } catch {
            return { unreadable: index }
        }
        files.push({ name: file.name, size: file.size, mimeType: file.type, lastModified: file.lastModified })
    }
    return { files }
}

export async function selectNativeFiles(
    send: NativeFileCommand,
    frameId: string,
    query: NativeUploadQuery,
    paths: string[],
    deadline: number
): Promise<NativeUploadResult> {
    let objectGroup: string | undefined
    let assignmentAttempted = false
    try {
        const names = nativeFileNames(paths)
        const { executionContextId } = await send<{ executionContextId: number }>('Page.createIsolatedWorld', {
            frameId,
            worldName: 'mcp-chrome-file-selection',
        })
        objectGroup = `mcp-native-upload-${crypto.randomUUID()}`
        const lookup = await send<{ result?: { objectId?: string; subtype?: string }; exceptionDetails?: unknown }>(
            'Runtime.evaluate',
            {
                contextId: executionContextId,
                expression: `(${installDomHelpers.toString()})();(${resolveFileInput.toString()})(${JSON.stringify(query)}, ${paths.length})`,
                objectGroup,
                returnByValue: false,
                timeout: Math.max(1, deadline - Date.now()),
            }
        )
        const objectId = lookup.result?.objectId
        if (lookup.exceptionDetails || lookup.result?.subtype !== 'node' || !objectId) {
            throw new StructuredToolError(
                'UPLOAD_TARGET_INVALID',
                '当前文档中未定位到可选取指定数量文件的控件',
                '检查 target、frame 和 nth；使用文件控件或其 label，多文件需要 multiple，目录控件不支持',
                NOT_STARTED
            )
        }
        assignmentAttempted = true
        if (paths.length === 0) {
            // Chrome acknowledges an empty DOM.setFileInputFiles without clearing the selection.
            const clear = await send<{ result?: { value?: boolean }; exceptionDetails?: unknown }>(
                'Runtime.callFunctionOn',
                {
                    objectId,
                    functionDeclaration: clearFileInput.toString(),
                    arguments: [{ value: deadline }],
                    returnByValue: true,
                },
                'assignment'
            )
            if (!clear.exceptionDetails && clear.result?.value === false) {
                throw new StructuredToolError(
                    'UPLOAD_PREPARATION_FAILED',
                    '目标已变化或请求已到期，未清空文件选择',
                    '检查当前控件和页面状态',
                    NOT_STARTED
                )
            }
            if (clear.exceptionDetails || clear.result?.value !== true) {
                throw new Error('Missing clear selection receipt')
            }
        } else {
            await send('DOM.setFileInputFiles', { objectId, files: paths }, 'assignment')
        }
        let observed: Awaited<ReturnType<typeof inspectFileInput>> | undefined
        try {
            const read = await send<{ result?: { value?: typeof observed }; exceptionDetails?: unknown }>(
                'Runtime.callFunctionOn',
                {
                    objectId,
                    functionDeclaration: inspectFileInput.toString(),
                    arguments: [{ value: names }],
                    returnByValue: true,
                    awaitPromise: true,
                },
                'observation'
            )
            if (!read.exceptionDetails) {
                observed = read.result?.value
            }
        } catch {
            // The page may consume the selection or navigate before it can be read back.
            return {
                selectionStatus: 'unavailable',
                selectionWarning: 'Chrome 已确认文件选择，未取得控件回读；请核对页面或站点状态',
            }
        }
        if (!observed) {
            return {
                selectionStatus: 'unavailable',
                selectionWarning: 'Chrome 已确认文件选择，控件未保留请求的文件列表；请核对页面或站点状态',
            }
        }
        if ('unreadable' in observed) {
            throw new StructuredToolError(
                'UPLOAD_NATIVE_FILE_UNREADABLE',
                `Chrome 已执行文件选择，第 ${observed.unreadable + 1} 个文件无法读取`,
                '检查 Chrome 主机文件及读取权限，核对站点状态后再决定下一步',
                { fileIndex: observed.unreadable, actionExecuted: true, actionStatus: 'failed', retryable: false }
            )
        }
        return { selectionStatus: 'observed', files: observed.files }
    } catch (error) {
        throw uploadNativeError(error, assignmentAttempted)
    } finally {
        if (objectGroup) {
            void send('Runtime.releaseObjectGroup', { objectGroup }, 'cleanup').catch(() => {
                console.warn('[MCP] Native upload object cleanup failed')
            })
        }
    }
}
