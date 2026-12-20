/**
 * 缓存键安全工具。
 *
 * 持久层（R2 / D1 / Vercel Blob / EdgeOne / 本地目录）与静态数据库都把
 * `source/subType/resourceId` 直接拼进对象键或 URL 路径。用户可控的 ID
 * 一旦包含 `/`、`..`、`\` 等字符，就可能跳出自己的数据源目录，读取或
 * 污染其它数据源的缓存。这里对每个路径段做白名单校验；不合法的段用
 * 稳定哈希代替，既保证安全，也不改变正常 ID 的既有键格式。
 */

const SAFE_SEGMENT = /^[A-Za-z0-9_-][A-Za-z0-9._-]*$/
const HASHED_SEGMENT = /^~[0-9a-f]{16}(?:\.json)?$/
const MAX_SEGMENT_LENGTH = 200

function hash32(value: string, seed: number): string {
    let hash = seed >>> 0
    for (let index = 0; index < value.length; index++) {
        hash ^= value.charCodeAt(index)
        hash = Math.imul(hash, 0x01000193) >>> 0
    }
    return hash.toString(16).padStart(8, '0')
}

function stableHash(value: string): string {
    return `${hash32(value, 0x811c9dc5)}${hash32(value, 0x9e3779b9)}`
}

/** 正常可保留原样的缓存键段 */
export function isSafeCacheSegment(value: string): boolean {
    return (
        value.length > 0 &&
        value.length <= MAX_SEGMENT_LENGTH &&
        !value.includes('..') &&
        SAFE_SEGMENT.test(value)
    )
}

function isSafePathSegment(value: string): boolean {
    return isSafeCacheSegment(value) || HASHED_SEGMENT.test(value)
}

/** 把任意输入收敛成不能穿越目录的缓存键段；正常 ID 保持原样以兼容旧缓存 */
export function safeCacheSegment(raw: string): string {
    const value = raw.trim()
    if (isSafeCacheSegment(value)) return value
    return `~${stableHash(value)}`
}

/** 校验完整的缓存对象路径；可选限制必须位于指定数据源根目录下 */
export function isSafeCachePath(path: string, root?: string): boolean {
    if (!path || path.length > 512 || path.startsWith('/') || path.includes('\\') || path.includes('\0')) {
        return false
    }
    const segments = path.split('/')
    if (!segments.every(isSafePathSegment)) return false
    return root === undefined || segments[0] === root
}
