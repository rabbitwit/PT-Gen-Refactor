import type {Context, Next} from 'hono'
import type {AppEnv} from '../types'
import {ApiError} from '../lib/errors'
import {RateLimiter, type RateLimitResult} from '../lib/rate-limit'
import {getClientIp} from '../lib/client-ip'
import {SESSION_COOKIE, readCookie, verifySession} from '../lib/session'

/** 常量时间比较，避免通过响应时间差推断 token / Constant-time compare. */
function safeEqual(a: string, b: string): boolean {
    if (a.length !== b.length) return false
    let diff = 0
    for (let index = 0; index < a.length; index++) {
        diff |= a.charCodeAt(index) ^ b.charCodeAt(index)
    }
    return diff === 0
}

function extractBearer(header: string | undefined): string | undefined {
    if (!header) return undefined
    const match = header.match(/^Bearer\s+(.+)$/i)
    return match?.[1]?.trim() || undefined
}

const limiters = new Map<string, RateLimiter>()

function limiter(kind: string, limit: number): RateLimiter {
    const key = `${kind}:${limit}`
    let instance = limiters.get(key)
    if (!instance) {
        instance = new RateLimiter(limit, 60_000)
        limiters.set(key, instance)
    }
    return instance
}

/** 取更严格的限流结果，保证 IP 与会话两层配额同时生效 */
function stricter(a: RateLimitResult, b: RateLimitResult): RateLimitResult {
    if (a.allowed !== b.allowed) return a.allowed ? b : a
    if (a.remaining !== b.remaining) return b.remaining < a.remaining ? b : a
    return b.resetAt >= a.resetAt ? b : a
}

function rateLimitedError(result: RateLimitResult): ApiError {
    const retryAfter = Math.max(1, Math.ceil((result.resetAt - Date.now()) / 1000))
    return new ApiError('RATE_LIMITED', `请求过于频繁，请 ${retryAfter} 秒后重试`, {
        retryable: true,
        retryAfterSeconds: retryAfter,
        details: {limit: result.limit},
    })
}

/** 会话维度限流：鉴权成功后追加，与已执行的 IP 维度取更严格结果 */
function enforceSessionRateLimit(c: Context<AppEnv>, sid: string): void {
    const limit = c.get('config').rateLimitMax
    if (limit <= 0) return

    const sessionResult = limiter('session', limit).check(sid)
    const current = c.get('rateLimit')
    const result = current ? stricter(current, sessionResult) : sessionResult
    c.set('rateLimit', result)

    if (!result.allowed) throw rateLimitedError(result)
}

/**
 * API 鉴权。
 *
 * 支持两种身份：
 * 1. 外部 API 客户端：`Authorization: Bearer <API_TOKEN>` / `X-API-Key`
 * 2. 浏览器 UI：由 `/api/auth/session` 换取的 HttpOnly 会话 Cookie
 *
 * 不再接受前端内置 `VITE_AUTH_SECRET` 的 HMAC 签名：任何下发到浏览器的长期密钥
 * 都可以被提取，无法作为防滥用边界。
 */
export async function authMiddleware(c: Context<AppEnv>, next: Next) {
    const config = c.get('config')
    const token = config.apiToken?.trim()
    const secret = config.authSecret?.trim()

    // 未配置任何鉴权 → 保持公开（仅建议本地开发使用）
    if (!token && !secret) {
        await next()
        return
    }

    // 会话端点自身必须公开，否则无法换取 Cookie
    if (c.req.path.startsWith('/api/auth/')) {
        await next()
        return
    }

    const provided =
        extractBearer(c.req.header('authorization')) ??
        c.req.header('x-api-key')?.trim()

    if (token && provided && safeEqual(provided, token)) {
        await next()
        return
    }

    if (secret) {
        const sessionToken = readCookie(c.req.header('cookie'), SESSION_COOKIE)
        const session = await verifySession(secret, sessionToken)
        if (session) {
            c.set('session', session)
            enforceSessionRateLimit(c, session.sid)
            await next()
            return
        }
    }

    throw ApiError.unauthorized('需要 API Token 或有效 UI 会话')
}

/**
 * 基于可信客户端 IP 的固定窗口限流。
 *
 * 必须注册在鉴权之前：未认证请求同样消耗 IP 配额，避免攻击者用错误 Token
 * 绕过限流暴力尝试。UI 会话维度在鉴权成功后由 `authMiddleware` 追加。
 *
 * Cloudflare Workers 使用 `CF-Connecting-IP`；Node / Bun 默认使用 socket 地址，
 * 仅显式开启 `TRUST_PROXY`（Vercel 默认开启）时读取代理头。
 * 多实例部署仍需叠加平台侧的分布式限流。
 */
export async function rateLimitMiddleware(c: Context<AppEnv>, next: Next) {
    const config = c.get('config')
    const limit = config.rateLimitMax

    if (limit <= 0) {
        await next()
        return
    }

    const ip = getClientIp(c)
    const ipResult = limiter('ip', limit).check(ip)
    const current = c.get('rateLimit')
    const result = current ? stricter(current, ipResult) : ipResult
    c.set('rateLimit', result)

    if (!result.allowed) throw rateLimitedError(result)

    await next()
}
