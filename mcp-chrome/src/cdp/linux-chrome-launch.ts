import { spawn, type ChildProcess } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'

const [executable, ...args] = process.argv.slice(2)
if (!executable) {
    throw new Error('缺少 Chrome 可执行文件路径')
}

let browser: ChildProcess | undefined
function forward(signal: NodeJS.Signals): void {
    browser?.kill(signal)
}
process.on('SIGTERM', forward)
process.on('SIGINT', forward)

// 私有目录由 Chrome 的父进程管理，MCP Server 先退出时仍会执行清理
const temp = mkdtempSync('/tmp/mcp-cdp-')
function cleanup(): void {
    browser = undefined
    try {
        rmSync(temp, { recursive: true, force: true })
    } catch (error) {
        console.warn('[launcher] 清理 Chrome 临时目录失败:', error)
    }
}

try {
    const child = spawn(executable, args, { stdio: 'inherit', env: { ...process.env, TMPDIR: temp } })
    browser = child
    child.on('error', (error) => {
        console.error('[launcher] Chrome 进程错误:', error)
        if (child.pid === undefined) {
            cleanup()
            process.exitCode = 1
        }
    })
    child.once('exit', (code, signal) => {
        cleanup()
        process.exitCode = code ?? 1
        if (signal) {
            console.error(`[launcher] Chrome 进程收到信号 ${signal} 后退出`)
        }
    })
} catch (error) {
    cleanup()
    throw error
}
