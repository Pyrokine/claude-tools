import { ExpectedOperationError } from '../types/expected-errors'

const MAX_DIMENSION = 16384
const MAX_PIXELS = 12_000_000
const MAX_ESTIMATED_BYTES = 48 * 1024 * 1024
const MAX_ENCODED_BYTES = 25 * 1024 * 1024

export function maxPngTileHeight(width: number): number {
    // Reserve space for PNG framing and deflate overhead above the RGBA scanlines and filter bytes.
    return Math.floor((MAX_ENCODED_BYTES - 1024 * 1024) / (4 * width + 1))
}

export function assertScreenshotBudget(width: number, height: number, scale = 1): void {
    const w = Math.ceil(width * scale)
    const h = Math.ceil(height * scale)
    if (
        !Number.isFinite(w) ||
        !Number.isFinite(h) ||
        w <= 0 ||
        h <= 0 ||
        w > MAX_DIMENSION ||
        h > MAX_DIMENSION ||
        w * h > MAX_PIXELS ||
        w * h * 4 > MAX_ESTIMATED_BYTES
    ) {
        throw new ExpectedOperationError(
            JSON.stringify({
                error: {
                    code: 'SCREENSHOT_BUDGET_EXCEEDED',
                    message: `screenshot 尺寸 ${w}x${h} 超出预算，请用 clip 或 scale 缩小截图`,
                    context: {
                        width: w,
                        height: h,
                        maxDimension: MAX_DIMENSION,
                        maxPixels: MAX_PIXELS,
                        maxEstimatedBytes: MAX_ESTIMATED_BYTES,
                        actionExecuted: false,
                        actionStatus: 'not_started',
                    },
                },
            }),
            false
        )
    }
}

export function assertScreenshotBase64Budget(data: string): void {
    const padding = data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0
    assertScreenshotEncodedBudget(Math.floor((data.length * 3) / 4) - padding)
}

export function assertScreenshotEncodedBudget(size: number): void {
    if (size > MAX_ENCODED_BYTES) {
        throw new ExpectedOperationError(
            JSON.stringify({
                error: {
                    code: 'SCREENSHOT_BUDGET_EXCEEDED',
                    message: `screenshot 数据超过 ${MAX_ENCODED_BYTES} 字节，请用 clip 或 scale 缩小截图`,
                    context: { maxEncodedBytes: MAX_ENCODED_BYTES, failureStage: 'output' },
                },
            })
        )
    }
}
