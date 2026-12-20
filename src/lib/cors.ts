/**
 * CORS 白名单与响应头工具。
 *
 * 默认只允许同源请求；需要跨源访问时通过 `CORS_ORIGINS` 显式配置。
 * 不允许任意 Origin 反射，更不会对未知 Origin 返回 `Access-Control-Allow-Credentials`。
 */

export const CORS_ALLOWED_METHODS = 'GET, HEAD, OPTIONS'
export const CORS_ALLOWED_HEADERS = 'Authorization, Content-Type, X-Request-Id, X-API-Key'
export const CORS_EXPOSED_HEADERS =
    'X-Request-Id, X-API-Version, X-Data-Source, X-Business-Code, X-Cache, X-RateLimit-Limit, X-RateLimit-Remaining, X-RateLimit-Reset, X-Response-Time, Retry-After'

/** 把单个配置项规范化为 `scheme://host[:port]`；不合法返回 null */
export function normalizeCorsOrigin(raw: string): string | null {
    const value = raw.trim()
    if (!value) return null
    try {
        const url = new URL(value)
        if (url.protocol !== 'http:' && url.protocol !== 'https:') return null
        if (url.username || url.password || url.search || url.hash) return null
        if (url.pathname !== '/' && url.pathname !== '') return null
        return url.origin
    } catch {
        return null
    }
}

/** 解析 `CORS_ORIGINS`：逗号、分号、空白分隔，去重并忽略非法值 */
export function parseCorsOrigins(raw?: string): string[] {
    if (!raw) return []
    const seen = new Set<string>()
    const origins: string[] = []
    for (const part of raw.split(/[\s,;]+/)) {
        const origin = normalizeCorsOrigin(part)
        if (!origin || seen.has(origin)) continue
        seen.add(origin)
        origins.push(origin)
    }
    return origins
}

/**
 * 判断请求 Origin 是否允许跨源访问。
 *
 * - 缺失、`null` 或格式非法（带路径、userinfo 等）一律拒绝
 * - 同源请求允许
 * - 其它 Origin 必须在 `CORS_ORIGINS` 白名单中
 */
export function resolveCorsOrigin(
    originHeader: string | null | undefined,
    requestUrl: string,
    allowedOrigins: readonly string[],
): string | null {
    if (!originHeader) return null
    const raw = originHeader.trim()
    if (!raw || raw.toLowerCase() === 'null') return null

    let origin: string
    try {
        const url = new URL(raw)
        if (url.protocol !== 'http:' && url.protocol !== 'https:') return null
        // Origin 头只能是 scheme://host[:port]，拒绝携带路径 / query / fragment 的值
        if (url.origin.toLowerCase() !== raw.toLowerCase()) return null
        origin = url.origin
    } catch {
        return null
    }

    if (allowedOrigins.some((item) => item.toLowerCase() === origin.toLowerCase())) return origin

    try {
        if (new URL(requestUrl).origin.toLowerCase() === origin.toLowerCase()) return origin
    } catch {
        /* ignore */
    }

    return null
}

/** 写入（或清除）响应上的 CORS 头；`origin` 必须已经过 `resolveCorsOrigin` 校验 */
export function applyCorsHeaders(headers: Headers, origin: string | null): void {
    if (!origin) {
        headers.delete('Access-Control-Allow-Origin')
        headers.delete('Access-Control-Allow-Credentials')
        headers.delete('Access-Control-Expose-Headers')
        return
    }
    headers.set('Access-Control-Allow-Origin', origin)
    headers.set('Access-Control-Allow-Credentials', 'true')
    headers.set('Access-Control-Expose-Headers', CORS_EXPOSED_HEADERS)
}

/** 确保响应带 `Vary: Origin`，避免 CDN 把某个 Origin 的 CORS 结果复用给其它 Origin */
export function ensureVaryOrigin(headers: Headers): void {
    const vary = headers.get('Vary')
    if (!vary) {
        headers.set('Vary', 'Origin')
        return
    }
    if (vary.split(',').some((item) => item.trim().toLowerCase() === 'origin')) return
    headers.set('Vary', `${vary}, Origin`)
}
