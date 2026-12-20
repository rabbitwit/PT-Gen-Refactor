import type {Bindings, CacheKeys, ProviderSite} from '../types'
import {TtlCache} from './cache'
import {isSafeCachePath} from './cache-key'
import {readEnv} from './env'
import {fetchWithTimeout} from './timeout'
import {redactText, redactUrl} from './redact'
import {attachFormat} from '../format'

/**
 * 静态数据库回退。
 *
 * 持久层（R2 / D1 / Blob / EdgeOne / 本地目录）都没命中时，先去
 * [PT-Gen-Database](https://github.com/rabbitwit/PT-Gen-Database) 取现成的
 * JSON，只有静态库里也没有才真正抓取上游。
 *
 * 静态库的文件路径与持久层的对象键一致：`douban/1292052.json`、
 * `tmdb/movie/27205.json`。内容基本等于上游接口返回的裸数据，不含 `format`，
 * 因此命中后仍需走一遍 `attachFormat`。库里的数据是全量版本，`full=false`
 * 的 `_base` 变体会回退到全量文件。
 *
 * 静态库是 GitHub 仓库，网络不稳时宁可回源上游也不要拖慢请求：
 * 所有镜像 / 候选路径并发查询，首个有效结果立即返回并中止其余请求；
 * 全部失败按未命中处理（最坏只等待一个镜像超时）。未命中的键在进程内记
 * 10 分钟，避免每次请求都先打一遍 GitHub。
 */

const DATABASE_MIRRORS = [
    'https://cdn.jsdelivr.net/gh/rabbitwit/PT-Gen-Database@main',
    'https://raw.githubusercontent.com/rabbitwit/PT-Gen-Database/main',
] as const

const DATABASE_TIMEOUT_MS = 6_000
const MISS_TTL_MS = 10 * 60 * 1000

const misses = new TtlCache<true>(MISS_TTL_MS, 2_000)
const inFlight = new Map<
    string,
    Promise<{ entry: Record<string, unknown>; path: string } | undefined>
>()

function databaseMirrors(env: Bindings | undefined): string[] {
    const custom = readEnv(env, 'DATABASE_BASE_URL')
    if (!custom) return [...DATABASE_MIRRORS]
    return custom
        .split(',')
        .map((item) => item.trim().replace(/\/+$/, ''))
        .filter(Boolean)
}

function isBaseVariant(keys: CacheKeys): boolean {
    const dirs = keys.r2.split('/').slice(0, -1)
    return dirs.some((dir) => dir === 'base' || dir.endsWith('_base'))
}

/**
 * 静态库只有全量文件，base 变体回退到全量文件后需要裁掉仅 full 才有的字段，
 * 否则同一个 `full=false` 请求会因命中静态库而拿到 IMDb 评分，并被写入 base 缓存。
 */
function toBaseEntry(
    site: ProviderSite,
    entry: Record<string, unknown>,
): Record<string, unknown> {
    if (site !== 'tmdb') return entry
    return {
        ...entry,
        imdb_rating: '',
        imdb_rating_average: 0,
        imdb_votes: 0,
    }
}

/**
 * 对象键 → 静态库候选路径。
 *
 * - `full=false` 的变体（`douban/base/<id>.json`、`tmdb/movie_base/<id>.json`）
 *   回退到全量文件。
 * - Trakt 静态库使用扁平的 slug 命名（`trakt/3-idiots-2009.json`），不按
 *   movie/show 分目录；数字 ID 无法定位对应 slug，直接跳过静态库。
 */
function candidatePaths(site: ProviderSite, keys: CacheKeys): string[] {
    const full = keys.r2
    const parts = full.split('/')
    const file = parts.pop() ?? ''
    const dirs = parts
    const paths: string[] = []

    if (site === 'trakt') {
        const id = file.replace(/\.json$/, '')
        if (/^\d+$/.test(id)) return []
        const path = ['trakt', file].join('/')
        return isSafeCachePath(path, site) ? [path] : []
    }

    const push = (path: string): void => {
        // 双重校验：即使调用方传入的 keys 被污染，也不能跨出当前数据源目录
        if (path && isSafeCachePath(path, site) && !paths.includes(path)) paths.push(path)
    }

    const baseStripped = dirs.map((dir) => {
        if (dir === 'base') return null
        if (dir.endsWith('_base')) return dir.slice(0, -'_base'.length)
        return dir
    })
    const isBaseVariant = baseStripped.some((dir, index) => dir !== dirs[index])

    // 静态库只有全量文件，`_base` 变体直接查全量路径，少发一次注定 404 的请求
    push(
        isBaseVariant
            ? [...baseStripped.filter((dir): dir is string => dir !== null), file].join('/')
            : full,
    )

    return paths
}

async function fetchFromMirror(
    base: string,
    path: string,
    signal: AbortSignal,
): Promise<Record<string, unknown> | undefined> {
    try {
        const response = await fetchWithTimeout(
            `${base}/${path}`,
            {headers: {'user-agent': 'PT-Gen-Refactor'}, signal},
            DATABASE_TIMEOUT_MS,
        )
        if (response.status === 404) return undefined
        if (!response.ok) {
            console.warn(`[Database] ${redactUrl(base)} returned ${response.status} for ${path}`)
            return undefined
        }
        const parsed: unknown = await response.json()
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            return parsed as Record<string, unknown>
        }
        return undefined
    } catch (error) {
        // 其他镜像已命中时主动中止的请求不记日志
        if (signal.aborted) return undefined
        const message = error instanceof Error ? error.message : String(error)
        console.warn(`[Database] ${redactUrl(base)} failed for ${path}:`, redactText(message))
        return undefined
    }
}

/**
 * 并发查询所有候选路径 × 镜像，首个有效条目立即返回；全部未命中返回 undefined。
 * 胜出后中止其余请求，避免慢镜像继续占用连接或拖住进程退出。
 */
async function fetchFirstEntry(
    mirrors: string[],
    paths: string[],
): Promise<{ entry: Record<string, unknown>; path: string } | undefined> {
    const safePaths = paths.filter((path) => isSafeCachePath(path))
    if (safePaths.length === 0 || mirrors.length === 0) return undefined

    const controller = new AbortController()
    const attempts: Array<{ base: string; path: string }> = []
    for (const path of safePaths) {
        for (const base of mirrors) attempts.push({base, path})
    }

    return new Promise((resolve) => {
        let pending = attempts.length
        let settled = false

        for (const {base, path} of attempts) {
            void fetchFromMirror(base, path, controller.signal).then((entry) => {
                if (settled) return
                if (entry && entry.success !== false) {
                    settled = true
                    controller.abort()
                    resolve({entry, path})
                    return
                }
                pending -= 1
                if (pending === 0) {
                    settled = true
                    resolve(undefined)
                }
            })
        }
    })
}

/**
 * 从静态数据库取一条数据并生成 `format`；没有命中返回 `undefined`。
 *
 * `ENABLED_DATABASE=false` 可整体关闭该回退（持久层与进程内缓存不受影响）。
 */
export async function loadStaticDatabase<T>(
    env: Bindings | undefined,
    site: ProviderSite,
    keys: CacheKeys,
): Promise<T | undefined> {
    if (readEnv(env, 'ENABLED_DATABASE')?.toLowerCase() === 'false') return undefined

    const paths = candidatePaths(site, keys)
    if (paths.length === 0) return undefined
    const baseVariant = isBaseVariant(keys)

    const missKey = paths[0]
    if (misses.get(missKey)) return undefined

    let task = inFlight.get(missKey)
    if (!task) {
        task = (async () => {
            const mirrors = databaseMirrors(env)
            return fetchFirstEntry(mirrors, paths)
        })()
        inFlight.set(missKey, task)
    }

    try {
        const found = await task
        if (!found) {
            misses.set(missKey, true)
            return undefined
        }
        console.info(`[Database Hit] ${found.path}`)
        const entry = baseVariant ? toBaseEntry(site, found.entry) : found.entry
        return attachFormat(site, entry) as unknown as T
    } finally {
        inFlight.delete(missKey)
    }
}
