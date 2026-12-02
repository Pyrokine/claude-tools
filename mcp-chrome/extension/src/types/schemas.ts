/**
 * Extension 端 action 输入 zod schema 集中定义
 *
 * 每个 action handler 入口用对应 schema parse 一次,替代 `as XxxParams` 转型
 *
 * 设计取舍：
 * - schema 放宽于 chrome.* API 类型（只校验 MCP server 传入合同字段）
 * - 不在此处校验 mutex 关系（如 selector/text/xpath 至少一个），由业务方层处理
 */

import { z } from 'zod'

const tabIdOpt = z.number().int().nonnegative().optional()
const frameIdOpt = z.number().int().nonnegative().optional()
const refIdOpt = z.string().min(1).optional()
const refIdReq = z.string().min(1)
const waitUntil = z.enum(['load', 'domcontentloaded', 'networkidle']).optional()

// ==================== Tabs ====================

export const TabsListSchema = z
    .object({
        windowId: z.number().int().optional(),
        active: z.boolean().optional(),
    })
    .partial()
    .optional()

const pageMetadata = {
    taskHint: z.string().max(120).nullable().optional(),
    note: z.string().max(1000).nullable().optional(),
}

export const TabsMetadataSchema = z.object({ tabId: z.number().int().nonnegative(), ...pageMetadata })

export const TabsCreateSchema = z
    .object({
        ...pageMetadata,
        url: z.string().optional(),
        active: z.boolean().optional(),
        windowId: z.number().int().optional(),
        groupId: z.number().int().optional(),
        index: z.number().int().nonnegative().optional(),
        openerTabId: tabIdOpt,
        sourceTabId: tabIdOpt,
        pinned: z.boolean().optional(),
        waitUntil,
        timeout: z.number().nonnegative().optional(),
    })
    .partial()
    .optional()

export const TabsCloseSchema = z.object({
    tabId: z.number().int().nonnegative(),
})

export const TabsUpdateSchema = z.object({
    tabId: z.number().int().nonnegative(),
    url: z.string().min(1).optional(),
    active: z.boolean().optional(),
    pinned: z.boolean().optional(),
    highlighted: z.boolean().optional(),
    muted: z.boolean().optional(),
    autoDiscardable: z.boolean().optional(),
    openerTabId: tabIdOpt,
})

export const TabsActivateSchema = z.object({
    tabId: z.number().int().nonnegative(),
})

export const TabsAdoptSchema = z.object({
    tabId: z.number().int().nonnegative(),
})

export const TabsReadAccessSchema = z.object({
    tabId: z.number().int().nonnegative(),
    allow: z.boolean(),
})

export const TabsReleaseSchema = z.object({
    tabId: z.number().int().nonnegative(),
})

export const TabsMoveSchema = z.object({
    tabId: z.number().int().nonnegative(),
    windowId: z.number().int().optional(),
    index: z.number().int().min(-1).optional(),
    active: z.boolean().optional(),
})

export const TabsReorderSchema = z.object({
    tabId: z.number().int().nonnegative(),
    index: z.number().int().min(-1),
})

export const TabsPinSchema = z.object({
    tabId: z.number().int().nonnegative(),
    pinned: z.boolean(),
})

const windowState = z.enum(['normal', 'minimized', 'maximized', 'fullscreen', 'locked-fullscreen'])

export const WindowFocusSchema = z.object({
    windowId: z.number().int(),
})

export const WindowResizeSchema = z.object({
    windowId: z.number().int(),
    left: z.number().int().optional(),
    top: z.number().int().optional(),
    width: z.number().int().positive().optional(),
    height: z.number().int().positive().optional(),
    state: windowState.optional(),
})

export const WindowCreateSchema = z.object({
    url: z.union([z.string().min(1), z.array(z.string().min(1)).min(1)]).optional(),
    tabId: tabIdOpt,
    type: z.enum(['normal', 'popup']).optional(),
    setSelfAsOpener: z.boolean().optional(),
    focused: z.boolean().optional(),
    incognito: z.boolean().optional(),
    left: z.number().int().optional(),
    top: z.number().int().optional(),
    width: z.number().int().positive().optional(),
    height: z.number().int().positive().optional(),
    state: windowState.optional(),
})

export const WindowUpdateSchema = WindowResizeSchema.extend({
    focused: z.boolean().optional(),
    drawAttention: z.boolean().optional(),
})

export const WindowCloseSchema = z.object({
    windowId: z.number().int(),
})

export const TabGroupCreateSchema = z.object({
    tabIds: z.array(z.number().int().nonnegative()).min(1),
    title: z.string().optional(),
    color: z.enum(['blue', 'cyan', 'green', 'grey', 'orange', 'pink', 'purple', 'red', 'yellow']).optional(),
    collapsed: z.boolean().optional(),
    windowId: z.number().int().optional(),
})

export const TabGroupAddSchema = z.object({
    tabId: tabIdOpt,
    tabIds: z.array(z.number().int().nonnegative()).min(1).optional(),
    groupId: z.number().int().optional(),
})

export const TabGroupRemoveSchema = z.object({
    tabIds: z.array(z.number().int().nonnegative()).min(1),
})

export const TabGroupUpdateSchema = z.object({
    groupId: z.number().int().nonnegative(),
    title: z.string().optional(),
    color: z.enum(['blue', 'cyan', 'green', 'grey', 'orange', 'pink', 'purple', 'red', 'yellow']).optional(),
    collapsed: z.boolean().optional(),
})

export const TabGroupMoveSchema = z.object({
    groupId: z.number().int().nonnegative(),
    index: z.number().int().min(-1),
    windowId: z.number().int().optional(),
})

// ==================== Navigation ====================

export const NavigateSchema = z.object({
    tabId: tabIdOpt,
    url: z.string().min(1),
    waitUntil,
    timeout: z.number().nonnegative().optional(),
    deadline: z.number().nonnegative().optional(),
})

export const GoBackSchema = z
    .object({
        tabId: tabIdOpt,
        waitUntil,
        timeout: z.number().nonnegative().optional(),
        deadline: z.number().nonnegative().optional(),
    })
    .partial()
    .optional()

export const GoForwardSchema = GoBackSchema

export const ReloadSchema = z
    .object({
        tabId: tabIdOpt,
        ignoreCache: z.boolean().optional(),
        waitUntil,
        timeout: z.number().nonnegative().optional(),
        deadline: z.number().nonnegative().optional(),
    })
    .partial()
    .optional()

// ==================== Page content ====================

export const ReadPageSchema = z
    .object({
        tabId: tabIdOpt,
        frameId: frameIdOpt,
        filter: z.enum(['all', 'interactive', 'visible']).optional(),
        depth: z.number().int().nonnegative().optional(),
        maxLength: z.number().int().nonnegative().nullable().optional(),
        refId: refIdOpt,
    })
    .partial()
    .optional()

export const ScreenshotSchema = z
    .object({
        tabId: tabIdOpt,
        frameId: frameIdOpt,
        frameDocumentId: z.string().optional(),
        document: z.object({ root: z.string().min(1), frame: z.string().min(1).optional() }).optional(),
        format: z.enum(['png', 'jpeg', 'webp']).optional(),
        quality: z.number().min(0).max(100).optional(),
        fullPage: z.boolean().optional(),
        scale: z.number().positive().optional(),
        clip: z
            .object({
                x: z.number(),
                y: z.number(),
                width: z.number().positive(),
                height: z.number().positive(),
            })
            .optional(),
    })
    .partial()
    .optional()

export type ScreenshotInput = z.infer<typeof ScreenshotSchema>

// ==================== DOM ops ====================

export const ClickSchema = z.object({
    tabId: tabIdOpt,
    frameId: frameIdOpt,
    refId: refIdReq,
    modifiers: z.number().int().min(0).max(15).optional(),
})

export const ActionableClickSchema = z.object({
    tabId: tabIdOpt,
    frameId: frameIdOpt,
    refId: refIdReq,
    force: z.boolean().optional(),
    modifiers: z.number().int().min(0).max(15).optional(),
})

export const CheckActionabilitySchema = z.object({
    tabId: tabIdOpt,
    frameId: frameIdOpt,
    refId: refIdReq,
})

export const DispatchInputSchema = z.object({
    tabId: tabIdOpt,
    frameId: frameIdOpt,
    refId: refIdReq,
    text: z.string(),
})

export const DragAndDropSchema = z.object({
    tabId: tabIdOpt,
    frameId: frameIdOpt,
    srcRefId: refIdReq,
    dstRefId: refIdReq,
})

export const GetComputedStyleSchema = z.object({
    tabId: tabIdOpt,
    frameId: frameIdOpt,
    refId: refIdReq,
    prop: z.string(),
})

export const TypeSchema = z.object({
    tabId: tabIdOpt,
    frameId: frameIdOpt,
    refId: refIdReq,
    text: z.string(),
    clear: z.boolean().optional(),
})

export const ScrollSchema = z
    .object({
        tabId: tabIdOpt,
        frameId: frameIdOpt,
        x: z.number().optional(),
        y: z.number().optional(),
        refId: refIdOpt,
    })
    .partial()
    .optional()

export const EvaluateSchema = z.object({
    tabId: tabIdOpt,
    frameId: frameIdOpt,
    code: z.string().min(1),
    timeout: z.number().nonnegative().optional(),
})

export const ViewportMetricsSchema = z.object({
    tabId: tabIdOpt,
    frameId: frameIdOpt,
    deadline: z.number().nonnegative().optional(),
    pointerProbe: z
        .object({
            operation: z.enum(['start', 'read', 'stop']),
            id: z.string().min(1).max(100),
            documentId: z.string().optional(),
            since: z.number().optional(),
            position: z.object({ x: z.number(), y: z.number() }).optional(),
        })
        .optional(),
})

export const ChallengeInspectSchema = z.object({
    tabId: tabIdOpt,
    frameId: frameIdOpt,
    deadline: z.number().nonnegative().optional(),
    challengeSelectors: z.array(z.string()),
    deniedSelectors: z.array(z.string()),
    widgetSelectors: z.array(z.string()),
    verifyButtonSelectors: z.array(z.string()),
    frameSelectors: z.array(z.string()),
    titleNeedles: z.array(z.string()),
    textMarkers: z.array(z.string()),
    originResponsePendingTextMarkers: z.array(z.string()),
})

export const FindSchema = z
    .object({
        tabId: tabIdOpt,
        frameId: frameIdOpt,
        selector: z.string().optional(),
        text: z.string().optional(),
        xpath: z.string().optional(),
        semantic: z
            .object({
                role: z.string().optional(),
                name: z.string().optional(),
                label: z.string().optional(),
                exact: z.boolean().optional(),
            })
            .strict()
            .optional(),
        point: z.object({ x: z.number(), y: z.number() }).optional(),
        coordinateSpace: z.enum(['viewport', 'frame']).optional(),
        matchIndex: z.number().int().nonnegative().optional(),
    })
    .partial()
    .optional()

// ==================== Content extract ====================

export const GetTextSchema = z
    .object({
        tabId: tabIdOpt,
        frameId: frameIdOpt,
        selector: z.string().optional(),
        refId: refIdOpt,
    })
    .partial()
    .optional()

export const GetHtmlSchema = z
    .object({
        tabId: tabIdOpt,
        frameId: frameIdOpt,
        selector: z.string().optional(),
        outer: z.boolean().optional(),
        refId: refIdOpt,
    })
    .partial()
    .optional()

export const GetHtmlWithImagesSchema = GetHtmlSchema

export const GetAttributeSchema = z.object({
    tabId: tabIdOpt,
    frameId: frameIdOpt,
    selector: z.string().optional(),
    refId: refIdOpt,
    attribute: z.string().min(1),
})

export const GetMetadataSchema = z
    .object({
        tabId: tabIdOpt,
        frameId: frameIdOpt,
    })
    .partial()
    .optional()

// ==================== Cookies ====================

export const CookiesGetSchema = z
    .object({
        targetId: z.string().optional(),
        storeId: z.string().optional(),
        browserContextId: z.string().optional(),
        partitionKey: z
            .object({ topLevelSite: z.string().optional(), hasCrossSiteAncestor: z.boolean().optional() })
            .strict()
            .optional(),

        url: z.string().optional(),
        name: z.string().optional(),
        domain: z.string().optional(),
        path: z.string().optional(),
        secure: z.boolean().optional(),
        session: z.boolean().optional(),
    })
    .partial()
    .optional()

export const CookiesSetSchema = z.object({
    targetId: z.string().optional(),
    storeId: z.string().optional(),
    browserContextId: z.string().optional(),
    partitionKey: z
        .object({ topLevelSite: z.string().optional(), hasCrossSiteAncestor: z.boolean().optional() })
        .strict()
        .optional(),

    url: z.string().min(1),
    name: z.string().min(1),
    value: z.string().optional(),
    domain: z.string().optional(),
    path: z.string().optional(),
    secure: z.boolean().optional(),
    httpOnly: z.boolean().optional(),
    sameSite: z.enum(['no_restriction', 'lax', 'strict', 'unspecified']).optional(),
    expirationDate: z.number().optional(),
})

export const CookiesDeleteSchema = z.object({
    targetId: z.string().optional(),
    storeId: z.string().optional(),
    browserContextId: z.string().optional(),
    partitionKey: z
        .object({ topLevelSite: z.string().optional(), hasCrossSiteAncestor: z.boolean().optional() })
        .strict()
        .optional(),

    url: z.string().min(1),
    name: z.string().min(1),
})

export const CookiesClearSchema = z
    .object({
        targetId: z.string().optional(),
        storeId: z.string().optional(),
        browserContextId: z.string().optional(),
        partitionKey: z
            .object({ topLevelSite: z.string().optional(), hasCrossSiteAncestor: z.boolean().optional() })
            .strict()
            .optional(),

        url: z.string().optional(),
        domain: z.string().optional(),
        name: z.string().optional(),
    })
    .partial()
    .superRefine((value, ctx) => {
        if (!value.url && !value.domain) {
            ctx.addIssue({
                code: 'custom',
                path: ['url'],
                message: 'cookies action=clear 必须带 url 或 domain 过滤参数',
            })
        }
    })
    .optional()

// ==================== Debugger ====================

export const DebuggerAttachSchema = z
    .object({
        tabId: tabIdOpt,
    })
    .partial()
    .optional()

export const DebuggerDetachSchema = z
    .object({
        tabId: tabIdOpt,
        deadline: z.number().nonnegative().optional(),
    })
    .partial()
    .optional()

export const DebuggerSendSchema = z.object({
    tabId: tabIdOpt,
    method: z.string().min(1),
    params: z.record(z.string(), z.unknown()).optional(),
})

export const KeyboardFocusSchema = z.object({
    tabId: z.number().int().nonnegative(),
    operation: z.enum(['acquire', 'release']),
    id: z.string().min(1),
    frameId: frameIdOpt,
    documentId: z.string().min(1).optional(),
    releaseKeys: z.boolean().optional(),
    deadline: z.number().nonnegative().optional(),
})

// ==================== Input events ====================

export const InputKeySchema = z.object({
    tabId: tabIdOpt,
    keyboardFocusId: z.string().min(1).optional(),
    deadline: z.number().nonnegative().optional(),
    type: z.enum(['keyDown', 'keyUp', 'rawKeyDown', 'char']),
    key: z.string().optional(),
    code: z.string().optional(),
    text: z.string().optional(),
    unmodifiedText: z.string().optional(),
    location: z.number().optional(),
    isKeypad: z.boolean().optional(),
    autoRepeat: z.boolean().optional(),
    windowsVirtualKeyCode: z.number().optional(),
    nativeVirtualKeyCode: z.number().optional(),
    modifiers: z.number().optional(),
    commands: z.array(z.string()).optional(),
})

export const InputMouseSchema = z.object({
    tabId: tabIdOpt,
    frameId: frameIdOpt,
    documentId: z.string().min(1).optional(),
    deadline: z.number().nonnegative().optional(),
    type: z.enum(['mousePressed', 'mouseReleased', 'mouseMoved', 'mouseWheel']),
    x: z.number(),
    y: z.number(),
    button: z.enum(['none', 'left', 'middle', 'right', 'back', 'forward']).optional(),
    clickCount: z.number().int().nonnegative().optional(),
    deltaX: z.number().optional(),
    deltaY: z.number().optional(),
    modifiers: z.number().optional(),
    coordinateSpace: z.literal('frame').optional(),
})

export const InputTouchSchema = z
    .object({
        tabId: tabIdOpt,
        frameId: frameIdOpt,
        documentId: z.string().min(1).optional(),
        type: z.enum(['touchStart', 'touchMove', 'touchEnd', 'touchCancel']),
        touchPoints: z.array(
            z.object({
                x: z.number(),
                y: z.number(),
                radiusX: z.number().optional(),
                radiusY: z.number().optional(),
                force: z.number().optional(),
                id: z.number().optional(),
                rotationAngle: z.number().optional(),
            })
        ),
        modifiers: z.number().optional(),
    })
    .superRefine((value, ctx) => {
        if ((value.type === 'touchStart' || value.type === 'touchMove') && value.touchPoints.length < 1) {
            ctx.addIssue({
                code: 'custom',
                path: ['touchPoints'],
                message: 'Array must contain at least 1 element(s)',
            })
        }
    })

export const InputTypeSchema = z.object({
    tabId: tabIdOpt,
    keyboardFocusId: z.string().min(1).optional(),
    text: z.string(),
    delay: z.number().nonnegative().optional(),
    deadline: z.number().nonnegative().optional(),
})

// ==================== Console / Network ====================

const TabIdOnly = z.object({ tabId: tabIdOpt }).partial().optional()

export const ConsoleEnableSchema = TabIdOnly
export const ConsoleClearSchema = TabIdOnly
export const NetworkEnableSchema = TabIdOnly
export const NetworkClearSchema = TabIdOnly
export const NetworkChallengeStateSchema = TabIdOnly

export const ConsoleGetSchema = z
    .object({
        tabId: tabIdOpt,
        level: z.string().optional(),
        pattern: z.string().optional(),
        clear: z.boolean().optional(),
    })
    .partial()
    .optional()

export const NetworkGetSchema = z
    .object({
        tabId: tabIdOpt,
        urlPattern: z.string().optional(),
        clear: z.boolean().optional(),
    })
    .partial()
    .optional()

// ==================== Stealth ====================

const StealthTargetSchema = z.object({
    tabId: tabIdOpt,
    frameId: frameIdOpt,
    documentId: z.string().min(1).optional(),
    deadline: z.number().nonnegative().optional(),
})

export const StealthClickSchema = StealthTargetSchema.extend({
    x: z.number(),
    y: z.number(),
    button: z.string().optional(),
    clickCount: z.number().int().positive().optional(),
    refId: z.string().optional(),
    modifiers: z.number().int().min(0).max(15).optional(),
})

export const StealthTypeSchema = StealthTargetSchema.extend({
    text: z.string(),
    delay: z.number().nonnegative().optional(),
})

export const StealthKeySchema = StealthTargetSchema.extend({
    key: z.string().min(1),
    type: z.enum(['down', 'up', 'press']).optional(),
    modifiers: z.array(z.string()).optional(),
})

export const StealthMouseSchema = StealthTargetSchema.extend({
    type: z.string(),
    x: z.number(),
    y: z.number(),
    button: z.string().optional(),
    modifiers: z.number().int().min(0).max(15).optional(),
})

export const StealthInjectSchema = StealthTargetSchema.optional()

// ==================== Frame ====================

export const ResolveFrameSchema = z.object({
    tabId: tabIdOpt,
    frame: z.union([
        z.string().min(1),
        z.number().int().nonnegative(),
        z.array(z.union([z.string().min(1), z.number().int().nonnegative()])).min(1),
    ]),
})

export const FrameVisibleClipSchema = z.object({
    tabId: z.number().int().nonnegative(),
    frameId: z.number().int().nonnegative(),
    documentId: z.string().min(1),
    frameContext: z.object({
        rootDocumentId: z.string().min(1),
        path: z
            .array(
                z.object({
                    extensionFrameId: z.number().int().nonnegative(),
                    documentId: z.string().min(1),
                    parentFrameId: z.number().int(),
                    parentDocumentId: z.string().nullable(),
                })
            )
            .min(1),
    }),
    deadline: z.number().nonnegative().optional(),
})

export const GetAllFramesSchema = TabIdOnly

export const PrepareFrameEvaluationSchema = z.object({
    tabId: tabIdOpt,
    frameId: z.number().int().nonnegative(),
    timeout: z.number().nonnegative().optional(),
})

export const EvaluateInFrameSchema = PrepareFrameEvaluationSchema.extend({
    expression: z.string().min(1),
    staleContextRetry: z.enum(['never', 'readOnly']).default('never'),
    preparedContext: z
        .object({
            tabId: z.number().int().nonnegative(),
            frameId: z.number().int().nonnegative(),
            documentId: z.string().min(1),
            parentFrameId: z.number().int(),
            parentDocumentId: z.string().optional(),
            url: z.string(),
            cdpFrameId: z.string().min(1),
            executionContextId: z.number().int(),
            querySessionId: z.string().min(1).optional(),
        })
        .optional(),
})
