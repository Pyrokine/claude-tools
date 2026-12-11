/**
 * extract 工具
 *
 * 提取页面内容：
 * - text: 文本内容
 * - html: HTML 源码（可选附带图片元信息或图片数据）
 * - frameHtml: iframe HTML 源码（Extension 模式，支持跨域 iframe）
 * - attribute: 元素属性
 * - screenshot: 截图
 * - state: 页面状态（精简的可交互元素列表）
 * - metadata: 页面元信息（title/og/jsonLd 等）
 */

import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { readFile, stat } from 'fs/promises'
import { basename, extname, join } from 'path'
import { z } from 'zod'
import { installDomHelpers } from '../core/dom-helpers.js'
import { ElementNotFoundError, ExtensionReadError } from '../core/errors.js'
import {
    formatErrorResponse,
    formatResponse,
    getSession,
    getUnifiedSession,
    resolveScopedOutputPath,
    StructuredToolError,
    writePrivateFile,
} from '../core/index.js'
import { DEFAULT_TIMEOUT, type Target } from '../core/types.js'
import { remainingNavigationTimeout, writePrivateFiles } from '../core/utils.js'
import { sanitizePageUrls, sanitizeUrlRecord, sanitizeUrlRecords } from './network-sanitizer.js'
import { withPageContext } from './page-context.js'
import {
    assertPngFileBudget,
    assertScreenshotBase64Budget,
    assertScreenshotBudget,
    assertScreenshotDocument,
    comparePngImages,
    MAX_COMPARE_PIXELS,
    MAX_COMPARE_PNG_BYTES,
    readPngHeader,
} from './png.js'
import {
    frameZodSchema,
    pageTargetIdSchema,
    resolvePageTargetId,
    scopedPathDescription,
    targetToFindParams,
    targetZodSchema,
} from './schema.js'
import {
    buildTargetDiagnostics,
    enrichTargetError,
    targetLookupTimeout,
    TargetNotFoundError,
    TargetTimeoutError,
} from './target-diagnostics.js'

/** 图片元信息 */
interface ImageInfo {
    index: number
    src: string
    dataSrc: string
    alt: string
    width: number
    height: number
    naturalWidth: number
    naturalHeight: number
}

/** 图片数据（base64） */
interface ImageData {
    base64: string | null
    mimeType: string
    omitted?: 'appendix-limit' | 'image-byte-limit' | 'request-byte-limit' | 'unavailable'
}

/** 无 output 时附录返回的最大图片数 */
const MAX_APPENDIX_IMAGES = 20
const MAX_IMAGE_BYTES = 2 * 1024 * 1024
const MAX_IMAGE_REQUEST_BYTES = 8 * 1024 * 1024

/**
 * extract 参数 schema
 */
const extractSchema = z
    .object({
        type: z
            .enum(['text', 'html', 'frameHtml', 'attribute', 'screenshot', 'state', 'metadata', 'diagnosticBundle'])
            .describe('提取类型'),
        target: targetZodSchema
            .optional()
            .describe(
                '目标元素（attribute 必填；text/html 可选，省略则提取整个页面；text 对 HTML 使用 innerText，SVG/XML 使用 textContent；' +
                    'screenshot 可选，用于截取元素在容器和 frame 内的可见区域；state 可选用于返回目标子树；metadata 不需要）'
            ),
        maxChars: z
            .number()
            .int()
            .positive()
            .optional()
            .describe('text：最多返回的 UTF-16 代码单元数，保留完整字符；省略时读至末尾'),
        offset: z
            .number()
            .int()
            .nonnegative()
            .optional()
            .describe('text：本次文本的 UTF-16 起始位置，默认 0，使用返回的 nextOffset 继续读取'),
        attribute: z.string().optional().describe('属性名（attribute）'),
        images: z
            .enum(['info', 'data'])
            .optional()
            .describe('图片提取模式（仅 html 类型有效），info: 元信息（src/alt/尺寸）；data: 含图片数据'),
        fullPage: z.boolean().optional().describe('是否全页面截图（screenshot）'),
        scale: z
            .number()
            .optional()
            .describe('截图缩放比例（screenshot fullPage），默认 1，设为 0.5 可降低分辨率加速大页面截图'),
        format: z
            .enum(['png', 'jpeg', 'webp'])
            .optional()
            .describe('截图格式（screenshot），默认 png，jpeg/webp 体积更小，复杂页面推荐 jpeg 减少超时'),
        quality: z
            .number()
            .min(0)
            .max(100)
            .optional()
            .describe('截图质量（screenshot，仅 jpeg/webp 有效），0-100，推荐 80'),
        clip: z
            .object({
                x: z.number(),
                y: z.number(),
                width: z.number().positive(),
                height: z.number().positive(),
            })
            .optional()
            .describe('坐标区域截图（screenshot），单位为 CSS 像素'),
        compareWith: z.string().optional().describe(`截图对比基准 PNG 路径；${scopedPathDescription}`),
        diffOutput: z
            .string()
            .optional()
            .describe(`截图对比差异图输出路径；${scopedPathDescription}，以响应返回的路径为准`),
        output: z
            .string()
            .optional()
            .describe(
                `输出文件路径（可选）；${scopedPathDescription}，以响应返回的路径为准；` +
                    '大型 state 或 domsnapshot 使用 output 保存完整提取结果，避免宿主截断内联响应；images=data 时作为输出目录路径'
            ),
        targetId: pageTargetIdSchema.describe('目标页面 ID（Extension 或 CDP），优先于默认操作目标'),
        tabId: pageTargetIdSchema.describe('旧版目标 Tab ID，与 targetId 相同语义，保留兼容'),
        depth: z
            .number()
            .int()
            .nonnegative()
            .optional()
            .describe('DOM 遍历深度限制（state），默认 15，减小可降低返回数据量'),
        mode: z
            .enum(['accessibility', 'domsnapshot'])
            .optional()
            .describe(
                '页面状态提取模式（state 类型有效），accessibility=可访问性树（默认，与原 read_page 一致），' +
                    'domsnapshot=DOMSnapshot 全量快照（CDP 或受控 Extension 页面，不支持 target/frame/depth 限定）'
            ),
        timeout: z
            .number()
            .optional()
            .describe(
                '浏览器操作总预算（毫秒，默认 30000），包含排队、页面/frame 准备、目标等待、内容读取和页面元信息读取'
            ),
        frame: frameZodSchema.describe('iframe selector／索引或逐层路径（如 ["iframe#outer", 0]），省略时使用主文档'),
    })
    .superRefine((args, context) => {
        if (args.type !== 'text' && (args.maxChars !== undefined || args.offset !== undefined)) {
            context.addIssue({ code: 'custom', path: ['maxChars'], message: 'maxChars 和 offset 仅用于 text' })
        }
        if (args.diffOutput && !args.compareWith) {
            context.addIssue({
                code: 'custom',
                path: ['diffOutput'],
                message: 'diffOutput 需要 compareWith 参数',
            })
        }
    })

/**
 * extract 工具处理器
 */
type ExtractArgs = z.infer<typeof extractSchema>

type ExtractToolResponse = {
    content: Array<{ type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string }>
    isError?: boolean
}

interface ExtractContext {
    unifiedSession: ReturnType<typeof getUnifiedSession>
    session: ReturnType<typeof getSession>
    useExtension: boolean
    deadline: number
}

async function handleExtract(args: ExtractArgs, signal?: AbortSignal): Promise<ExtractToolResponse> {
    const timeout = args.timeout ?? DEFAULT_TIMEOUT
    const deadline = Date.now() + timeout
    try {
        if (
            args.type === 'state' &&
            args.mode === 'domsnapshot' &&
            [args.target, args.frame, args.depth].some((value) => value !== undefined)
        ) {
            return formatErrorResponse(
                new StructuredToolError(
                    'INVALID_ARGUMENT',
                    'domsnapshot 返回整页快照，不支持 target、frame 或 depth 限定',
                    '局部页面状态请使用 mode="accessibility"',
                    { actionExecuted: false }
                )
            )
        }
        const unifiedSession = getUnifiedSession()

        // 多 tab 并行：临时切换到指定 tab
        return await withPageContext(
            unifiedSession,
            resolvePageTargetId(args),
            async () => {
                return await unifiedSession.withFrame(
                    args.frame,
                    async () => {
                        const useExtension = unifiedSession.getMode() === 'extension'
                        const frameHtmlError = validateFrameHtmlArgs(args, useExtension)
                        if (frameHtmlError) {
                            return frameHtmlError
                        }
                        const session = getSession()

                        if (
                            args.target &&
                            args.timeout !== undefined &&
                            (useExtension ||
                                args.type === 'screenshot' ||
                                (args.type === 'html' &&
                                    args.images !== undefined &&
                                    !('x' in args.target && 'y' in args.target)))
                        ) {
                            await waitForTarget(
                                unifiedSession,
                                args.target,
                                remainingNavigationTimeout(deadline, 'read'),
                                args.frame
                            )
                        }

                        try {
                            const scopedArgs =
                                !useExtension && args.target
                                    ? { ...args, timeout: targetLookupTimeout(Math.max(1, deadline - Date.now())) }
                                    : args
                            return await handleExtractInFrame(
                                { unifiedSession, session, useExtension, deadline },
                                scopedArgs
                            )
                        } catch (error) {
                            if (args.target && error instanceof ElementNotFoundError) {
                                await enrichTargetError(error, unifiedSession, args.target, {
                                    timeout,
                                    deadline,
                                    frame: args.frame,
                                    extensionReadActions: useExtension,
                                })
                            }
                            throw error
                        }
                    },
                    deadline
                ) // withFrame
            },
            deadline,
            signal
        ) // withTabId
    } catch (error) {
        return formatErrorResponse(error)
    }
}

function validateFrameHtmlArgs(args: ExtractArgs, useExtension: boolean): ExtractToolResponse | undefined {
    if (args.type !== 'frameHtml') {
        return undefined
    }
    if (!useExtension) {
        return {
            content: [
                {
                    type: 'text',
                    text: JSON.stringify({
                        error: {
                            code: 'UNSUPPORTED_MODE',
                            message: 'frameHtml 需要 Extension 模式',
                            suggestion: '请连接 MCP Chrome Extension，并通过 frame 参数指定 iframe selector 或 index',
                        },
                    }),
                },
            ],
            isError: true,
        }
    }
    if (args.frame === undefined) {
        return formatErrorResponse(new Error('frameHtml 提取需要 frame 参数，例如 frame="iframe#main" 或 frame=0'))
    }
    return undefined
}

async function handleExtractInFrame(context: ExtractContext, args: ExtractArgs): Promise<ExtractToolResponse> {
    switch (args.type) {
        case 'text':
            return handleTextExtract(context, args)
        case 'html':
            return handleHtmlExtract(context, args)
        case 'frameHtml':
            return handleFrameHtmlExtract(context, args)
        case 'attribute':
            return handleAttributeExtract(context, args)
        case 'screenshot':
            return handleScreenshotExtract(context, args)
        case 'state':
            return handleStateExtract(context, args)
        case 'diagnosticBundle':
            return handleDiagnosticBundleExtract(context, args)
        case 'metadata':
            return handleMetadataExtract(context, args)
        default:
            return invalidExtractTypeResponse(args)
    }
}

function splitsSurrogatePair(text: string, position: number): boolean {
    const high = text.charCodeAt(position - 1)
    const low = text.charCodeAt(position)
    return high >= 0xd800 && high <= 0xdbff && low >= 0xdc00 && low <= 0xdfff
}

async function handleTextExtract(
    { unifiedSession, session, useExtension }: ExtractContext,
    args: ExtractArgs
): Promise<ExtractToolResponse> {
    const text = useExtension
        ? await extractTextExtension(unifiedSession, args.target, args.timeout)
        : await extractText(session, args.target, args.timeout)
    const requestedOffset = args.offset ?? 0
    const offset = requestedOffset - Number(splitsSurrogatePair(text, requestedOffset))
    const limit = Math.min(text.length, offset + (args.maxChars ?? text.length))
    const end = limit - Number(splitsSurrogatePair(text, limit))
    if (end === offset && offset < text.length) {
        throw new StructuredToolError(
            'INVALID_ARGUMENT',
            '首个字符需要两个 UTF-16 代码单元，当前 maxChars 无法容纳',
            '将 maxChars 设为 2 或更大后继续读取',
            { offset, minimumMaxChars: 2 }
        )
    }
    const content = text.slice(offset, end)
    const pagination =
        args.maxChars === undefined && args.offset === undefined
            ? {}
            : {
                  offset,
                  totalLength: text.length,
                  nextOffset: end < text.length ? end : null,
                  truncated: offset > 0 || content.length < text.length,
              }
    if (args.output) {
        const outputPath = await writeOutputFile(args.output, content, 'utf-8')
        return formatResponse({ success: true, type: 'text', output: outputPath, size: content.length, ...pagination })
    }
    return formatResponse({ success: true, type: 'text', content, ...pagination })
}

async function handleHtmlExtract(context: ExtractContext, args: ExtractArgs): Promise<ExtractToolResponse> {
    const { unifiedSession, session, useExtension } = context
    if (args.images) {
        return handleHtmlWithImages(unifiedSession, session, useExtension, args)
    }

    const html = useExtension
        ? await extractHtmlExtension(unifiedSession, args.target, true, args.timeout)
        : await extractHTML(session, args.target, args.timeout)
    if (args.output) {
        const outputPath = await writeOutputFile(args.output, html, 'utf-8')
        return formatResponse({ success: true, type: 'html', output: outputPath, size: html.length })
    }
    return formatResponse({ success: true, type: 'html', content: html })
}

async function handleFrameHtmlExtract(
    { unifiedSession }: ExtractContext,
    args: ExtractArgs
): Promise<ExtractToolResponse> {
    const html = await extractHtmlExtension(unifiedSession, args.target, true, args.timeout)
    if (args.output) {
        const outputPath = await writeOutputFile(args.output, html, 'utf-8')
        return formatResponse({
            success: true,
            type: 'frameHtml',
            frame: args.frame,
            output: outputPath,
            size: html.length,
        })
    }
    return formatResponse({ success: true, type: 'frameHtml', frame: args.frame, content: html })
}

async function handleAttributeExtract(
    { unifiedSession, session, useExtension }: ExtractContext,
    args: ExtractArgs
): Promise<ExtractToolResponse> {
    if (!args.target) {
        return formatErrorResponse(new Error('attribute 提取需要 target 参数'))
    }
    if (!args.attribute) {
        return formatErrorResponse(new Error('attribute 提取需要 attribute 参数'))
    }

    const value = useExtension
        ? await extractAttributeExtension(unifiedSession, args.target, args.attribute, args.timeout)
        : await extractAttribute(session, args.target, args.attribute, args.timeout)
    return formatResponse({ success: true, type: 'attribute', attribute: args.attribute, value })
}

async function handleScreenshotExtract(
    { unifiedSession, useExtension, deadline }: ExtractContext,
    args: ExtractArgs
): Promise<ExtractToolResponse> {
    const remaining = (): number => remainingNavigationTimeout(deadline)
    const document = await unifiedSession.getScreenshotDocument(remaining())
    const assertDocument = async () => {
        const current = await unifiedSession.getScreenshotDocument(remaining())
        unifiedSession.assertRequestActive()
        assertScreenshotDocument(document, current)
    }
    unifiedSession.assertRequestActive()
    let clip: { x: number; y: number; width: number; height: number } | undefined
    let clippedToVisibleArea = false
    if (args.target && !args.clip) {
        const {
            selector,
            text,
            xpath,
            nth: nthParam,
            semantic,
        } = targetToFindParams(args.target as Target & { nth?: number })
        const nth = nthParam ?? 0
        const pointTarget = 'x' in args.target && 'y' in args.target ? args.target : null
        const found = pointTarget
            ? useExtension
                ? await unifiedSession.findAtPoint(pointTarget.x, pointTarget.y, nth, remaining(), 'frame')
                : await unifiedSession
                      .evaluate<Awaited<ReturnType<typeof unifiedSession.find>>[number] | null>(
                          `(() => {
                          (${installDomHelpers.toString()})();
                          const element = globalThis.__mcpDomHelpers.deepElementFromPoint(
                              ${pointTarget.x}, ${pointTarget.y}
                          );
                          if (!element) return null;
                          const rect = element.getBoundingClientRect();
                          return {
                              refId: '', tag: element.tagName.toLowerCase(), text: '',
                              rect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height }
                          };
                      })()`,
                          undefined,
                          remaining()
                      )
                      .then((element) => (element && nth === 0 ? [element] : []))
            : await unifiedSession.find(selector, text, xpath, remaining(), semantic, nth, 'frame')
        const target = found[0]
        if (!target || target.rect.width <= 0 || target.rect.height <= 0) {
            throw new TargetNotFoundError(
                await buildTargetDiagnostics(unifiedSession, args.target, {
                    nth,
                    timeout: remaining(),
                    frame: args.frame,
                    matchCount: null,
                    lastState: target ? 'zero-size' : 'not-found',
                    candidates: found,
                })
            )
        }

        const visible = await unifiedSession.evaluate<{
            rect: { x: number; y: number; width: number; height: number }
            clipped: boolean
            error?: string
        }>(
            `(() => {
            (${installDomHelpers.toString()})();
            return (query, nth, point, clipViewport) => {
                const helpers = globalThis.__mcpDomHelpers;
                const element = point ? helpers.deepElementFromPoint(point.x, point.y) : helpers.query(query)[nth];
                if (!element) return { rect: { x: 0, y: 0, width: 0, height: 0 }, clipped: true };
                const original = element.getBoundingClientRect();
                let left = original.left, top = original.top, right = original.right, bottom = original.bottom;
                const parentOf = (node) => node.assignedSlot || node.parentElement || node.getRootNode().host || null;
                const hasRotation = (value) => {
                    if (!value || value === 'none') return false;
                    const parts = value.split(/\\s+/);
                    return Number.parseFloat(parts.at(-1)) !== 0 &&
                        !(parts.length === 4 && parts.slice(0, 3).every(part => Number(part) === 0));
                };
                let position = getComputedStyle(element).position;
                let escaping = position === 'absolute' || position === 'fixed';
                for (let parent = parentOf(element); parent; parent = parentOf(parent)) {
                    const style = getComputedStyle(parent);
                    if (escaping) {
                        const containing = style.transform !== 'none' || style.perspective !== 'none' ||
                            (([style.translate, style.rotate, style.scale].some(value => value && value !== 'none') ||
                                /(?:^|,\\s*)(?:rotate|translate|scale)\\s*(?:,|$)/i.test(style.willChange)) &&
                                !/^(?:inline(?: flow)?(?: list-item)?|contents|ruby(?:-[a-z-]+)?|table-column(?:-group)?)$/.test(style.display)) ||
                            style.filter !== 'none' || /(?:^|,\\s*)transform\\s*(?:,|$)/.test(style.willChange) ||
                            /(?:paint|layout|strict|content)/.test(style.contain) ||
                            (position === 'absolute' && style.position !== 'static');
                        if (!containing) continue;
                        escaping = false;
                    }
                    const overflowApplies = !/^table-(?!(?:cell|caption)$)/.test(style.display);
                    const clipsHorizontally = overflowApplies && /^(?:hidden|clip|scroll|auto)$/.test(style.overflowX);
                    const clipsVertically = overflowApplies && /^(?:hidden|clip|scroll|auto)$/.test(style.overflowY);
                    if (clipsHorizontally || clipsVertically) {
                        if ((style.overflowX === 'clip' || style.overflowY === 'clip') && style.overflowClipMargin &&
                            !/^(?:padding-box(?: 0px)?|0px)$/.test(style.overflowClipMargin)) {
                            return { rect: { x: 0, y: 0, width: 0, height: 0 }, clipped: false,
                                error: 'Overflow clip geometry is unavailable for this overflow clip margin' };
                        }
                        for (let owner = parent; owner; owner = parentOf(owner)) {
                            const css = getComputedStyle(owner);
                            const matrix = new DOMMatrix(css.transform === 'none' ? undefined : css.transform);
                            if (!matrix.is2D || Math.abs(matrix.a - 1) > 1e-12 || Math.abs(matrix.d - 1) > 1e-12 ||
                                Math.abs(matrix.b) > 1e-12 || Math.abs(matrix.c) > 1e-12 ||
                                hasRotation(css.rotate) ||
                                (css.scale && css.scale !== 'none' &&
                                    css.scale.split(/\\s+/).some(value => Number(value) !== 1)) ||
                                (Number.parseFloat(css.zoom) || 1) !== 1) {
                                return { rect: { x: 0, y: 0, width: 0, height: 0 }, clipped: false,
                                    error: 'Overflow clip geometry requires translation-only ancestors' };
                            }
                        }
                        const bounds = parent.getBoundingClientRect();
                        if (clipsHorizontally) {
                            left = Math.max(left, bounds.left + parent.clientLeft);
                            right = Math.min(right, bounds.left + parent.clientLeft + parent.clientWidth);
                        }
                        if (clipsVertically) {
                            top = Math.max(top, bounds.top + parent.clientTop);
                            bottom = Math.min(bottom, bounds.top + parent.clientTop + parent.clientHeight);
                        }
                    }
                    if (style.position === 'absolute' || style.position === 'fixed') {
                        position = style.position;
                        escaping = true;
                    }
                }
                if (clipViewport) {
                    left = Math.max(left, 0); top = Math.max(top, 0);
                    right = Math.min(right, innerWidth); bottom = Math.min(bottom, innerHeight);
                }
                return { rect: { x: left, y: top,
                    width: Math.max(0, right - left), height: Math.max(0, bottom - top) },
                    clipped: left !== original.left || top !== original.top ||
                        right !== original.right || bottom !== original.bottom };
            };
        })()`,
            undefined,
            remaining(),
            [{ selector, text, xpath, semantic }, nth, pointTarget, args.frame !== undefined]
        )
        if (visible.error) {
            throw new StructuredToolError(
                'FRAME_GEOMETRY_UNAVAILABLE',
                visible.error,
                '使用未变换的滚动容器或显式根页面 clip',
                { actionExecuted: false, actionStatus: 'not_started' }
            )
        }
        if (visible.rect.width <= 0 || visible.rect.height <= 0) {
            throw new StructuredToolError(
                'ELEMENT_NOT_VISIBLE',
                '目标元素位于滚动容器的已绘制区域之外',
                '滚动目标容器使元素可见后再截图',
                { actionExecuted: false, actionStatus: 'not_started' }
            )
        }
        clippedToVisibleArea = visible.clipped
        let rect = visible.rect
        if (args.frame !== undefined) {
            const geometry = await unifiedSession.getFrameScreenshotGeometry(remaining(), rect)
            if (!geometry) {
                throw new StructuredToolError(
                    'FRAME_GEOMETRY_UNAVAILABLE',
                    '无法读取 frame 及其父容器的可见区域',
                    '重新读取 frame 文档和布局',
                    { actionExecuted: false, actionStatus: 'not_started' }
                )
            }
            const { visibleClip: frameClip, offset, mappedRect } = geometry
            if (mappedRect) {
                rect = mappedRect
            } else if (offset) {
                rect = { ...rect, x: rect.x + offset.x, y: rect.y + offset.y }
            }
            const left = Math.max(rect.x, frameClip.x)
            const top = Math.max(rect.y, frameClip.y)
            const right = Math.min(rect.x + rect.width, frameClip.x + frameClip.width)
            const bottom = Math.min(rect.y + rect.height, frameClip.y + frameClip.height)
            if (right <= left || bottom <= top) {
                throw new StructuredToolError(
                    'ELEMENT_NOT_VISIBLE',
                    '目标元素位于 frame 父容器的可见区域之外',
                    '滚动目标容器使元素可见后再截图',
                    { actionExecuted: false, actionStatus: 'not_started' }
                )
            }
            clippedToVisibleArea ||=
                left !== rect.x || top !== rect.y || right !== rect.x + rect.width || bottom !== rect.y + rect.height
            rect = { x: left, y: top, width: right - left, height: bottom - top }
        }
        const scrollOffset = await getPageScrollOffset(unifiedSession, remaining())
        clip = { x: rect.x + scrollOffset.x, y: rect.y + scrollOffset.y, width: rect.width, height: rect.height }
    }

    clip = args.clip ?? clip
    const fullPage = clip ? false : (args.fullPage ?? false)
    const scale = args.scale ?? 1
    if (clip) {
        assertScreenshotBudget(clip.width, clip.height, scale)
    }
    const screenshot = await unifiedSession.screenshot(
        { fullPage, scale: args.scale, format: args.format, quality: args.quality, clip, document },
        remaining()
    )
    unifiedSession.assertRequestActive()
    assertScreenshotBase64Budget(screenshot.data)
    const screenshotBuffer = Buffer.from(screenshot.data, 'base64')
    const dimensions = readImageDimensions(screenshotBuffer, screenshot.format)
    if (!dimensions) {
        throw new StructuredToolError(
            'SCREENSHOT_DIMENSIONS_UNAVAILABLE',
            '截图已采集，但无法读取图像的实际尺寸，未发布图像',
            '确认浏览器支持所选截图格式后重新截图',
            { actionExecuted: true, actionStatus: 'completed', failureStage: 'output' }
        )
    }
    assertScreenshotBudget(dimensions.width, dimensions.height, 1, 'output')
    const metadata: Record<string, unknown> = {
        format: screenshot.format,
        ...(screenshot.degraded !== undefined ? { degraded: screenshot.degraded } : {}),
        ...(screenshot.fallback !== undefined ? { fallback: screenshot.fallback } : {}),
        ...(screenshot.limitations !== undefined ? { limitations: screenshot.limitations } : {}),
        width: dimensions.width,
        height: dimensions.height,
        dimensionSource: 'encoded',
        scale,
        fullPage,
        clip,
        ...(clippedToVisibleArea ? { clippedToVisibleArea: true } : {}),
        size: screenshotBuffer.length,
        byteSize: screenshotBuffer.length,
        capabilities: screenshotCapabilities(),
    }
    let diffBuffer: Buffer | undefined
    if (args.compareWith) {
        if (screenshot.format !== 'png') {
            throw new Error('screenshot compare 仅支持 png 格式')
        }
        const baselinePath = await resolveScopedOutputPath(args.compareWith, 'mcp-chrome')
        unifiedSession.assertRequestActive()
        assertPngFileBudget((await stat(baselinePath.absolutePath)).size)
        unifiedSession.assertRequestActive()
        const baseline = await readFile(baselinePath.absolutePath)
        unifiedSession.assertRequestActive()
        assertPngFileBudget(baseline.length)
        const comparison = comparePngImages(baseline, screenshotBuffer)
        metadata.comparison = {
            pixelDiffRatio: comparison.pixelDiffRatio,
            differentPixels: comparison.differentPixels,
            totalPixels: comparison.totalPixels,
            width: comparison.width,
            height: comparison.height,
        }
        if (args.diffOutput) {
            diffBuffer = comparison.diffPng
        }
    }
    const files: Array<{ path: string; data: Buffer }> = []
    let diffPath: string | undefined
    let outputPath: string | undefined
    if (args.diffOutput && diffBuffer) {
        diffPath = (await resolveScopedOutputPath(args.diffOutput, 'mcp-chrome')).absolutePath
        files.push({ path: diffPath, data: diffBuffer })
    }
    if (args.output) {
        outputPath = (await resolveScopedOutputPath(args.output, 'mcp-chrome')).absolutePath
        files.push({ path: outputPath, data: screenshotBuffer })
    }
    const publishedOutputs: string[] = []
    try {
        if (files.length) {
            await writePrivateFiles(
                files,
                () => unifiedSession.assertRequestActive(),
                assertDocument,
                (path) => publishedOutputs.push(path)
            )
        }
        if (!outputPath) {
            await assertDocument()
        }
    } catch (error) {
        if (!publishedOutputs.length) {
            throw error
        }
        const detail = JSON.parse(formatErrorResponse(error).content[0]!.text).error as {
            code: string
            message: string
            suggestion?: string
            context?: Record<string, unknown>
        }
        throw new StructuredToolError(detail.code, detail.message, detail.suggestion ?? '检查已发布的文件后重新截图', {
            ...detail.context,
            actionExecuted: true,
            actionStatus: 'partial',
            failureStage: 'output',
            publishedOutputs,
        })
    }
    if (diffPath) {
        metadata.comparison = { ...(metadata.comparison as Record<string, unknown>), diffOutput: diffPath }
    }
    if (outputPath) {
        return formatResponse({ success: true, type: 'screenshot', output: outputPath, metadata })
    }
    return {
        content: [
            { type: 'text', text: JSON.stringify({ success: true, type: 'screenshot', metadata }, null, 2) },
            {
                type: 'image',
                data: screenshot.data,
                mimeType: `image/${screenshot.format === 'jpeg' ? 'jpeg' : screenshot.format}`,
            },
        ],
    }
}

async function handleStateExtract(
    { unifiedSession, session, useExtension }: ExtractContext,
    args: ExtractArgs
): Promise<ExtractToolResponse> {
    if (args.mode === 'domsnapshot') {
        return handleDomSnapshotState(unifiedSession, args)
    }

    let refId: string | undefined
    if (args.target && useExtension) {
        refId = await findTargetRefExtension(unifiedSession, args.target, args.timeout)
        if (!refId) {
            const {
                selector,
                text,
                xpath,
                nth: nthParam,
                semantic,
            } = targetToFindParams(args.target as Target & { nth?: number })
            const candidates =
                'x' in args.target && 'y' in args.target
                    ? await unifiedSession.findAtPoint(args.target.x, args.target.y, undefined, undefined, 'frame')
                    : await unifiedSession.find(selector, text, xpath, args.timeout, semantic, undefined, 'frame')
            throw new TargetNotFoundError(
                await buildTargetDiagnostics(unifiedSession, args.target, {
                    nth: nthParam ?? 0,
                    timeout: args.timeout,
                    frame: args.frame,
                    matchCount: candidates.length < 50 ? candidates.length : null,
                    lastState: 'not-found',
                    candidates,
                })
            )
        }
    }

    const readPageOptions: { refId?: string; depth?: number } = {}
    if (refId) {
        readPageOptions.refId = refId
    }
    if (args.depth !== undefined) {
        readPageOptions.depth = args.depth
    }

    const state = sanitizePageUrls(
        useExtension
            ? await unifiedSession.readPage(Object.keys(readPageOptions).length > 0 ? readPageOptions : undefined)
            : await session.readPage({ target: args.target, depth: args.depth, timeout: args.timeout })
    )
    if (args.output) {
        const outputPath = await writeOutputFile(args.output, JSON.stringify(state, null, 2), 'utf-8')
        return formatResponse({ success: true, type: 'state', output: outputPath })
    }
    return formatResponse({ success: true, type: 'state', state })
}

async function handleDomSnapshotState(
    unifiedSession: ReturnType<typeof getUnifiedSession>,
    args: ExtractArgs
): Promise<ExtractToolResponse> {
    const snapshot = await unifiedSession.sendCdpCommand('DOMSnapshot.captureSnapshot', {
        computedStyles: ['display', 'visibility', 'opacity'],
        includePaintOrder: false,
        includeDOMRects: true,
    })
    if (args.output) {
        const outputPath = await writeOutputFile(args.output, JSON.stringify(snapshot, null, 2), 'utf-8')
        return formatResponse({ success: true, type: 'state', mode: 'domsnapshot', output: outputPath })
    }
    return formatResponse({ success: true, type: 'state', mode: 'domsnapshot', snapshot })
}

async function handleDiagnosticBundleExtract(
    { unifiedSession }: ExtractContext,
    args: ExtractArgs
): Promise<ExtractToolResponse> {
    const state = await unifiedSession.getLiveState().catch(() => null)
    const metadata = sanitizePageUrls(await unifiedSession.getMetadata())
    const frames = sanitizePageUrls(await unifiedSession.getFrames())
    await unifiedSession.enableConsole()
    await unifiedSession.enableNetwork()
    const consoleLogs = sanitizeUrlRecords(await unifiedSession.getConsoleLogs())
    const networkRequests = sanitizeUrlRecords(await unifiedSession.getNetworkRequests())
    const bundle = {
        schema: 'mcp-chrome.diagnosticBundle.v1',
        ...sanitizeUrlRecord({ url: state?.url }),
        title: state?.title,
        managed: state?.managed ?? false,
        mode: unifiedSession.getMode(),
        metadata,
        frames,
        consoleSummary: {
            total: consoleLogs.length,
            recentErrors: consoleLogs.filter((item) => ['error', 'warning', 'warn'].includes(item.level)).slice(-20),
        },
        networkSummary: {
            total: networkRequests.length,
            recentFailures: networkRequests
                .filter((item) => item.errorText || (item.status !== undefined && item.status >= 400))
                .slice(-20),
        },
        capabilities: {
            screenshot: true,
            hiddenTabScreenshot: false,
            frames: true,
        },
    }
    const summary = {
        ...sanitizeUrlRecord({ url: state?.url }),
        title: bundle.title,
        managed: bundle.managed,
        mode: bundle.mode,
        frameCount: Array.isArray(frames.frames) ? frames.frames.length : 0,
        consoleErrors: bundle.consoleSummary.recentErrors.filter((item) => item.level === 'error').length,
        networkFailures: bundle.networkSummary.recentFailures.length,
    }
    if (args.output) {
        const outputPath = await writeOutputFile(args.output, JSON.stringify(bundle, null, 2), 'utf-8')
        return formatResponse({ success: true, type: 'diagnosticBundle', output: outputPath, summary })
    }
    return formatResponse({
        success: true,
        type: 'diagnosticBundle',
        summary: { ...summary, capabilities: bundle.capabilities },
        frames: bundle.frames,
        console: bundle.consoleSummary.recentErrors,
        failedRequests: bundle.networkSummary.recentFailures,
    })
}

async function handleMetadataExtract(
    { unifiedSession }: ExtractContext,
    args: ExtractArgs
): Promise<ExtractToolResponse> {
    const metadata = sanitizePageUrls(await unifiedSession.getMetadata())
    const frames = sanitizePageUrls(await unifiedSession.getFrames())
    if (args.output) {
        const outputPath = await writeOutputFile(
            args.output,
            JSON.stringify({ ...metadata, ...frames }, null, 2),
            'utf-8'
        )
        return formatResponse({ success: true, type: 'metadata', output: outputPath })
    }
    return formatResponse({ success: true, type: 'metadata', ...metadata, ...frames })
}

function invalidExtractTypeResponse(args: ExtractArgs): ExtractToolResponse {
    return {
        content: [
            {
                type: 'text',
                text: JSON.stringify({
                    error: { code: 'INVALID_ARGUMENT', message: `未知提取类型: ${args.type}` },
                }),
            },
        ],
        isError: true,
    }
}

// ==================== HTML + 图片提取 ====================

/** 写入文件前自动创建父目录，并收敛到受控范围 */
async function writeOutputFile(
    path: string,
    data: string | Buffer,
    encoding?: BufferEncoding,
    beforePublish?: () => Promise<void>
): Promise<string> {
    const session = getUnifiedSession()
    session.assertRequestActive()
    const resolvedPath = await resolveScopedOutputPath(path, 'mcp-chrome')
    await writePrivateFile(
        resolvedPath.absolutePath,
        data,
        encoding,
        () => session.assertRequestActive(),
        beforePublish
    )
    return resolvedPath.absolutePath
}

interface PageScrollOffset {
    x: number
    y: number
}

async function getPageScrollOffset(
    unifiedSession: ReturnType<typeof getUnifiedSession>,
    timeout: number | undefined
): Promise<PageScrollOffset> {
    return unifiedSession.getPageScrollOffset(timeout)
}

function screenshotCapabilities(): Record<string, unknown> {
    return {
        formats: ['png', 'jpeg', 'webp'],
        clip: true,
        fullPage: true,
        scale: true,
        hiddenTabScreenshot: false,
        compare: {
            formats: ['png'],
            maxBytes: MAX_COMPARE_PNG_BYTES,
            maxPixels: MAX_COMPARE_PIXELS,
        },
    }
}

function readImageDimensions(buffer: Buffer, format: string): { width: number; height: number } | undefined {
    try {
        if (format === 'png') {
            return readPngHeader(buffer)
        }
        if (format === 'jpeg') {
            return readJpegDimensions(buffer)
        }
        if (format === 'webp') {
            return readWebpDimensions(buffer)
        }
    } catch {
        return undefined
    }
    return undefined
}

function readJpegDimensions(buffer: Buffer): { width: number; height: number } | undefined {
    if (buffer.length < 4 || buffer[0] !== 0xff || buffer[1] !== 0xd8) {
        return undefined
    }
    let offset = 2
    while (offset + 9 < buffer.length) {
        if (buffer[offset] !== 0xff) {
            offset++
            continue
        }
        while (buffer[offset] === 0xff) {
            offset++
        }
        const marker = buffer[offset++]
        if (marker === 0xd9 || marker === 0xda) {
            return undefined
        }
        const segmentLength = buffer.readUInt16BE(offset)
        if (segmentLength < 2 || offset + segmentLength > buffer.length) {
            return undefined
        }
        if (
            (marker >= 0xc0 && marker <= 0xc3) ||
            (marker >= 0xc5 && marker <= 0xc7) ||
            (marker >= 0xc9 && marker <= 0xcb) ||
            (marker >= 0xcd && marker <= 0xcf)
        ) {
            return {
                height: buffer.readUInt16BE(offset + 3),
                width: buffer.readUInt16BE(offset + 5),
            }
        }
        offset += segmentLength
    }
    return undefined
}

function readWebpDimensions(buffer: Buffer): { width: number; height: number } | undefined {
    if (buffer.length < 12 || buffer.toString('ascii', 0, 4) !== 'RIFF' || buffer.toString('ascii', 8, 12) !== 'WEBP') {
        return undefined
    }
    let offset = 12
    while (offset + 8 <= buffer.length) {
        const chunkType = buffer.toString('ascii', offset, offset + 4)
        const chunkSize = buffer.readUInt32LE(offset + 4)
        const data = offset + 8
        if (data + chunkSize > buffer.length) {
            return undefined
        }
        if (chunkType === 'VP8X' && chunkSize >= 10) {
            return {
                width: 1 + buffer.readUIntLE(data + 4, 3),
                height: 1 + buffer.readUIntLE(data + 7, 3),
            }
        }
        if (chunkType === 'VP8L' && chunkSize >= 5 && buffer[data] === 0x2f) {
            const bits = buffer.readUInt32LE(data + 1)
            return {
                width: (bits & 0x3fff) + 1,
                height: ((bits >> 14) & 0x3fff) + 1,
            }
        }
        if (
            chunkType === 'VP8 ' &&
            chunkSize >= 10 &&
            buffer[data + 3] === 0x9d &&
            buffer[data + 4] === 0x01 &&
            buffer[data + 5] === 0x2a
        ) {
            return {
                width: buffer.readUInt16LE(data + 6) & 0x3fff,
                height: buffer.readUInt16LE(data + 8) & 0x3fff,
            }
        }
        offset += 8 + chunkSize + (chunkSize % 2)
    }
    return undefined
}

/**
 * 处理 html + images 提取
 */
async function handleHtmlWithImages(
    unifiedSession: ReturnType<typeof getUnifiedSession>,
    session: ReturnType<typeof getSession>,
    useExtension: boolean,
    args: z.infer<typeof extractSchema>
): Promise<{
    content: Array<{ type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string }>
    isError?: boolean
}> {
    let result: { html: string; images: ImageInfo[] }

    if (args.target) {
        const {
            selector,
            text,
            xpath,
            nth: nthParam,
            semantic,
        } = targetToFindParams(args.target as Target & { nth?: number })
        const nth = nthParam ?? 0
        if (useExtension) {
            const refId = await findTargetRefExtension(unifiedSession, args.target, args.timeout)
            if (!refId) {
                const matches =
                    'x' in args.target && 'y' in args.target
                        ? await unifiedSession.findAtPoint(args.target.x, args.target.y, undefined, undefined, 'frame')
                        : await unifiedSession.find(selector, text, xpath, args.timeout, semantic, undefined, 'frame')
                throw new TargetNotFoundError(
                    await buildTargetDiagnostics(unifiedSession, args.target, {
                        nth,
                        timeout: args.timeout,
                        matchCount: matches.length < 50 ? matches.length : null,
                        lastState: 'not-found',
                        candidates: matches,
                    })
                )
            }
            result = await unifiedSession.getHtmlWithImagesByRef(refId)
        } else if ('x' in args.target && 'y' in args.target) {
            result = await extractHtmlWithImagesCdp(session, args.target, args.timeout)
        } else {
            const matches = await unifiedSession.find(selector, text, xpath, args.timeout, semantic, nth, 'frame')
            if (matches.length === 0) {
                throw new TargetNotFoundError(
                    await buildTargetDiagnostics(unifiedSession, args.target, {
                        nth,
                        timeout: args.timeout,
                        matchCount: null,
                        lastState: 'not-found',
                        candidates: matches,
                    })
                )
            }
            result = await extractHtmlWithImagesByTarget(
                unifiedSession,
                selector,
                text,
                xpath,
                nth,
                args.timeout,
                semantic
            )
        }
    } else {
        result = useExtension
            ? await unifiedSession.getHtmlWithImages()
            : await extractHtmlWithImagesCdp(session, undefined, args.timeout)
    }

    if (args.images === 'info') {
        // info 模式：HTML + 图片元信息
        const payload = { type: 'html' as const, content: result.html, images: result.images }
        if (args.output) {
            const outputPath = await writeOutputFile(args.output, JSON.stringify(payload, null, 2), 'utf-8')
            return formatResponse({
                success: true,
                type: 'html',
                output: outputPath,
                imageCount: result.images.length,
            })
        }
        return formatResponse({
            success: true,
            ...payload,
        })
    }

    // data 模式：获取图片数据
    const appendixMode = !args.output
    const imageData = fetchImageData(
        unifiedSession,
        result.images,
        appendixMode ? MAX_APPENDIX_IMAGES : undefined,
        !appendixMode
    )
    if (args.output) {
        const outputDir = (await resolveScopedOutputPath(args.output, 'mcp-chrome')).absolutePath
        const omittedImages = await writeImageDirectory(outputDir, result.html, result.images, imageData, () =>
            unifiedSession.assertRequestActive()
        )
        return formatResponse({
            success: true,
            type: 'html',
            output: outputDir,
            imageCount: result.images.length,
            index: join(outputDir, 'index.json'),
            omittedImages,
            imageByteLimit: MAX_IMAGE_BYTES,
            imageRequestByteLimit: MAX_IMAGE_REQUEST_BYTES,
        })
    }
    const imageDataList: ImageData[] = []
    for await (const data of imageData) {
        imageDataList.push(data)
    }
    return buildImageAppendixResponse(result.html, result.images, imageDataList)
}

async function extractHtmlWithImagesByTarget(
    unifiedSession: ReturnType<typeof getUnifiedSession>,
    selector: string | undefined,
    text: string | undefined,
    xpath: string | undefined,
    nth: number,
    timeout: number | undefined,
    semantic: ReturnType<typeof targetToFindParams>['semantic']
): Promise<{ html: string; images: ImageInfo[] }> {
    return unifiedSession.evaluate<{ html: string; images: ImageInfo[] }>(
        `(() => { (${installDomHelpers.toString()})(); return function(selector, text, xpath, nth, semantic) {
            const root = globalThis.__mcpDomHelpers.query({
                selector: selector ?? undefined, text: text ?? undefined,
                xpath: xpath ?? undefined, semantic: semantic ?? undefined
            })[nth];
            if (!root || !root.outerHTML) return { html: '', images: [] };
            var imageNodes = [];
            if (root.tagName === 'IMG') imageNodes.push(root);
            root.querySelectorAll('img').forEach(function(img) { imageNodes.push(img); });
            var images = imageNodes.map(function(img, index) {
                var raw = img.dataset.src || img.dataset.lazySrc || img.dataset.original || '';
                var dataSrc = '';
                if (raw) {
                    try { dataSrc = new URL(raw, location.href).href } catch (error) { dataSrc = raw }
                }
                return {
                    index: index,
                    src: img.src,
                    dataSrc: dataSrc,
                    alt: img.alt,
                    width: img.width,
                    height: img.height,
                    naturalWidth: img.naturalWidth,
                    naturalHeight: img.naturalHeight
                };
            });
            return { html: root.outerHTML, images: images };
        }; })()`,
        undefined,
        timeout,
        [selector ?? null, text ?? null, xpath ?? null, nth, semantic ?? null]
    )
}

/**
 * CDP 模式：提取 HTML + 图片元信息
 */
async function extractHtmlWithImagesCdp(
    session: ReturnType<typeof getSession>,
    target?: Target,
    timeout?: number
): Promise<{ html: string; images: ImageInfo[] }> {
    if (target) {
        const locator = session.createLocator(target, timeout !== undefined ? { timeout } : undefined)
        return locator.evaluateOn<{ html: string; images: ImageInfo[] }>(`function() {
            var html = this.outerHTML;
            var imgList = [];
            if (this.tagName === 'IMG') imgList.push(this);
            this.querySelectorAll('img').forEach(function(img) { imgList.push(img); });
            var images = [];
            for (var i = 0; i < imgList.length; i++) {
                var img = imgList[i];
                images.push({index: i, src: img.src, dataSrc: (function() {
                    var raw = img.dataset.src || img.dataset.lazySrc || img.dataset.original || '';
                    if (!raw) return ''; try { return new URL(raw, location.href).href } catch(e) { return raw }
                })(), alt: img.alt, width: img.width, height: img.height,
                    naturalWidth: img.naturalWidth, naturalHeight: img.naturalHeight});
            }
            return {html: html, images: images};
        }`)
    }

    return session.evaluate<{ html: string; images: ImageInfo[] }>(`(function() {
        var html = document.documentElement.outerHTML;
        var imgs = document.querySelectorAll('img');
        var images = [];
        for (var i = 0; i < imgs.length; i++) {
            var img = imgs[i];
            images.push({index: i, src: img.src, dataSrc: (function() {
                var raw = img.dataset.src || img.dataset.lazySrc || img.dataset.original || '';
                if (!raw) return ''; try { return new URL(raw, location.href).href } catch(e) { return raw }
            })(), alt: img.alt, width: img.width, height: img.height,
                naturalWidth: img.naturalWidth, naturalHeight: img.naturalHeight});
        }
        return {html: html, images: images};
    })()`)
}

/**
 * 获取图片数据
 *
 * 策略：
 * 1. data: URL → 直接解码
 * 2. CDP Page.getResourceContent → 逐图读取浏览器缓存（零网络请求）
 *
 * @param unifiedSession 会话管理器，用于 CDP 资源获取
 * @param images 图片元信息列表
 * @param limit 最多获取前 N 张图片数据（附录模式限流），超出的图片 base64 为 null
 * @param skipDuplicates 是否跳过重复图片来源
 */
async function* fetchImageData(
    unifiedSession: ReturnType<typeof getUnifiedSession>,
    images: ImageInfo[],
    limit = images.length,
    skipDuplicates = false
): AsyncGenerator<ImageData> {
    let usedBytes = 0
    const sources = new Set<string>()
    for (let i = 0; i < images.length; ++i) {
        unifiedSession.assertRequestActive()
        const img = images[i]
        const src = img.src || img.dataSrc
        const mimeType = guessMimeType(src)
        if (skipDuplicates && sources.has(src)) {
            yield { base64: null, mimeType }
            continue
        }
        if (i >= limit) {
            yield { base64: null, mimeType, omitted: 'appendix-limit' }
            continue
        }
        if (usedBytes >= MAX_IMAGE_REQUEST_BYTES) {
            yield { base64: null, mimeType, omitted: 'request-byte-limit' }
            continue
        }
        let base64: string | undefined
        let resolvedMime = mimeType
        if (src.startsWith('data:')) {
            const match = /^data:(?<mimeType>[^;]+);base64,/.exec(src)
            if (match) {
                resolvedMime = match[1]
                base64 = src.slice(match[0].length)
            }
        } else if (img.src && /^https?:/.test(src)) {
            const resource = (await unifiedSession.getResourceContentBatch([img.src], 1)).get(img.src)
            unifiedSession.assertRequestActive()
            if (resource) {
                if (!resource.base64Encoded && Buffer.byteLength(resource.content) > MAX_IMAGE_BYTES) {
                    yield { base64: null, mimeType, omitted: 'image-byte-limit' }
                    continue
                }
                base64 = resource.base64Encoded ? resource.content : Buffer.from(resource.content).toString('base64')
            }
        }
        if (base64 === undefined) {
            yield { base64: null, mimeType: resolvedMime, omitted: 'unavailable' }
            continue
        }
        const bytes = Buffer.byteLength(base64, 'base64')
        const omitted =
            bytes > MAX_IMAGE_BYTES
                ? 'image-byte-limit'
                : usedBytes + bytes > MAX_IMAGE_REQUEST_BYTES
                  ? 'request-byte-limit'
                  : undefined
        if (omitted) {
            yield { base64: null, mimeType: resolvedMime, omitted }
            continue
        }
        usedBytes += bytes
        if (skipDuplicates) {
            sources.add(src)
        }
        yield { base64, mimeType: resolvedMime }
    }
}

/**
 * 写入图片目录
 *
 * 生成结构：
 *   {output}/
 *     content.html
 *     images/
 *       0-photo.jpg
 *       1-icon.png
 *     index.json
 */
async function writeImageDirectory(
    outputDir: string,
    html: string,
    images: ImageInfo[],
    imageDataList: AsyncIterable<ImageData>,
    assertActive?: () => void
): Promise<number> {
    const imagesDir = join(outputDir, 'images')

    // 写入 HTML
    await writePrivateFile(join(outputDir, 'content.html'), html, 'utf-8', assertActive)

    // 写入图片文件 + 构建索引（相同 src 去重）
    const indexEntries: Array<{
        index: number
        src: string
        alt: string
        width: number
        height: number
        file: string | null
        omitted?: ImageData['omitted']
    }> = []
    const writtenFiles = new Map<string, string>() // src → file path

    let i = 0
    let omittedImages = 0
    for await (const data of imageDataList) {
        assertActive?.()
        const img = images[i]
        const src = img.src || img.dataSrc
        let file: string | null = writtenFiles.get(src) ?? null

        if (data.base64) {
            // 相同 src 复用已写入的文件
            const existing = writtenFiles.get(src)
            if (existing) {
                file = existing
            } else {
                const ext = mimeToExt(data.mimeType)
                const safeName = sanitizeFilename(src)
                const filename = `${i}-${safeName}${ext}`
                file = `images/${filename}`
                await writePrivateFile(
                    join(imagesDir, filename),
                    Buffer.from(data.base64, 'base64'),
                    undefined,
                    assertActive
                )
                writtenFiles.set(src, file)
            }
        }

        indexEntries.push({
            index: img.index,
            src: img.src || img.dataSrc,
            alt: img.alt,
            width: img.width,
            height: img.height,
            file,
            ...(data.omitted ? { omitted: data.omitted } : {}),
        })
        if (data.omitted) {
            ++omittedImages
        }
        ++i
    }

    // 写入索引
    await writePrivateFile(
        join(outputDir, 'index.json'),
        JSON.stringify(
            {
                html: 'content.html',
                images: indexEntries,
            },
            null,
            2
        ),
        'utf-8',
        assertActive
    )
    return omittedImages
}

/**
 * 构造附录式 MCP 响应
 *
 * 返回格式：
 * [text: JSON summary]
 * [text: --- Images ---]
 * [text: [0] url  alt  WxH]
 * [image: base64 data]
 * ...
 */
function buildImageAppendixResponse(
    html: string,
    images: ImageInfo[],
    imageDataList: ImageData[]
): {
    content: Array<{ type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string }>
} {
    const content: Array<{ type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string }> = []

    // 主体 JSON
    content.push({
        type: 'text',
        text: JSON.stringify({
            success: true,
            type: 'html',
            content: html,
            imageCount: images.length,
            imageByteLimit: MAX_IMAGE_BYTES,
            imageRequestByteLimit: MAX_IMAGE_REQUEST_BYTES,
            omittedImages: imageDataList.filter((image) => image.omitted).length,
        }),
    })

    if (images.length === 0) {
        return { content }
    }

    content.push({ type: 'text', text: '\n--- Images ---' })

    /** Claude API 支持的 image block 格式 */
    const SUPPORTED_IMAGE_MIMES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp'])

    const limit = Math.min(images.length, MAX_APPENDIX_IMAGES)
    for (let i = 0; i < images.length; i++) {
        const img = images[i]
        const data = imageDataList[i]
        const effectiveSrc = img.src || img.dataSrc

        // 图片标注
        const sizeStr = img.naturalWidth ? `${img.naturalWidth}×${img.naturalHeight}` : `${img.width}×${img.height}`
        const altStr = img.alt ? `  alt="${img.alt}"` : ''
        content.push({
            type: 'text',
            text:
                `\n[${img.index}] ${effectiveSrc}${altStr}  ${sizeStr}` +
                (data.omitted ? `  omitted=${data.omitted}` : ''),
        })

        // 在限制内且有数据时附带图片（SVG 等不支持的格式跳过 image block）
        if (i < limit && data.base64 && SUPPORTED_IMAGE_MIMES.has(data.mimeType)) {
            content.push({ type: 'image', data: data.base64, mimeType: data.mimeType })
        }
    }

    if (images.length > MAX_APPENDIX_IMAGES) {
        content.push({
            type: 'text',
            text: `\n（共 ${images.length} 张图片，仅前 ${MAX_APPENDIX_IMAGES} 张附带数据，使用 output 参数导出图片，字节预算仍适用）`,
        })
    }

    return { content }
}

// ==================== MIME / 文件名工具 ====================

/** 从 URL 或扩展名推断 MIME 类型 */
function guessMimeType(url: string): string {
    let ext: string
    try {
        ext = extname(new URL(url, 'http://x').pathname).toLowerCase()
    } catch {
        return 'image/png'
    }
    const map: Record<string, string> = {
        '.jpg': 'image/jpeg',
        '.jpeg': 'image/jpeg',
        '.png': 'image/png',
        '.gif': 'image/gif',
        '.webp': 'image/webp',
        '.svg': 'image/svg+xml',
        '.ico': 'image/x-icon',
        '.bmp': 'image/bmp',
        '.avif': 'image/avif',
    }
    return map[ext] ?? 'image/png'
}

/** MIME 类型转文件扩展名 */
function mimeToExt(mimeType: string): string {
    const map: Record<string, string> = {
        'image/jpeg': '.jpg',
        'image/png': '.png',
        'image/gif': '.gif',
        'image/webp': '.webp',
        'image/svg+xml': '.svg',
        'image/x-icon': '.ico',
        'image/bmp': '.bmp',
        'image/avif': '.avif',
    }
    return map[mimeType] ?? '.png'
}

/** 从 URL 提取安全的文件名片段 */
function sanitizeFilename(url: string): string {
    try {
        const name = basename(new URL(url, 'http://x').pathname)
        // 去掉扩展名，只保留字母数字和连字符
        const stem = name.replace(/\.[^.]+$/, '').replace(/[^a-zA-Z0-9_-]/g, '_')
        return stem.substring(0, 40) || 'image'
    } catch {
        return 'image'
    }
}

// ==================== 原有提取函数 ====================

/**
 * 提取文本内容
 */
async function extractText(session: ReturnType<typeof getSession>, target?: Target, timeout?: number): Promise<string> {
    if (target) {
        const locator = session.createLocator(target, timeout !== undefined ? { timeout } : undefined)
        const text = await locator.evaluateOn<string>(`function() {
      return this instanceof HTMLElement ? this.innerText : (this.textContent ?? '');
    }`)
        return text ?? ''
    }

    return session.getPageText()
}

/**
 * 提取 HTML
 */
async function extractHTML(session: ReturnType<typeof getSession>, target?: Target, timeout?: number): Promise<string> {
    if (target) {
        const locator = session.createLocator(target, timeout !== undefined ? { timeout } : undefined)
        return await locator.evaluateOn<string>(`function() {
      return this.outerHTML;
    }`)
    }

    return session.evaluate<string>('document.documentElement.outerHTML')
}

/**
 * 提取属性
 */
async function extractAttribute(
    session: ReturnType<typeof getSession>,
    target: Target,
    attribute: string,
    timeout?: number
): Promise<string | null> {
    const locator = session.createLocator(target, timeout !== undefined ? { timeout } : undefined)

    // computed style: computed:color → getComputedStyle(el).color
    if (attribute.startsWith('computed:')) {
        const prop = attribute.slice('computed:'.length)
        if (prop === '*') {
            return locator.evaluateOn<string>(`function() {
        var cs = window.getComputedStyle(this);
        var obj = {};
        for (var i = 0; i < cs.length; i++) { obj[cs[i]] = cs.getPropertyValue(cs[i]); }
        return JSON.stringify(obj);
      }`)
        }
        return locator.evaluateOn<string | null>(`function() {
      return window.getComputedStyle(this).getPropertyValue(${JSON.stringify(prop)});
    }`)
    }

    // 使用 JSON.stringify 安全转义属性名，防止 JS 注入
    return locator.evaluateOn<string | null>(`function() {
    return this.getAttribute(${JSON.stringify(attribute)});
  }`)
}

async function findTargetRefExtension(
    unifiedSession: ReturnType<typeof getUnifiedSession>,
    target: Target,
    timeout?: number
): Promise<string | undefined> {
    const { selector, text, xpath, nth, semantic } = targetToFindParams(target as Target & { nth?: number })
    const matches =
        'x' in target && 'y' in target
            ? await unifiedSession.findAtPoint(target.x, target.y, nth ?? 0, timeout, 'frame')
            : await unifiedSession.find(selector, text, xpath, timeout, semantic, nth ?? 0, 'frame')
    return matches[0]?.refId
}

async function requireTargetRefExtension(
    unifiedSession: ReturnType<typeof getUnifiedSession>,
    target: Target,
    timeout?: number
): Promise<string> {
    const refId = await findTargetRefExtension(unifiedSession, target, timeout)
    if (!refId) {
        throw new ElementNotFoundError(target, timeout ?? DEFAULT_TIMEOUT, [], undefined, {
            lastLocatorState: 'not-found',
        })
    }
    return refId
}

/**
 * Extension 模式：提取文本
 * 支持所有 Target 形式（css/xpath/text/role/label 等）
 */
async function extractTextExtension(
    unifiedSession: ReturnType<typeof getUnifiedSession>,
    target?: Target,
    timeout?: number
): Promise<string> {
    if (!target) {
        return unifiedSession.getText()
    }
    const refId = await requireTargetRefExtension(unifiedSession, target, timeout)
    return unifiedSession.getTextByRef(refId)
}

/**
 * Extension 模式：提取 HTML
 * 支持所有 Target 形式（css/xpath/text/role/label 等）
 */
async function extractHtmlExtension(
    unifiedSession: ReturnType<typeof getUnifiedSession>,
    target?: Target,
    outer = true,
    timeout?: number
): Promise<string> {
    if (!target) {
        return unifiedSession.getHtml(undefined, outer)
    }
    const refId = await requireTargetRefExtension(unifiedSession, target, timeout)
    return unifiedSession.getHtmlByRef(refId, outer)
}

/**
 * Extension 模式：提取属性
 */
async function extractAttributeExtension(
    unifiedSession: ReturnType<typeof getUnifiedSession>,
    target: Target,
    attribute: string,
    timeout?: number
): Promise<string | null> {
    const refId = await requireTargetRefExtension(unifiedSession, target, timeout)
    if (attribute.startsWith('computed:')) {
        return unifiedSession.getComputedStyleByRef(refId, attribute.slice('computed:'.length))
    }
    return unifiedSession.getAttributeByRef(refId, attribute)
}

/**
 * 在提取前轮询 find()，直到找到指定索引的元素或超时
 */
async function waitForTarget(
    unifiedSession: ReturnType<typeof getUnifiedSession>,
    target: Target,
    timeout: number,
    frame?: import('../core/browser-driver.js').FrameSelection
): Promise<void> {
    if ('x' in target && 'y' in target) {
        return
    }

    unifiedSession.preserveTargetAfterLookup()
    const startTime = Date.now()
    const retryDelay = 100
    const { selector, text, xpath, nth: nthParam, semantic } = targetToFindParams(target as Target & { nth?: number })
    const nth = nthParam ?? 0
    let lastError: Error | null = null
    let matchCount: number | null = null
    let candidates: Array<{
        tag: string
        text: string
        rect: { x: number; y: number; width: number; height: number }
    }> = []

    while (true) {
        const elapsed = Date.now() - startTime
        if (elapsed >= timeout) {
            throw new TargetTimeoutError(
                await buildTargetDiagnostics(unifiedSession, target, {
                    nth,
                    timeout,
                    deadline: startTime + timeout,
                    frame,
                    matchCount,
                    lastState: 'attached',
                    lastError,
                    candidates,
                })
            )
        }

        const remaining = timeout - elapsed
        if (unifiedSession.getMode() === 'extension' && !unifiedSession.isExtensionConnected()) {
            lastError = new Error('Extension 未连接')
            await new Promise((resolve) => setTimeout(resolve, Math.min(retryDelay, remaining)))
            continue
        }

        try {
            const elements = await unifiedSession.find(selector, text, xpath, remaining, semantic, undefined, 'frame')
            matchCount = elements.length < 50 ? elements.length : null
            candidates = elements
            const selected =
                nth < 50
                    ? elements[nth]
                    : (
                          await unifiedSession.find(
                              selector,
                              text,
                              xpath,
                              Math.max(1, timeout - (Date.now() - startTime)),
                              semantic,
                              nth,
                              'frame'
                          )
                      )[0]
            if (selected) {
                return
            }
        } catch (err) {
            if (
                err instanceof ExtensionReadError ||
                (err instanceof StructuredToolError && err.context.actionStatus === 'unknown')
            ) {
                throw err
            }
            // 仅重试尚未派发成功的暂时性错误
            if (
                err instanceof Error &&
                /Request timeout|Failed to send|disconnect|未连接|stopped|replaced/i.test(err.message)
            ) {
                lastError = err
                const retryRemaining = timeout - (Date.now() - startTime)
                if (retryRemaining > 0) {
                    await new Promise((resolve) => setTimeout(resolve, Math.min(retryDelay, retryRemaining)))
                }
                continue
            }
            throw err
        }

        const retryRemaining = timeout - (Date.now() - startTime)
        if (retryRemaining > 0) {
            await new Promise((resolve) => setTimeout(resolve, Math.min(retryDelay, retryRemaining)))
        }
    }
}

/**
 * 注册 extract 工具
 */
export function registerExtractTool(server: McpServer): void {
    server.registerTool(
        'extract',
        {
            description:
                '提取页面内容：文本、HTML（可附带图片）、iframe HTML、属性、截图、状态、页面元信息；' +
                'Extension 截图要求页面可见，工具不会自动激活标签页',
            inputSchema: extractSchema,
        },
        (args, extra) => handleExtract(args, extra?.signal)
    )
}
