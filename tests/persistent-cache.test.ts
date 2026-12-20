import {test} from 'node:test'
import assert from 'node:assert/strict'
import {buildCacheKeys, readCache, readThrough} from '../src/lib/persistent-cache'
import type {CacheStore, D1DatabaseLike} from '../src/types'

function d1With(row: Record<string, unknown> | null): D1DatabaseLike {
    const statement = {
        bind: () => statement,
        first: async () => row,
        run: async () => ({success: true}),
    }
    return {prepare: () => statement} as unknown as D1DatabaseLike
}

function fsStore(files: Map<string, string>): CacheStore {
    return {
        enabled: true,
        fs: {
            read: async (key) => files.get(key),
            write: async (key, value) => {
                files.set(key, value)
            },
        },
    }
}

test('legacy bare object entries expire when TTL is configured', async () => {
    const files = new Map<string, string>()
    const keys = buildCacheKeys('douban', '1292052')
    files.set(keys.r2, JSON.stringify({title: 'legacy'}))

    const hit = await readCache(fsStore(files), keys, 600)
    assert.equal(hit, undefined)
})

test('legacy D1 entries use the timestamp column for TTL', async () => {
    const keys = buildCacheKeys('douban', '1292052')
    const freshTimestamp = Date.now() - 1_000
    const fresh = await readCache(
        {enabled: true, d1: d1With({data: JSON.stringify({title: 'fresh'}), timestamp: freshTimestamp})},
        keys,
        600,
    )
    assert.equal(fresh?.layer, 'd1')
    assert.deepEqual(fresh?.value, {title: 'fresh'})
    assert.equal(fresh?.cachedAt, freshTimestamp)

    const expired = await readCache(
        {enabled: true, d1: d1With({data: JSON.stringify({title: 'stale'}), timestamp: Date.now() - 601_000})},
        keys,
        600,
    )
    assert.equal(expired, undefined)
})

test('wrapped entries still honor their envelope timestamp', async () => {
    const files = new Map<string, string>()
    const keys = buildCacheKeys('douban', '1292052')
    files.set(keys.r2, JSON.stringify({v: 1, ts: Date.now() - 700_000, data: {title: 'old'}}))
    assert.equal(await readCache(fsStore(files), keys, 600), undefined)

    files.set(keys.r2, JSON.stringify({v: 1, ts: Date.now() - 1_000, data: {title: 'new'}}))
    const hit = await readCache(fsStore(files), keys, 600)
    assert.deepEqual(hit?.value, {title: 'new'})
})

test('expired legacy entries are reloaded and rewritten as envelopes', async () => {
    const files = new Map<string, string>()
    const keys = buildCacheKeys('douban', '1292052')
    files.set(keys.r2, JSON.stringify({title: 'legacy'}))
    const store = fsStore(files)

    const result = await readThrough({
        memoryKey: 'legacy-rewrite-test',
        store,
        keys,
        ttlSeconds: 600,
        loader: async () => ({title: 'reloaded'}),
    })
    assert.deepEqual(result.value, {title: 'reloaded'})
    assert.equal(result.layer, undefined)

    const raw = files.get(keys.r2)
    assert.ok(raw)
    const envelope = JSON.parse(raw) as {v: number; ts: number; data: {title: string}}
    assert.equal(envelope.v, 1)
    assert.equal(typeof envelope.ts, 'number')
    assert.deepEqual(envelope.data, {title: 'reloaded'})
})

test('rating refresh failure backs off instead of retrying on every request', async () => {
    const files = new Map<string, string>()
    const keys = buildCacheKeys('douban', 'rating-backoff')
    files.set(keys.r2, JSON.stringify({v: 1, ts: Date.now() - 60_000, data: {title: 'old'}}))
    let calls = 0
    const loader = async (): Promise<{title: string; success?: boolean}> => {
        calls++
        return {title: 'ignored', success: false}
    }
    const options = {
        memoryKey: 'rating-backoff-test',
        store: fsStore(files),
        keys,
        ttlSeconds: 600,
        ratingRefreshSeconds: 30,
        ratingRefreshFailureBackoffSeconds: 60,
        loader,
    }

    const first = await readThrough(options)
    assert.deepEqual(first.value, {title: 'old'})
    assert.equal(calls, 1)

    const second = await readThrough(options)
    assert.deepEqual(second.value, {title: 'old'})
    assert.equal(calls, 1)
})

test('rating refresh retries after failure backoff expires and resets on success', async () => {
    const files = new Map<string, string>()
    const keys = buildCacheKeys('douban', 'rating-backoff-expiry')
    files.set(keys.r2, JSON.stringify({v: 1, ts: Date.now() - 60_000, data: {title: 'old'}}))
    let calls = 0
    const loader = async (): Promise<{title: string; rating?: number}> => {
        calls++
        if (calls === 1) throw new Error('upstream down')
        return {title: 'new', rating: 9}
    }
    const options = {
        memoryKey: 'rating-backoff-expiry-test',
        store: fsStore(files),
        keys,
        ttlSeconds: 600,
        ratingRefreshSeconds: 30,
        ratingRefreshFailureBackoffSeconds: 0.02,
        loader,
    }

    const originalWarn = console.warn
    console.warn = () => undefined
    try {
        const first = await readThrough(options)
        assert.deepEqual(first.value, {title: 'old'})
        assert.equal(calls, 1)

        const second = await readThrough(options)
        assert.deepEqual(second.value, {title: 'old'})
        assert.equal(calls, 1)

        await new Promise((resolve) => setTimeout(resolve, 30))

        const third = await readThrough(options)
        assert.deepEqual(third.value, {title: 'new', rating: 9})
        assert.equal(calls, 2)

        const fourth = await readThrough(options)
        assert.deepEqual(fourth.value, {title: 'new', rating: 9})
        assert.equal(calls, 2)
    } finally {
        console.warn = originalWarn
    }
})

test('concurrent cold misses share a single loader call', async () => {
    let calls = 0
    const loader = async (): Promise<{title: string}> => {
        calls++
        await new Promise((resolve) => setTimeout(resolve, 25))
        return {title: 'loaded'}
    }
    const options = {
        memoryKey: 'cold-miss-test',
        ttlSeconds: 600,
        loader,
    }

    const results = await Promise.all(Array.from({length: 5}, () => readThrough(options)))
    assert.equal(calls, 1)
    for (const result of results) {
        assert.deepEqual(result.value, {title: 'loaded'})
    }
})
