#!/usr/bin/env node
/**
 * SSH MCP Pro - Main Server Entry
 *
 * A comprehensive SSH MCP Server for Claude Code
 *
 * Features:
 * - Multiple authentication methods (password, key)
 * - Connection pooling with keepalive
 * - Session persistence
 * - Command execution (exec, sudo, su)
 * - File operations (upload, download, read, write)
 * - Environment configuration
 * - Jump host support
 */

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { readFileSync } from 'node:fs'
import { sessionManager } from './session-manager.js'
import {
    registerConnectionTools,
    registerExecTools,
    registerFileTools,
    registerForwardTools,
    registerOperationTools,
    registerPtyTools,
} from './tools/index.js'

const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf-8')) as { version: string }

const server = new McpServer({ name: 'mcp-ssh', version: pkg.version }, { capabilities: { tools: {} } })

registerConnectionTools(server)
registerExecTools(server)
registerFileTools(server)
registerOperationTools(server)
registerPtyTools(server)
registerForwardTools(server)

let shuttingDown = false

async function shutdown(): Promise<void> {
    if (shuttingDown) {
        return
    }
    shuttingDown = true
    let exitCode = 0
    try {
        await sessionManager.shutdown()
    } catch (error) {
        exitCode = 1
        try {
            console.error('[MCP] Cleanup failed:', error)
        } catch {
            /* stderr may already be closed */
        }
    }
    try {
        await server.close()
    } catch {
        exitCode = 1
    }
    process.exit(exitCode)
}

async function main() {
    // 防止父进程退出后成为孤儿进程持续占用 CPU
    process.on('uncaughtException', (error: NodeJS.ErrnoException) => {
        if (error.code === 'EPIPE' || error.code === 'ERR_STREAM_DESTROYED') {
            void shutdown()
            return
        }
        try {
            console.error('[MCP] Uncaught exception:', error)
        } catch {
            process.exit(1)
        }
    })
    process.stdin.on('end', () => void shutdown())
    process.stdout.on('error', () => void shutdown())
    process.stderr.on('error', () => void shutdown())

    // 优雅退出：SIGINT/SIGTERM 时关闭所有 SSH 会话
    for (const sig of ['SIGINT', 'SIGTERM'] as const) {
        process.on(sig, () => void shutdown())
    }

    const transport = new StdioServerTransport()
    await server.connect(transport)
    console.error('SSH MCP Pro server started')
}

main().catch((error) => {
    console.error('Fatal error:', error)
    process.exit(1)
})
