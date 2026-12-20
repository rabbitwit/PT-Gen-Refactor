import type {Context, Next} from 'hono'
import type {AppEnv} from '../types'
import {resolveConfig} from '../config'
import {applyCorsHeaders, ensureVaryOrigin, resolveCorsOrigin} from '../lib/cors'
import {corsPreflightHeaders} from '../lib/response'

/** 生成请求 ID：优先复用上游透传的，便于跨服务追踪 */
function newRequestId(): string {
    const cryptoRef = globalThis.crypto
    if (cryptoRef?.randomUUID) return cryptoRef.randomUUID()
    return `req_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`
}

/**
 * 注入请求上下文：配置、请求 ID、起始时间、CORS 放行。
 *
 * CORS 默认仅允许同源；跨源部署必须通过 `CORS_ORIGINS` 显式配置白名单。
 * 只有通过校验的 Origin 才会收到 `Access-Control-Allow-Origin` 与
 * `Access-Control-Allow-Credentials`，避免任意站点带凭据读取响应。
 */
export async function contextMiddleware(c: Context<AppEnv>, next: Next) {
    const config = resolveConfig(c.env)
    c.set('config', config)
    c.set('requestId', c.req.header('x-request-id')?.trim() || newRequestId())
    c.set('startedAt', Date.now())

    const origin = resolveCorsOrigin(c.req.header('origin'), c.req.url, config.corsOrigins)
    c.set('corsOrigin', origin)

    if (c.req.method === 'OPTIONS') {
        return new Response(null, {status: 204, headers: corsPreflightHeaders(origin)})
    }

    await next()

    // 统一收口：即使下游误传了原始 Origin，也不允许反射到最终响应
    if (c.res) {
        applyCorsHeaders(c.res.headers, origin)
        ensureVaryOrigin(c.res.headers)
    }
}
