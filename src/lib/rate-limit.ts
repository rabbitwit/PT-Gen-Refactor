interface Bucket {
    count: number
    resetAt: number
}

export interface RateLimitResult {
    allowed: boolean
    limit: number
    remaining: number
    resetAt: number
}

const DEFAULT_MAX_BUCKETS = 10_000

/**
 * 进程内固定窗口限流。
 *
 * 只做单实例内的兜底保护，多实例部署时请叠加平台侧限流（Cloudflare Rate
 * Limiting / Vercel Firewall）。
 */
export class RateLimiter {
    private readonly buckets = new Map<string, Bucket>()
    private readonly maxBuckets: number

    constructor(
        private readonly limit: number,
        private readonly windowMs: number,
        maxBuckets = DEFAULT_MAX_BUCKETS,
    ) {
        this.maxBuckets = Math.max(1, Math.floor(maxBuckets))
    }

    check(key: string): RateLimitResult {
        const now = Date.now()
        let bucket = this.buckets.get(key)

        if (!bucket || bucket.resetAt <= now) {
            if (!bucket && this.buckets.size >= this.maxBuckets) this.evict(now)
            // 同一 key 的过期桶直接覆盖，不会增加 Map 大小
            bucket = {count: 0, resetAt: now + this.windowMs}
            this.buckets.set(key, bucket)
        }

        bucket.count += 1
        return {
            allowed: bucket.count <= this.limit,
            limit: this.limit,
            remaining: Math.max(0, this.limit - bucket.count),
            resetAt: bucket.resetAt,
        }
    }

    /**
     * 清理过期桶；仍然满载时按插入顺序淘汰最旧的桶。
     *
     * 限流表必须有硬上限：攻击者可以伪造大量不同 key（例如代理头或会话），
     * 如果只清理过期项，在窗口内持续写入会让 Map 无限增长。
     */
    private evict(now: number): void {
        for (const [key, bucket] of this.buckets) {
            if (bucket.resetAt <= now) this.buckets.delete(key)
        }

        while (this.buckets.size >= this.maxBuckets) {
            const oldest = this.buckets.keys().next()
            if (oldest.done) break
            this.buckets.delete(oldest.value)
        }
    }
}
