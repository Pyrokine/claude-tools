const REDACTED_VALUE = '[REDACTED]'

// noinspection LongLine — 拆分该完整匹配正则会降低参数名审查的可读性
const SENSITIVE_QUERY_PARAMETER =
    /^(?:access[_-]?token|api[_-]?key|apikey|auth|authorization|code|credential|id[_-]?token|jwt|key|password|passwd|proxy[_-]?authorization|refresh[_-]?token|secret|sig|signature|ticket|token|x-amz-credential|x-amz-security-token|x-amz-signature|x-goog-credential|x-goog-signature)$/i

export function sanitizeUrlsInText(text: string): string {
    return text.replace(/\b(?:https?|wss?):\/\/[^\s<>"'`]+/gi, (url) => sanitizeUrl(url).url)
}

export interface SanitizedUrl {
    url: string
    urlRedacted?: true
    urlOriginalLength?: number
    redactedQueryParameters?: string[]
}

function decodeQueryParameterName(value: string): string {
    try {
        return decodeURIComponent(value.replace(/\+/g, ' '))
    } catch {
        return value
    }
}

export function sanitizeUrl(rawUrl: string): SanitizedUrl {
    let url = rawUrl.replace(/^(?<scheme>(?:https?|wss?):\/\/)[^\s/?#]*@/i, `$<scheme>${REDACTED_VALUE}@`)
    const queryIndex = url.indexOf('?')
    const redactedNames: string[] = []
    if (queryIndex >= 0) {
        const fragmentIndex = url.indexOf('#', queryIndex)
        const queryEnd = fragmentIndex >= 0 ? fragmentIndex : url.length
        const sanitizedQuery = url
            .slice(queryIndex + 1, queryEnd)
            .split('&')
            .map((part) => {
                const separatorIndex = part.indexOf('=')
                const encodedName = separatorIndex >= 0 ? part.slice(0, separatorIndex) : part
                const name = decodeQueryParameterName(encodedName)
                if (!SENSITIVE_QUERY_PARAMETER.test(name)) {
                    return part
                }
                if (!redactedNames.includes(name)) {
                    redactedNames.push(name)
                }
                return `${encodedName}=${REDACTED_VALUE}`
            })
            .join('&')
        url = `${url.slice(0, queryIndex + 1)}${sanitizedQuery}${url.slice(queryEnd)}`
    }

    if (url === rawUrl && redactedNames.length === 0) {
        return { url }
    }

    return {
        url,
        urlRedacted: true,
        urlOriginalLength: rawUrl.length,
        redactedQueryParameters: redactedNames,
    }
}

export function sanitizeUrlRecord<T extends { url?: string; urlRedacted?: true }>(
    record: T
): T & Omit<SanitizedUrl, 'url'> {
    let result = record
    if (typeof record.url === 'string' && !record.urlRedacted) {
        const sanitized = sanitizeUrl(record.url)
        if (sanitized.urlRedacted) {
            result = { ...record, ...sanitized }
        }
    }
    for (const field of ['text', 'errorText']) {
        const value = (result as Record<string, unknown>)[field]
        if (typeof value === 'string') {
            const text = sanitizeUrlsInText(value)
            if (text !== value) {
                result = { ...result, [field]: text }
            }
        }
    }
    return result
}

export function sanitizeUrlRecords<T extends { url?: string }>(records: T[]): Array<T & Omit<SanitizedUrl, 'url'>> {
    return records.map(sanitizeUrlRecord)
}

export function sanitizePageUrls<T>(value: T): T {
    if (Array.isArray(value)) {
        return value.map(sanitizePageUrls) as T
    }
    if (!value || typeof value !== 'object') {
        return value
    }
    const record = value as Record<string, unknown> & { url?: string; urlRedacted?: true }
    const result: Record<string, unknown> = { ...sanitizeUrlRecord(record) }
    if (typeof result.favIconUrl === 'string' && /^data:/i.test(result.favIconUrl)) {
        delete result.favIconUrl
        result.favIconInline = true
    }
    for (const field of ['pendingUrl', 'favIconUrl', 'currentUrl', 'expectedUrl', 'actualUrl']) {
        const url = result[field]
        if (typeof url === 'string' && !result[`${field}Redacted`]) {
            const sanitized = sanitizeUrl(url)
            if (sanitized.urlRedacted) {
                result[field] = sanitized.url
                result[`${field}Redacted`] = true
                result[`${field}OriginalLength`] = sanitized.urlOriginalLength
                result[`${field}RedactedQueryParameters`] = sanitized.redactedQueryParameters
            }
        }
    }
    for (const field of [
        'message',
        'error',
        'errorMessage',
        'originalOutputError',
        'diagnosticsError',
        'unavailableReason',
    ]) {
        if (typeof result[field] === 'string') {
            result[field] = sanitizeUrlsInText(result[field])
        }
    }
    // 只遍历页面与窗口响应字段，保留正文、元标签和用户脚本结果
    for (const field of [
        'target',
        'tabs',
        'before',
        'after',
        'tabsBefore',
        'tabsAfter',
        'frames',
        'frameContext',
        'unavailableFrames',
    ]) {
        if (Object.hasOwn(result, field)) {
            result[field] = sanitizePageUrls(result[field])
        }
    }
    return result as T
}
