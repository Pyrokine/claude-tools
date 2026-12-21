import { crc32, deflateSync, inflateSync } from 'zlib'
import type { ScreenshotDocument } from '../core/browser-driver.js'
import { StructuredToolError } from '../core/errors.js'

export const MAX_COMPARE_PNG_BYTES = 25 * 1024 * 1024
export const MAX_COMPARE_PIXELS = 12_000_000
export const MAX_SCREENSHOT_DIMENSION = 16384
export const MAX_SCREENSHOT_ESTIMATED_BYTES = 48 * 1024 * 1024

export function assertScreenshotBudget(
    width: number,
    height: number,
    scale = 1,
    stage: 'preflight' | 'output' = 'preflight'
): void {
    const scaledWidth = Math.ceil(width * scale)
    const scaledHeight = Math.ceil(height * scale)
    if (
        !Number.isFinite(scaledWidth) ||
        !Number.isFinite(scaledHeight) ||
        scaledWidth <= 0 ||
        scaledHeight <= 0 ||
        scaledWidth > MAX_SCREENSHOT_DIMENSION ||
        scaledHeight > MAX_SCREENSHOT_DIMENSION ||
        scaledWidth * scaledHeight > MAX_COMPARE_PIXELS ||
        scaledWidth * scaledHeight * 4 > MAX_SCREENSHOT_ESTIMATED_BYTES
    ) {
        throw new StructuredToolError(
            'SCREENSHOT_BUDGET_EXCEEDED',
            `screenshot 尺寸 ${scaledWidth}x${scaledHeight} 超出预算（单边 ${MAX_SCREENSHOT_DIMENSION}、` +
                `像素 ${MAX_COMPARE_PIXELS}、预计 RGBA ${MAX_SCREENSHOT_ESTIMATED_BYTES} 字节），请用 clip 或 scale 缩小截图`,
            '使用 clip 或降低 scale 后重新截图',
            {
                width: scaledWidth,
                height: scaledHeight,
                maxDimension: MAX_SCREENSHOT_DIMENSION,
                maxPixels: MAX_COMPARE_PIXELS,
                maxEstimatedBytes: MAX_SCREENSHOT_ESTIMATED_BYTES,
                ...(stage === 'output'
                    ? { actionExecuted: true, actionStatus: 'completed', failureStage: 'output' }
                    : { actionExecuted: false, actionStatus: 'not_started' }),
            }
        )
    }
}

export function screenshotDocumentChanged(): StructuredToolError {
    return new StructuredToolError(
        'SCREENSHOT_DOCUMENT_CHANGED',
        '截图文档已变化，未返回图像',
        '重新读取页面和目标位置后再截图',
        { retryable: false }
    )
}

export function assertScreenshotDocument(expected: ScreenshotDocument, current: ScreenshotDocument): void {
    if (current.root !== expected.root || current.frame !== expected.frame) {
        throw screenshotDocumentChanged()
    }
}

export function assertScreenshotBase64Budget(data: string): void {
    if (Buffer.byteLength(data, 'base64') > MAX_COMPARE_PNG_BYTES) {
        throw new StructuredToolError(
            'SCREENSHOT_BUDGET_EXCEEDED',
            `screenshot 数据超过 ${MAX_COMPARE_PNG_BYTES} 字节，请用 clip 或 scale 缩小截图`,
            '使用 clip 或降低 scale 后重新截图',
            { maxEncodedBytes: MAX_COMPARE_PNG_BYTES, failureStage: 'output' }
        )
    }
}

export function assertPngFileBudget(size: number): void {
    if (size > MAX_COMPARE_PNG_BYTES) {
        throw new Error(`baseline PNG 超过 ${MAX_COMPARE_PNG_BYTES} 字节，请用 clip 或 scale 重新生成较小的基准图`)
    }
}

interface DecodedPng {
    width: number
    height: number
    rgba: Buffer
}

export interface PngComparison {
    pixelDiffRatio: number
    differentPixels: number
    totalPixels: number
    width: number
    height: number
    diffPng: Buffer
}

export function comparePngImages(before: Buffer, after: Buffer): PngComparison {
    assertPngCompareWithinLimits(before, 'baseline')
    assertPngCompareWithinLimits(after, 'screenshot')
    const a = decodePng(before)
    const b = decodePng(after)
    const width = Math.max(a.width, b.width)
    const height = Math.max(a.height, b.height)
    const totalPixels = width * height
    if (totalPixels > MAX_COMPARE_PIXELS) {
        throw new Error(`对比结果像素数 ${totalPixels} 超过 ${MAX_COMPARE_PIXELS}，请使用 clip 或 scale 缩小截图`)
    }
    const diff = Buffer.alloc(width * height * 4)
    let differentPixels = 0

    for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
            const out = (y * width + x) * 4
            const ai = x < a.width && y < a.height ? (y * a.width + x) * 4 : -1
            const bi = x < b.width && y < b.height ? (y * b.width + x) * 4 : -1
            const same =
                ai >= 0 &&
                bi >= 0 &&
                a.rgba[ai] === b.rgba[bi] &&
                a.rgba[ai + 1] === b.rgba[bi + 1] &&
                a.rgba[ai + 2] === b.rgba[bi + 2] &&
                a.rgba[ai + 3] === b.rgba[bi + 3]
            if (same) {
                diff[out] = bi >= 0 ? b.rgba[bi] : 255
                diff[out + 1] = bi >= 0 ? b.rgba[bi + 1] : 255
                diff[out + 2] = bi >= 0 ? b.rgba[bi + 2] : 255
                diff[out + 3] = 80
            } else {
                differentPixels++
                diff[out] = 255
                diff[out + 1] = 0
                diff[out + 2] = 0
                diff[out + 3] = 255
            }
        }
    }

    return {
        pixelDiffRatio: totalPixels === 0 ? 0 : differentPixels / totalPixels,
        differentPixels,
        totalPixels,
        width,
        height,
        diffPng: encodePng(width, height, diff),
    }
}

export function readPngHeader(buffer: Buffer): { width: number; height: number } {
    const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
    if (!buffer.subarray(0, 8).equals(signature)) {
        throw new Error('screenshot compare 需要 PNG 文件')
    }
    if (buffer.length < 33 || buffer.readUInt32BE(8) !== 13 || buffer.toString('latin1', 12, 16) !== 'IHDR') {
        throw new Error('screenshot compare 需要有效 PNG IHDR')
    }
    const width = buffer.readUInt32BE(16)
    const height = buffer.readUInt32BE(20)
    if (width === 0 || height === 0) {
        throw new Error('screenshot compare PNG 尺寸必须大于 0')
    }
    return { width, height }
}

export function decodeScreenshot(data: unknown, format: string): { buffer: Buffer; width: number; height: number } {
    const encoded = typeof data === 'string' ? data : ''
    assertScreenshotBase64Budget(encoded)
    const buffer = Buffer.from(encoded, 'base64')
    const dimensions =
        buffer.length === Buffer.byteLength(encoded, 'base64') ? readImageDimensions(buffer, format) : undefined
    if (!dimensions) {
        throw new StructuredToolError(
            'SCREENSHOT_DIMENSIONS_UNAVAILABLE',
            '截图已采集，但图像结构不完整或无法读取实际尺寸，未返回或保存图像',
            '确认浏览器支持所选截图格式后重新截图',
            { actionExecuted: true, actionStatus: 'completed', failureStage: 'output' }
        )
    }
    assertScreenshotBudget(dimensions.width, dimensions.height, 1, 'output')
    return { buffer, ...dimensions }
}

function readImageDimensions(buffer: Buffer, format: string): { width: number; height: number } | undefined {
    try {
        if (format === 'png') {
            return readPngStructure(buffer)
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
    const end = buffer.length - 2
    if (end < 2 || buffer.readUInt16BE(0) !== 0xffd8 || buffer.readUInt16BE(end) !== 0xffd9) {
        return undefined
    }
    let dimensions: { width: number; height: number } | undefined
    let offset = 2
    while (offset + 4 <= end && buffer[offset] === 0xff) {
        while (buffer[offset] === 0xff) {
            offset++
        }
        const marker = buffer[offset++]
        const length = buffer.readUInt16BE(offset)
        if (length < 2 || offset + length > end || marker === 0xd9) {
            return undefined
        }
        // SOF 给出尺寸，SOS 之后还必须有扫描数据
        if (marker === 0xda) {
            return length >= 8 && length === 6 + 2 * buffer[offset + 2] && offset + length < end
                ? dimensions
                : undefined
        }
        if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
            if (length < 11 || length !== 8 + 3 * buffer[offset + 7]) {
                return undefined
            }
            dimensions = { height: buffer.readUInt16BE(offset + 3), width: buffer.readUInt16BE(offset + 5) }
        }
        offset += length
    }
    return undefined
}

function readWebpDimensions(buffer: Buffer): { width: number; height: number } | undefined {
    if (
        buffer.length < 12 ||
        buffer.toString('latin1', 0, 4) !== 'RIFF' ||
        buffer.readUInt32LE(4) !== buffer.length - 8 ||
        buffer.toString('latin1', 8, 12) !== 'WEBP'
    ) {
        return undefined
    }
    let canvas: { width: number; height: number } | undefined
    let image: { width: number; height: number } | undefined
    let offset = 12
    while (offset + 8 <= buffer.length) {
        const type = buffer.toString('latin1', offset, offset + 4)
        const size = buffer.readUInt32LE(offset + 4)
        const data = offset + 8
        offset = data + size + (size % 2)
        if (offset > buffer.length) {
            return undefined
        }
        if (type === 'VP8X') {
            if (size !== 10 || canvas || image) {
                return undefined
            }
            canvas = { width: 1 + buffer.readUIntLE(data + 4, 3), height: 1 + buffer.readUIntLE(data + 7, 3) }
        } else if (type === 'VP8L') {
            if (image || size <= 5 || buffer[data] !== 0x2f) {
                return undefined
            }
            const bits = buffer.readUInt32LE(data + 1)
            image = { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 }
        } else if (type === 'VP8 ') {
            if (image || size <= 10 || buffer.readUIntBE(data + 3, 3) !== 0x9d012a) {
                return undefined
            }
            image = { width: buffer.readUInt16LE(data + 6) & 0x3fff, height: buffer.readUInt16LE(data + 8) & 0x3fff }
        }
    }
    if (canvas && (canvas.width !== image?.width || canvas.height !== image.height)) {
        return undefined
    }
    return offset === buffer.length ? image : undefined
}

function assertPngCompareWithinLimits(buffer: Buffer, label: string): void {
    if (buffer.length > MAX_COMPARE_PNG_BYTES) {
        throw new Error(`${label} PNG 超过 ${MAX_COMPARE_PNG_BYTES} 字节，请使用 clip 或 scale 缩小截图`)
    }
    const header = readPngHeader(buffer)
    assertScreenshotBudget(header.width, header.height)
}

function readPngStructure(buffer: Buffer, idat?: Buffer[]): { width: number; height: number } {
    const header = readPngHeader(buffer)
    let imageBytes = 0
    let offset = 8
    while (offset + 12 <= buffer.length) {
        const length = buffer.readUInt32BE(offset)
        const type = buffer.toString('latin1', offset + 4, offset + 8)
        const chunkEnd = offset + 12 + length
        if (chunkEnd > buffer.length) {
            throw new Error('screenshot compare PNG chunk 数据不完整')
        }
        if (crc32(buffer.subarray(offset + 4, chunkEnd - 4)) !== buffer.readUInt32BE(chunkEnd - 4)) {
            throw new Error('screenshot compare PNG chunk 校验失败')
        }
        if (type === 'IHDR' && offset !== 8) {
            throw new Error('screenshot compare PNG 只能包含一个首块 IHDR')
        }
        if (type === 'IDAT' && length > 0) {
            imageBytes += length
            idat?.push(buffer.subarray(offset + 8, chunkEnd - 4))
        }
        if (type === 'IEND') {
            if (length !== 0 || !imageBytes) {
                throw new Error('screenshot compare PNG 缺少图像数据或 IEND chunk 无效')
            }
            if (chunkEnd !== buffer.length) {
                throw new Error('screenshot compare PNG IEND 必须是最后一个 chunk')
            }
            return header
        }
        offset = chunkEnd
    }
    throw new Error('screenshot compare PNG 缺少必要 chunk')
}

function decodePng(buffer: Buffer): DecodedPng {
    const idat: Buffer[] = []
    const header = readPngStructure(buffer, idat)
    const bitDepth = buffer[24]
    const colorType = buffer[25]
    const interlace = buffer[28]
    if (bitDepth !== 8 || interlace !== 0 || (colorType !== 2 && colorType !== 6)) {
        throw new Error('screenshot compare 仅支持 8-bit non-interlaced RGB/RGBA PNG')
    }
    const pixels = header.width * header.height
    if (pixels > MAX_COMPARE_PIXELS) {
        throw new Error(`screenshot compare PNG 像素数 ${pixels} 超过 ${MAX_COMPARE_PIXELS}`)
    }
    const bytesPerPixel = colorType === 6 ? 4 : 3
    const stride = header.width * bytesPerPixel
    const expectedRawLength = (stride + 1) * header.height
    const raw = inflateSync(Buffer.concat(idat), { maxOutputLength: expectedRawLength })
    if (raw.length !== expectedRawLength) {
        throw new Error(
            `screenshot compare PNG scanline 数据长度无效: expected ${expectedRawLength}, got ${raw.length}`
        )
    }
    const rgba = Buffer.alloc(pixels * 4)
    let input = 0
    let prev = Buffer.alloc(stride)
    for (let y = 0; y < header.height; y++) {
        const filter = raw[input++]
        const row = Buffer.from(raw.subarray(input, input + stride))
        input += stride
        unfilterRow(row, prev, bytesPerPixel, filter)
        for (let x = 0; x < header.width; x++) {
            const src = x * bytesPerPixel
            const dst = (y * header.width + x) * 4
            rgba[dst] = row[src]
            rgba[dst + 1] = row[src + 1]
            rgba[dst + 2] = row[src + 2]
            rgba[dst + 3] = bytesPerPixel === 4 ? row[src + 3] : 255
        }
        prev = row
    }
    return { width: header.width, height: header.height, rgba }
}

function unfilterRow(row: Buffer, prev: Buffer, bpp: number, filter: number): void {
    for (let i = 0; i < row.length; i++) {
        const left = i >= bpp ? row[i - bpp] : 0
        const up = prev[i] ?? 0
        const upLeft = i >= bpp ? prev[i - bpp] : 0
        if (filter === 1) {
            row[i] = (row[i] + left) & 0xff
        } else if (filter === 2) {
            row[i] = (row[i] + up) & 0xff
        } else if (filter === 3) {
            row[i] = (row[i] + Math.floor((left + up) / 2)) & 0xff
        } else if (filter === 4) {
            row[i] = (row[i] + paeth(left, up, upLeft)) & 0xff
        } else if (filter !== 0) {
            throw new Error(`Unsupported PNG filter: ${filter}`)
        }
    }
}

function paeth(a: number, b: number, c: number): number {
    const p = a + b - c
    const pa = Math.abs(p - a)
    const pb = Math.abs(p - b)
    const pc = Math.abs(p - c)
    if (pa <= pb && pa <= pc) {
        return a
    }
    return pb <= pc ? b : c
}

function encodePng(width: number, height: number, rgba: Buffer): Buffer {
    const stride = width * 4
    const raw = Buffer.alloc((stride + 1) * height)
    for (let y = 0; y < height; y++) {
        raw[y * (stride + 1)] = 0
        rgba.copy(raw, y * (stride + 1) + 1, y * stride, y * stride + stride)
    }
    const ihdr = Buffer.alloc(13)
    ihdr.writeUInt32BE(width, 0)
    ihdr.writeUInt32BE(height, 4)
    ihdr[8] = 8
    ihdr[9] = 6
    return Buffer.concat([
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
        pngChunk('IHDR', ihdr),
        pngChunk('IDAT', deflateSync(raw)),
        pngChunk('IEND', Buffer.alloc(0)),
    ])
}

function pngChunk(type: string, data: Buffer): Buffer {
    const name = Buffer.from(type, 'ascii')
    const length = Buffer.alloc(4)
    length.writeUInt32BE(data.length)
    const crc = Buffer.alloc(4)
    crc.writeUInt32BE(crc32(Buffer.concat([name, data])))
    return Buffer.concat([length, name, data, crc])
}
