import type {Bindings} from '../types'
import {buildCacheKeys, claimCacheKey, createCacheStore, hasPersistentCache} from './persistent-cache'

const encoder = new TextEncoder()
const POW_MARKER_SOURCE = 'auth-pow'

export type ChallengeConsumer = (nonce: string, expiresAt: number) => Promise<boolean>

async function hashNonce(nonce: string): Promise<string> {
    const digest = await crypto.subtle.digest('SHA-256', encoder.encode(nonce))
    return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('')
}

/**
 * 创建跨实例共享的 PoW 挑战消费器。
 *
 * 已消费的 nonce 以 `auth-pow/<sha256(nonce)>.json` 写入持久层（D1 / R2 /
 * Vercel Blob / EdgeOne Blob / 本地目录），TTL 与挑战过期时间一致。
 * 没有配置任何持久层（或 `ENABLED_CACHE=false`）时返回 undefined，
 * 调用方退回进程内 `usedChallenges` 保护。
 */
export function createChallengeConsumer(env: Bindings | undefined): ChallengeConsumer | undefined {
    const store = createCacheStore(env)
    if (!hasPersistentCache(store)) return undefined

    return async (nonce, expiresAt) => {
        const ttlSeconds = Math.max(1, Math.ceil((expiresAt - Date.now()) / 1000))
        const keys = buildCacheKeys(POW_MARKER_SOURCE, await hashNonce(nonce))
        return claimCacheKey(store, keys, {usedAt: Date.now()}, ttlSeconds)
    }
}
