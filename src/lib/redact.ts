/**
 * URL 与错误信息脱敏。
 *
 * 对外错误响应、日志与 details 中不应出现完整查询串：上游常把 API Key、
 * Token 放在 `?api_key=` / `?token=` 等参数里（例如 TMDb v3）。
 */

const URL_PATTERN = /https?:\/\/[^\s"'<>，。；：！？）】》]+/gi
const SENSITIVE_QUERY_PARAM =
    /([?&](?:api[_-]?key|apikey|key|token|access[_-]?token|refresh[_-]?token|auth|authorization|secret|client[_-]?secret|signature|sig|password|passwd|cookie)=)[^&#\s"'<>]*/gi

/**
 * 把 URL 收敛为 origin + pathname，去掉 userinfo、查询串与 fragment。
 *
 * 查询串整体丢弃而不是逐个替换，避免遗漏未知的敏感参数名。
 */
export function redactUrl(raw: string): string {
    const value = raw.trim()
    if (!value) return ''
    try {
        const url = new URL(value)
        url.username = ''
        url.password = ''
        url.search = ''
        url.hash = ''
        return url.toString()
    } catch {
        return value.split(/[?#]/, 1)[0]
    }
}

/** 脱敏一段文本中的 URL 与残留的敏感查询参数 */
export function redactText(text: string): string {
    if (!text) return ''
    return text
        .replace(URL_PATTERN, (match) => redactUrl(match))
        .replace(SENSITIVE_QUERY_PARAM, '$1[REDACTED]')
}

/** 递归脱敏 details 等 JSON 值；限制深度并处理循环引用 */
export function redactUnknown(value: unknown, depth = 0, seen = new WeakSet<object>()): unknown {
    if (typeof value === 'string') return redactText(value)
    if (value === null || typeof value !== 'object') return value
    if (depth >= 8) return '[TRUNCATED]'
    if (seen.has(value)) return '[Circular]'

    seen.add(value)
    if (Array.isArray(value)) {
        return value.map((item) => redactUnknown(item, depth + 1, seen))
    }

    const result: Record<string, unknown> = {}
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
        result[key] = redactUnknown(item, depth + 1, seen)
    }
    return result
}

/**
 * 把未知异常转为可安全写入日志的文本。
 *
 * 直接记录 `error` 对象可能让堆栈、`cause` 链或自定义属性里的上游 URL
 * 查询凭据原样进入日志；这里统一转成脱敏后的字符串。
 */
export function redactError(
    error: unknown,
    depth = 0,
    seen = new WeakSet<object>(),
): string {
    if (depth >= 5) return '[TRUNCATED]'
    if (typeof error === 'string') return redactText(error)
    if (!(error instanceof Error)) {
        if (error && typeof error === 'object') {
            if (seen.has(error)) return '[Circular]'
            seen.add(error)
            try {
                return redactText(JSON.stringify(redactUnknown(error, 0, seen)) ?? String(error))
            } catch {
                return redactText(String(error))
            }
        }
        return redactText(String(error))
    }
    if (seen.has(error)) return '[Circular]'
    seen.add(error)

    const lines: string[] = [redactText(error.stack || `${error.name}: ${error.message}`)]
    const extra: Record<string, unknown> = {}
    for (const [key, value] of Object.entries(error as unknown as Record<string, unknown>)) {
        if (key === 'cause') continue
        extra[key] = value
    }
    if (Object.keys(extra).length > 0) {
        lines.push(`properties: ${redactText(JSON.stringify(redactUnknown(extra, 0, seen)))}`)
    }
    const cause = (error as Error & {cause?: unknown}).cause
    if (cause !== undefined) {
        lines.push(`Caused by: ${redactError(cause, depth + 1, seen)}`)
    }
    return lines.join('\n')
}
