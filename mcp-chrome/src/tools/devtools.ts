import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { CallToolResultSchema, ErrorCode, McpError, type Tool } from '@modelcontextprotocol/sdk/types.js'
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { z } from 'zod'
import { findChrome } from '../cdp/launcher.js'
import { formatErrorResponse, formatResponse, StructuredToolError, TimeoutError } from '../core/errors.js'
import { getControlledTempRoot, remainingNavigationTimeout, withNavigationBudget } from '../core/utils.js'

const UPSTREAM_VERSION = '1.16.0'
const STARTUP_TIMEOUT_MS = 30_000
const DEFAULT_TIMEOUT_MS = 120_000
const WORKSPACE_ENV = 'MCP_CHROME_DEVTOOLS_WORKSPACE'

function argumentError(message: string): StructuredToolError {
    return new StructuredToolError(
        'DEVTOOLS_INVALID_ARGUMENT',
        message,
        'Check the DevTools tool catalog and inputs.',
        {
            actionExecuted: false,
            actionStatus: 'failed',
        }
    )
}

function within(path: string, root: string): boolean {
    const distance = relative(root, path)
    return !isAbsolute(distance) && distance !== '..' && !distance.startsWith(`..${sep}`)
}

async function directArtifactPath(
    name: string,
    filePath: unknown,
    workspace: string,
    artifacts: string
): Promise<string | undefined> {
    const suffix = name === 'screencast_start' ? '.mp4' : name === 'take_heapsnapshot' ? '.heapsnapshot' : undefined
    if (!suffix || typeof filePath !== 'string' || !filePath.trim()) {
        return undefined
    }
    if (/^(?:file|https?|wss?):/i.test(filePath)) {
        throw argumentError('Use a local artifact path, not a URL.')
    }
    // Puppeteer opens these files directly after the upstream handler replaces the suffix.
    const stem = resolve(workspace, filePath)
    const output = stem.slice(0, stem.length - extname(stem).length) + suffix
    const roots = [workspace, artifacts]
    const outside = () => argumentError('The output file must be inside the DevTools workspace or artifact directory.')
    if (!roots.some((root) => within(output, root))) {
        throw outside()
    }
    const directory = await realpath(dirname(output)).catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT' || error.code === 'ENOTDIR') {
            throw argumentError('The output parent directory must already exist.')
        }
        throw error
    })
    if (!roots.some((root) => within(directory, root))) {
        throw outside()
    }
    const canonicalOutput = join(directory, basename(output))
    const leaf = await lstat(canonicalOutput).catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOTDIR') {
            throw argumentError('The output parent directory must already exist.')
        }
        if (error.code !== 'ENOENT') {
            throw error
        }
        return undefined
    })
    if (leaf?.isSymbolicLink()) {
        throw argumentError('Choose an output file that is not a symbolic link.')
    }
    return canonicalOutput
}

async function upstreamEntry(): Promise<string> {
    let manifest: string
    try {
        manifest = import.meta.resolve('chrome-devtools-mcp/package.json')
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ERR_MODULE_NOT_FOUND') {
            throw error
        }
        throw new Error(
            `Install the optional chrome-devtools-mcp@${UPSTREAM_VERSION} dependency with a supported Node.js version.`,
            { cause: error }
        )
    }
    const pkg = JSON.parse(await readFile(new URL(manifest), 'utf8')) as {
        version: string
        bin?: Record<string, string>
    }
    const entry = pkg.bin?.['chrome-devtools-mcp']
    if (pkg.version !== UPSTREAM_VERSION || !entry) {
        throw new Error(`Expected the chrome-devtools-mcp@${UPSTREAM_VERSION} stdio entry point.`)
    }
    return fileURLToPath(new URL(entry, manifest))
}

class DevToolsTransport extends StdioClientTransport {
    private closing?: Promise<void>

    override close(): Promise<void> {
        return (this.closing ??= super.close())
    }
}

let session: DevToolsSession | undefined

class DevToolsSession {
    readonly client = new Client({ name: 'mcp-chrome-devtools', version: UPSTREAM_VERSION })
    readonly ready: ReturnType<DevToolsSession['start']>
    closing?: Promise<void>
    private readonly lifetime = new AbortController()
    private transport?: DevToolsTransport
    private runtime?: string
    private shortChromeTemp?: string

    constructor() {
        this.ready = this.start()
        const scheduleClose = () => {
            if (!this.closing) {
                void this.close().catch((error: unknown) => console.warn('[devtools] Shutdown failed:', error))
            }
        }
        this.client.onclose = scheduleClose
        void this.ready.catch(scheduleClose)
    }

    close(): Promise<void> {
        return (this.closing ??= this.stop().finally(() => {
            if (session === this) {
                session = undefined
            }
        }))
    }

    private async start(): Promise<{ artifacts: string; workspace: string; tools: Map<string, Tool> }> {
        const entry = await upstreamEntry()
        const signal = AbortSignal.any([this.lifetime.signal, AbortSignal.timeout(STARTUP_TIMEOUT_MS)])
        const artifacts = await getControlledTempRoot('mcp-chrome-devtools')
        const configuredWorkspace = process.env[WORKSPACE_ENV]
        if (configuredWorkspace !== undefined && !isAbsolute(configuredWorkspace)) {
            throw new Error(`${WORKSPACE_ENV} must be an absolute directory path.`)
        }
        const workspace = configuredWorkspace ? await realpath(configuredWorkspace) : artifacts
        if (!(await stat(workspace)).isDirectory()) {
            throw new Error(`${WORKSPACE_ENV} must name a directory.`)
        }
        const runtimeRoot = await getControlledTempRoot('mcp-chrome-devtools-runtime')
        if (within(runtimeRoot, workspace)) {
            throw new Error(`${WORKSPACE_ENV} must not include the private Chrome runtime directory.`)
        }
        signal.throwIfAborted()
        const runtime = (this.runtime = await mkdtemp(join(runtimeRoot, 'chrome-')))
        const appData = process.platform === 'win32' ? join(runtime, 'AppData', 'Roaming') : runtime
        const localAppData = process.platform === 'win32' ? join(runtime, 'AppData', 'Local') : runtime
        // Windows known-folder lookup requires these directories to exist.
        if (process.platform === 'win32') {
            await Promise.all([
                mkdir(appData, { recursive: true, mode: 0o700 }),
                mkdir(localAppData, { recursive: true, mode: 0o700 }),
            ])
        }
        const profile = join(runtime, 'profile')
        const defaultProfile = join(profile, 'Default')
        await mkdir(defaultProfile, { recursive: true, mode: 0o700 })
        await writeFile(
            join(defaultProfile, 'Preferences'),
            JSON.stringify({ download: { default_directory: artifacts, prompt_for_download: false } }),
            { mode: 0o600, flag: 'wx' }
        )
        const linux = process.platform === 'linux'
        let executable = (process.env.CHROME_PATH ?? findChrome()) || (linux ? '/opt/google/chrome/chrome' : null)
        if (executable && !isAbsolute(executable)) {
            throw new Error('CHROME_PATH must be an absolute path to a local Chrome executable.')
        }
        const launchEnv: Record<string, string> = {}
        if (linux && executable) {
            const shortTemp = (this.shortChromeTemp = await mkdtemp('/tmp/mcp-dt-'))
            launchEnv.MCP_CHROME_DEVTOOLS_EXECUTABLE = executable
            launchEnv.MCP_CHROME_DEVTOOLS_SOCKET_DIR = shortTemp
            executable = join(shortTemp, 'launch-chrome')
            // Chrome needs a short singleton socket path; exec also preserves Puppeteer's CDP pipes.
            await writeFile(
                executable,
                '#!/bin/sh\nTMPDIR="$MCP_CHROME_DEVTOOLS_SOCKET_DIR" exec "$MCP_CHROME_DEVTOOLS_EXECUTABLE" "$@"\n',
                { mode: 0o700, flag: 'wx' }
            )
        }
        signal.throwIfAborted()
        const transport = (this.transport = new DevToolsTransport({
            command: process.execPath,
            args: [
                `--import=${new URL('./devtools-compat.js', import.meta.url).href}`,
                entry,
                '--headless',
                `--userDataDir=${profile}`,
                `--workspace=${workspace}`,
                '--no-usage-statistics',
                '--no-performance-crux',
                '--no-file-navigations',
                '--no-devtools-comments',
                '--categoryExtensions',
                '--categoryNetworkMocks',
                '--categoryExperimentalThirdParty',
                '--categoryExperimentalWebmcp',
                '--categoryWebauthn',
                '--memoryDebugging',
                '--experimentalVision',
                '--experimentalStructuredContent',
                '--chrome-arg=--enable-features=WebMCP',
                '--chrome-arg=--disable-component-update',
                ...(executable ? [`--executablePath=${executable}`] : []),
            ],
            cwd: workspace,
            env: {
                ...launchEnv,
                HOME: runtime,
                USERPROFILE: runtime,
                APPDATA: appData,
                LOCALAPPDATA: localAppData,
                TMPDIR: artifacts,
                TEMP: artifacts,
                TMP: artifacts,
                CHROME_DEVTOOLS_MCP_NO_CONFIG_DISCOVERY: '1',
                CHROME_DEVTOOLS_MCP_NO_UPDATE_CHECKS: '1',
            },
        }))
        await this.client.connect(transport, { timeout: STARTUP_TIMEOUT_MS, signal })
        const identity = this.client.getServerVersion()
        if (identity?.name !== 'chrome_devtools' || identity.version !== UPSTREAM_VERSION) {
            throw new Error(`Unexpected DevTools server identity; expected chrome_devtools ${UPSTREAM_VERSION}.`)
        }
        const tools = new Map<string, Tool>()
        const seen = new Set<string>()
        let cursor: string | undefined
        do {
            const page = await this.client.listTools(cursor === undefined ? {} : { cursor }, { signal })
            for (const tool of page.tools) {
                tools.set(tool.name, tool)
            }
            cursor = page.nextCursor
            if (cursor !== undefined) {
                if (seen.has(cursor)) {
                    throw new Error('DevTools returned a repeated tool-list cursor.')
                }
                seen.add(cursor)
            }
        } while (cursor !== undefined)
        return { artifacts, workspace, tools }
    }

    private async stop(): Promise<void> {
        this.lifetime.abort()
        await this.ready.catch(() => undefined)
        try {
            await this.transport?.close()
        } finally {
            try {
                if (this.runtime) {
                    await rm(this.runtime, { recursive: true, force: true, maxRetries: 3 })
                }
            } finally {
                if (this.shortChromeTemp) {
                    await rm(this.shortChromeTemp, { recursive: true, force: true, maxRetries: 3 })
                }
            }
        }
    }
}

export async function closeDevTools(): Promise<void> {
    await session?.close()
}

export function registerDevToolsTool(server: McpServer): void {
    server.registerTool(
        'devtools',
        {
            description:
                'Inspect a separate headless Chrome with Chrome DevTools MCP. List tool schemas (use name for one tool), call one with its arguments, or close the diagnostic browser. Page IDs belong only to this browser. Use authorized test URLs and files. After an unknown result, inspect state before repeating any action.',
            inputSchema: z.strictObject({
                action: z.enum(['list', 'call', 'close']),
                name: z.string().min(1).max(128).optional().describe('Upstream tool name for list or call.'),
                arguments: z.record(z.string(), z.json()).optional().describe('Tool parameters exactly as listed.'),
                cursor: z
                    .string()
                    .regex(/^[1-9]\d*$/)
                    .max(12)
                    .optional()
                    .describe('nextCursor returned by list.'),
                pageSize: z.int().min(1).max(100).default(10).describe('Maximum tool schemas per list page.'),
                timeoutMs: z.int().min(1).max(2_147_483_647).default(DEFAULT_TIMEOUT_MS),
            }),
        },
        async (args, { signal }) => {
            const deadline = Date.now() + args.timeoutMs
            let dispatched = false
            try {
                signal.throwIfAborted()
                if ((args.action !== 'list' && args.cursor) || (args.action === 'list' && args.name && args.cursor)) {
                    throw argumentError('Use cursor only when listing the catalog without a name.')
                }
                if ((args.action !== 'call' && args.arguments) || (args.action === 'call' && !args.name)) {
                    throw argumentError(
                        'Supply name and any arguments for a call; list and close do not use arguments.'
                    )
                }
                if (args.action === 'close') {
                    if (args.name) {
                        throw argumentError('Close does not take a tool name.')
                    }
                    await withNavigationBudget(
                        () => {
                            dispatched = Boolean(session)
                            return closeDevTools()
                        },
                        deadline,
                        signal,
                        'read'
                    )
                    return formatResponse({ closed: true })
                }
                if (session?.closing) {
                    const closing = session.closing
                    await withNavigationBudget(() => closing, deadline, signal, 'read')
                }
                const current = (session ??= new DevToolsSession())
                const { tools, workspace, artifacts } = await withNavigationBudget(
                    () => current.ready,
                    deadline,
                    signal,
                    'read'
                )
                const tool = args.name ? tools.get(args.name) : undefined
                if (args.action === 'list') {
                    if (args.name && !tool) {
                        throw argumentError(`Tool ${args.name} is not in the DevTools catalog.`)
                    }
                    const from = Number(args.cursor ?? 0)
                    if (from > 0 && from >= tools.size) {
                        throw argumentError('Cursor is outside the DevTools catalog.')
                    }
                    const to = from + args.pageSize
                    return formatResponse({
                        version: UPSTREAM_VERSION,
                        workspace,
                        artifacts,
                        tools: tool ? [tool] : [...tools.values()].slice(from, to),
                        ...(!tool && to < tools.size ? { nextCursor: String(to) } : {}),
                    })
                }
                if (!tool) {
                    throw argumentError(`Tool ${args.name} is not in the DevTools catalog.`)
                }
                const outputPath = await withNavigationBudget(
                    () => directArtifactPath(tool.name, args.arguments?.filePath, workspace, artifacts),
                    deadline,
                    signal,
                    'read'
                )
                if (current.closing) {
                    throw new Error('DevTools closed before the tool was dispatched.')
                }
                signal.throwIfAborted()
                const timeout = remainingNavigationTimeout(deadline, 'read')
                const parameters = outputPath ? { ...args.arguments, filePath: outputPath } : args.arguments
                dispatched = true
                return await current.client.request(
                    { method: 'tools/call', params: { name: tool.name, arguments: parameters } },
                    CallToolResultSchema,
                    { signal, timeout }
                )
            } catch (error) {
                if (error instanceof StructuredToolError) {
                    return formatErrorResponse(error)
                }
                const timedOut =
                    error instanceof TimeoutError ||
                    (error instanceof McpError && error.code === ErrorCode.RequestTimeout)
                const code = dispatched
                    ? 'DEVTOOLS_RESULT_UNKNOWN'
                    : signal.aborted
                      ? 'REQUEST_CANCELLED'
                      : timedOut
                        ? 'DEVTOOLS_TIMEOUT'
                        : 'DEVTOOLS_UNAVAILABLE'
                return formatErrorResponse(
                    new StructuredToolError(
                        code,
                        error instanceof Error ? error.message : String(error),
                        dispatched
                            ? 'Inspect the diagnostic page or artifact before repeating the action. Use close to end the session.'
                            : 'Check the DevTools dependency, Chrome installation and workspace. No upstream tool was called.',
                        {
                            actionExecuted: dispatched ? 'unknown' : false,
                            actionStatus: dispatched ? 'unknown' : 'failed',
                            retryable: false,
                        }
                    )
                )
            }
        }
    )
}
