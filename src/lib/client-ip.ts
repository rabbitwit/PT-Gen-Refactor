import type {Context} from 'hono'
import type {AppEnv} from '../types'

const MAX_FORWARDED_HEADER_LENGTH = 1024
const IPV4_PATTERN = /^(?:\d{1,3}\.){3}\d{1,3}$/
const IPV6_PATTERN = /^[0-9a-fA-F:.]+$/

function isValidIpv4(value: string): boolean {
    if (!IPV4_PATTERN.test(value)) return false
    return value.split('.').every((part) => Number(part) <= 255)
}

function isValidIpv6(value: string): boolean {
    if (!value.includes(':') || !IPV6_PATTERN.test(value)) return false
    try {
        // 用 URL 解析器校验 IPv6 语法，避免为兼容 Workers 引入 node:net
        new URL(`http://[${value}]/`)
        return true
    } catch {
        return false
    }
}

/**
 * 规范化并校验 IP 字符串；不合法时返回 undefined。
 *
 * 不接受任意字符串作为限流键：即使误信任了代理头，也不能让攻击者用
 * 超长/畸形值无限制造新的桶。
 */
export function normalizeClientIp(raw: string | undefined): string | undefined {
    if (!raw) return undefined
    let value = raw.trim()
    if (!value || value.length > 128) return undefined

    // 支持 `[IPv6]:port` 与 `IPv4:port` 形式
    if (value.startsWith('[')) {
        const end = value.indexOf(']')
        if (end > 0) value = value.slice(1, end)
    } else if (/^\d{1,3}(?:\.\d{1,3}){3}:\d+$/.test(value)) {
        value = value.slice(0, value.lastIndexOf(':'))
    }

    if (isValidIpv4(value) || isValidIpv6(value)) return value
    return undefined
}

function forwardedForIp(header: string | undefined): string | undefined {
    if (!header || header.length > MAX_FORWARDED_HEADER_LENGTH) return undefined
    const parts = header
        .split(',')
        .map((part) => part.trim())
        .filter(Boolean)
    // 取最右侧：由最靠近应用的可信代理追加；客户端自行伪造的前缀不会被采用
    for (let index = parts.length - 1; index >= 0; index--) {
        const ip = normalizeClientIp(parts[index])
        if (ip) return ip
    }
    return undefined
}

interface NodeLikeEnv {
    incoming?: { socket?: { remoteAddress?: string } }
    server?: NodeLikeEnv
}

interface BunLikeEnv {
    requestIP?: (request: Request) => { address?: string } | null
}

function socketIp(c: Context<AppEnv>): string | undefined {
    const env = c.env as unknown as (NodeLikeEnv & BunLikeEnv) | undefined

    // Bun.serve 会把 Server 对象作为 Hono 的 env 传入；Bun 没有 Node 的
    // incoming.socket，需要通过 requestIP(request) 读取真实连接地址。
    if (typeof env?.requestIP === 'function') {
        try {
            const ip = normalizeClientIp(env.requestIP(c.req.raw)?.address)
            if (ip) return ip
        } catch {
            // 连接已关闭或 requestIP 不可用时继续尝试 Node 风格 socket
        }
    }

    const incoming = env?.server?.incoming ?? env?.incoming
    return normalizeClientIp(incoming?.socket?.remoteAddress)
}

/**
 * 获取可信的客户端 IP，用作限流键。
 *
 * - Cloudflare Workers：只信任平台覆盖的 `CF-Connecting-IP`；缺失时使用共享桶，
 *   绝不回退到客户端可伪造的 `X-Forwarded-For`。
 * - Node / Bun / Vercel：默认使用真实连接地址（Node 取 socket，Bun 取
 *   `server.requestIP()`）；只有显式开启 `TRUST_PROXY`（Vercel 默认开启）时才
 *   读取代理头，并取 `X-Forwarded-For` 最右侧地址。
 */
export function getClientIp(c: Context<AppEnv>): string {
    const config = c.get('config')

    if (config.runtime === 'edge') {
        return normalizeClientIp(c.req.header('cf-connecting-ip')) ?? 'unknown'
    }

    if (config.trustProxy) {
        const forwarded = forwardedForIp(c.req.header('x-forwarded-for'))
        if (forwarded) return forwarded
        const realIp = normalizeClientIp(c.req.header('x-real-ip'))
        if (realIp) return realIp
    }

    return socketIp(c) ?? 'unknown'
}
