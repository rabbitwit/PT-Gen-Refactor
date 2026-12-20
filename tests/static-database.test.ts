import {test} from 'node:test'
import assert from 'node:assert/strict'
import {buildCacheKeys, buildVariantKeys, readCache, readThrough} from '../src/lib/persistent-cache'
import {loadStaticDatabase} from '../src/lib/static-database'
import type {Bindings, CacheStore} from '../src/types'

test('static database returns the fastest mirror and aborts slower mirrors', async () => {
    const originalFetch = globalThis.fetch
    const requested: string[] = []
    let slowAborted = false

    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input)
        requested.push(url)
        if (url.startsWith('https://slow.example/')) {
            return new Promise<Response>((_resolve, reject) => {
                const signal = init?.signal
                const abort = () => {
                    slowAborted = true
                    reject(Object.assign(new Error('aborted'), {name: 'AbortError'}))
                }
                if (signal?.aborted) abort()
                else signal?.addEventListener('abort', abort, {once: true})
            })
        }
        return new Response(JSON.stringify({success: true, title: 'Fast'}), {
            status: 200,
            headers: {'content-type': 'application/json'},
        })
    }) as typeof fetch

    try {
        const env = {
            ENABLED_DATABASE: 'true',
            DATABASE_BASE_URL: 'https://slow.example,https://fast.example',
        } as unknown as Bindings
        const keys = buildCacheKeys('douban', '987654321')
        const result = (await loadStaticDatabase(env, 'douban', keys)) as
            | (Record<string, unknown> & {format: string})
            | undefined

        assert.ok(result)
        assert.equal(result.title, 'Fast')
        assert.equal(typeof result.format, 'string')
        assert.equal(requested.length, 2)
        assert.ok(requested.some((url) => url.startsWith('https://slow.example/')))
        assert.ok(requested.some((url) => url.startsWith('https://fast.example/')))
        assert.equal(slowAborted, true)
    } finally {
        globalThis.fetch = originalFetch
    }
})

test('static database uses the flat Trakt slug path and skips numeric Trakt IDs', async () => {
    const originalFetch = globalThis.fetch
    const requested: string[] = []
    globalThis.fetch = (async (input: string | URL | Request) => {
        requested.push(String(input))
        return new Response(JSON.stringify({success: true, title: 'Trakt Movie'}), {
            status: 200,
            headers: {'content-type': 'application/json'},
        })
    }) as typeof fetch

    try {
        const env = {
            ENABLED_DATABASE: 'true',
            DATABASE_BASE_URL: 'https://db.example',
        } as unknown as Bindings

        const slugKeys = buildVariantKeys('trakt', 'trakt-flat-path-test-2026', 'movie', true)
        const result = (await loadStaticDatabase(env, 'trakt', slugKeys)) as
            | (Record<string, unknown> & {format: string})
            | undefined
        assert.ok(result)
        assert.equal(result.title, 'Trakt Movie')
        assert.deepEqual(requested, ['https://db.example/trakt/trakt-flat-path-test-2026.json'])

        requested.length = 0
        const numericKeys = buildVariantKeys('trakt', '987654321', 'movie', true)
        const numeric = await loadStaticDatabase(env, 'trakt', numericKeys)
        assert.equal(numeric, undefined)
        assert.equal(requested.length, 0)
    } finally {
        globalThis.fetch = originalFetch
    }
})

test('static database base fallback strips TMDb full-only IMDb rating fields', async () => {
    const originalFetch = globalThis.fetch
    const fullEntry = {
        success: true,
        title: 'Fight Club',
        imdb_id: 'tt0137523',
        imdb_link: 'https://www.imdb.com/title/tt0137523/',
        imdb_rating: '8.8 / 10 from 2,000,000 users',
        imdb_rating_average: 8.8,
        imdb_votes: 2_000_000,
    }
    globalThis.fetch = (async () =>
        new Response(JSON.stringify(fullEntry), {
            status: 200,
            headers: {'content-type': 'application/json'},
        })) as typeof fetch

    try {
        const env = {
            ENABLED_DATABASE: 'true',
            DATABASE_BASE_URL: 'https://db.example',
        } as unknown as Bindings
        const baseKeys = buildVariantKeys('tmdb', '551', 'movie', false)
        const fullKeys = buildVariantKeys('tmdb', '551', 'movie', true)

        const base = (await loadStaticDatabase(env, 'tmdb', baseKeys)) as Record<string, unknown>
        assert.equal(base.title, 'Fight Club')
        assert.equal(base.imdb_id, 'tt0137523')
        assert.equal(base.imdb_rating, '')
        assert.equal(base.imdb_rating_average, 0)
        assert.equal(base.imdb_votes, 0)
        assert.equal(typeof base.format, 'string')

        const full = (await loadStaticDatabase(env, 'tmdb', fullKeys)) as Record<string, unknown>
        assert.equal(full.imdb_rating, fullEntry.imdb_rating)
        assert.equal(full.imdb_rating_average, fullEntry.imdb_rating_average)
        assert.equal(full.imdb_votes, fullEntry.imdb_votes)
    } finally {
        globalThis.fetch = originalFetch
    }
})

test('static database base fallback does not pollute the base cache with IMDb rating', async () => {
    const originalFetch = globalThis.fetch
    globalThis.fetch = (async () =>
        new Response(
            JSON.stringify({
                success: true,
                title: 'Cached Movie',
                imdb_rating: '9.0 / 10 from 1,000 users',
                imdb_rating_average: 9,
                imdb_votes: 1_000,
            }),
            {status: 200, headers: {'content-type': 'application/json'}},
        )) as typeof fetch

    try {
        const files = new Map<string, string>()
        const store: CacheStore = {
            enabled: true,
            fs: {
                read: async (key) => files.get(key),
                write: async (key, value) => {
                    files.set(key, value)
                },
            },
        }
        const env = {
            ENABLED_DATABASE: 'true',
            DATABASE_BASE_URL: 'https://db.example',
        } as unknown as Bindings
        const keys = buildVariantKeys('tmdb', '552', 'movie', false)
        const result = await readThrough({
            memoryKey: 'tmdb-base-static-test',
            store,
            keys,
            ttlSeconds: 600,
            databaseFallback: () => loadStaticDatabase(env, 'tmdb', keys),
            loader: async () => {
                throw new Error('loader should not be called')
            },
        })
        assert.equal((result.value as Record<string, unknown>).imdb_rating, '')

        const cached = await readCache<Record<string, unknown>>(store, keys, 600)
        assert.equal(cached?.value.title, 'Cached Movie')
        assert.equal(cached?.value.imdb_rating, '')
        assert.equal(cached?.value.imdb_rating_average, 0)
        assert.equal(cached?.value.imdb_votes, 0)
    } finally {
        globalThis.fetch = originalFetch
    }
})
