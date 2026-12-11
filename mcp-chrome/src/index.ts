#!/usr/bin/env node

/**
 * mcp-chrome - 浏览器自动化 MCP Server
 *
 * 基于 Chrome DevTools Protocol (CDP) 的浏览器自动化工具
 *
 * 特点：
 * - 8 个常规工具与独立浏览器的 DevTools 诊断入口
 * - 可访问性树定位（稳定、语义化）
 * - 内置反检测（指纹伪装、CDP 痕迹清理）
 * - 事件序列模型（支持任意键鼠组合）
 */

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { readFileSync } from 'node:fs'

import { getUnifiedSession } from './core/index.js'
import { getControlledTempRoot } from './core/utils.js'
import {
    closeDevTools,
    registerBrowseTool,
    registerCookiesTool,
    registerDevToolsTool,
    registerEvaluateTool,
    registerExtractTool,
    registerInputTool,
    registerLogsTool,
    registerManageTool,
    registerWaitTool,
} from './tools/index.js'

const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf-8')) as { version: string }

/**
 * 创建 MCP Server
 */
function createServer(): McpServer {
    const server = new McpServer(
        { name: 'mcp-chrome', version: pkg.version },
        {
            capabilities: { tools: {} },
            instructions: [
                '常规网页浏览、页面交互和文件上传优先使用 mcp-chrome；',
                '文件上传沿用当前受控页和 Extension/CDP 连接；Chrome 可读取已授权文件时，优先用 input 的 upload 事件并指定 uploadMethod="native"；',
                '原生选文件不可用且确认未执行时，Server 可读且总大小小于 50 MiB 可用 uploadMethod="relay" 中转；两种方式均不适用时，按授权选择其他方式；',
                '选文件后核对站点收件结果；操作回执未知时先核对页面和站点状态，再决定是否重新操作；',
                '使用 devtools 在单独的测试 Chrome 中执行扩展、页面和性能等诊断；先 list 获取工具和参数，再 call 所需工具；诊断页 ID 与日常浏览页分开；',
                '先 browse list，按 metadata.taskHint/note/origin 选择合适页面，后台 attach 复用；',
                '确无合适页才 manage newPage，并设置 taskHint 为可读任务名，note 写明临时、产物或可复用用途；newPage 始终创建新页；',
                '默认在现有普通窗口后台创建，同一工作跨步骤复用可信工作组，独立活动连接分别组织；重启后通过 list、attach 原工作页恢复分组；',
                '为工作组自主选择简短用途名，如 MCP·发版，使用已有 updateGroup 设置；内部子任务沿用原组，用户标题、颜色及新建页时的折叠设置保持；新组初始展开，执行冻结工具组中的工作时自动展开且不激活标签，空闲时可折叠自有组；完整任务名保存在页面元数据中；原生分组仅 Extension 支持；',
                '任务完成后，仅用已有 close/release 处理明确页面集合，默认只关闭本任务 origin=created 且 note 明确临时的页；',
                '保留 adopted/unknown、产物、可复用测试页和混合用户组，释放本任务临时取得且已不用的权限；',
                '显式授权关闭仍沿原受控页合同执行；断线与闲置不关闭页面',
            ].join(''),
        }
    )

    registerBrowseTool(server)
    registerInputTool(server)
    registerExtractTool(server)
    registerWaitTool(server)
    registerCookiesTool(server)
    registerLogsTool(server)
    registerEvaluateTool(server)
    registerManageTool(server)
    registerDevToolsTool(server)

    return server
}

/**
 * 清理资源
 */
async function cleanup(): Promise<void> {
    await closeDevTools().catch((error: unknown) => console.warn('[mcp-chrome] DevTools 诊断连接关闭失败:', error))
    try {
        // 关闭统一会话（包括 Extension 和 CDP）
        await getUnifiedSession().close()
    } catch {
        // 忽略清理错误
    }
}

/**
 * 主函数
 */
async function main(): Promise<void> {
    const server = createServer()
    let shuttingDown = false
    async function shutdown(code: number): Promise<void> {
        if (shuttingDown) {
            return
        }
        shuttingDown = true
        try {
            await server.close()
        } finally {
            try {
                await cleanup()
            } finally {
                process.exit(code)
            }
        }
    }
    const onDisconnect = () => void shutdown(0)

    process.on('uncaughtException', (error: NodeJS.ErrnoException) => {
        if (error.code === 'EPIPE' || error.code === 'ERR_STREAM_DESTROYED') {
            onDisconnect()
            return
        }
        try {
            console.error('[MCP] Uncaught exception:', error)
        } catch {
            void shutdown(1)
        }
    })
    process.on('unhandledRejection', (reason) => {
        try {
            console.error('[MCP] Unhandled rejection:', reason)
        } catch {
            void shutdown(1)
        }
    })
    process.stdout.on('error', onDisconnect)
    process.stderr.on('error', onDisconnect)

    try {
        await getUnifiedSession().startExtensionServer()
        try {
            await getControlledTempRoot('mcp-chrome')
        } catch (error) {
            console.warn('[mcp-chrome] 受控临时目录初始化失败:', error)
        }
        process.stdin.once('end', onDisconnect)
        process.on('SIGINT', onDisconnect)
        process.on('SIGTERM', onDisconnect)
        await server.connect(new StdioServerTransport())
    } catch (error) {
        console.error('启动失败:', error)
        await shutdown(1)
    }
}

void main()
