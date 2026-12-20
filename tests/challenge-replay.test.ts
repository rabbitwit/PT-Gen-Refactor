import {test} from 'node:test'
import assert from 'node:assert/strict'
import {mkdtemp, rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {createChallengeConsumer} from '../src/lib/challenge-replay'
import {createFsCacheBackend} from '../src/lib/fs-cache'
import {buildCacheKeys, claimCacheKey} from '../src/lib/persistent-cache'
import {createChallenge, verifyChallenge} from '../src/lib/session'
import type {Bindings, CacheStore, D1DatabaseLike} from '../src/types'

function memoryD1(): D1DatabaseLike {
    const rows = new Map<string, {data: string; timestamp: number}>()

    const statement = (sql: string, params: unknown[] = []) => ({
        bind(...values: unknown[]) {
            return statement(sql, values)
        },
        async first<T>(): Promise<T | null> {
            const key = String(params[0])
            const row = rows.get(key)
            return (row ? {data: row.data, timestamp: row.timestamp} : null) as T | null
        },
        async run() {
            if (sql.startsWith('INSERT OR IGNORE')) {
                const [key, data, timestamp] = params as [string, string, number]
                if (rows.has(key)) return {success: true, meta: {changes: 0}}
                rows.set(key, {data, timestamp})
                return {success: true, meta: {changes: 1}}
            }
            if (sql.startsWith('INSERT OR REPLACE')) {
                const [key, data, timestamp] = params as [string, string, number]
                rows.set(key, {data, timestamp})
                return {success: true, meta: {changes: 1}}
            }
            return {success: true}
        },
    })

    return {prepare: (sql: string) => statement(sql)} as unknown as D1DatabaseLike
}

function memoryFs(withExclusive: boolean): CacheStore {
    const files = new Map<string, string>()
    return {
        enabled: true,
        fs: {
            read: async (key) => files.get(key),
            write: async (key, value) => {
                files.set(key, value)
            },
            ...(withExclusive
                ? {
                      writeExclusive: async (key: string, value: string) => {
                          if (files.has(key)) return false
                          files.set(key, value)
                          return true
                      },
                  }
                : {}),
        },
    }
}

async function solve(challenge: string, difficulty: number): Promise<string> {
    const encoder = new TextEncoder()
    for (let index = 0; index < 100_000; index++) {
        const solution = String(index)
        const digest = new Uint8Array(
            await crypto.subtle.digest('SHA-256', encoder.encode(`${challenge}:${solution}`)),
        )
        let bits = 0
        for (const byte of digest) {
            if (byte === 0) {
                bits += 8
                continue
            }
            bits += Math.clz32(byte) - 24
            break
        }
        if (bits >= difficulty) return solution
    }
    throw new Error('failed to solve test challenge')
}

test('filesystem backend writeExclusive creates once and reports existing files', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ptg-auth-pow-'))
    try {
        const backend = createFsCacheBackend(dir)
        assert.ok(backend.writeExclusive)
        assert.equal(await backend.writeExclusive!('auth-pow/test.json', 'first'), true)
        assert.equal(await backend.writeExclusive!('auth-pow/test.json', 'second'), false)
        assert.equal(await backend.read('auth-pow/test.json'), 'first')
    } finally {
        await rm(dir, {recursive: true, force: true})
    }
})

test('claimCacheKey prevents duplicate claims with atomic filesystem writes', async () => {
    const store = memoryFs(true)
    const keys = buildCacheKeys('auth-pow', 'nonce-a')

    assert.equal(await claimCacheKey(store, keys, {usedAt: 1}, 120), true)
    assert.equal(await claimCacheKey(store, keys, {usedAt: 2}, 120), false)
})

test('claimCacheKey falls back to read-then-write for filesystems without exclusive create', async () => {
    const store = memoryFs(false)
    const keys = buildCacheKeys('auth-pow', 'nonce-b')

    assert.equal(await claimCacheKey(store, keys, {usedAt: 1}, 120), true)
    assert.equal(await claimCacheKey(store, keys, {usedAt: 2}, 120), false)
})

test('shared challenge consumer rejects replay across independent instances', async () => {
    const env = {ENABLED_CACHE: 'true', DB: memoryD1()} as unknown as Bindings
    const firstInstance = createChallengeConsumer(env)
    const secondInstance = createChallengeConsumer(env)
    assert.ok(firstInstance)
    assert.ok(secondInstance)

    const expiresAt = Date.now() + 60_000
    assert.equal(await firstInstance!('nonce-shared', expiresAt), true)
    assert.equal(await secondInstance!('nonce-shared', expiresAt), false)
    assert.equal(await secondInstance!('nonce-other', expiresAt), true)
})

test('createChallengeConsumer is undefined without a persistent cache layer', () => {
    assert.equal(createChallengeConsumer({} as Bindings), undefined)
})

test('verifyChallenge uses the shared consumer and falls back to local state on errors', async () => {
    const secret = 'test-secret'
    const first = await createChallenge(secret, 1, 120)
    const firstSolution = await solve(first.challenge, first.difficulty)
    assert.equal(
        await verifyChallenge(secret, first.challenge, firstSolution, {consume: async () => false}),
        false,
    )

    const second = await createChallenge(secret, 1, 120)
    const secondSolution = await solve(second.challenge, second.difficulty)
    assert.equal(
        await verifyChallenge(secret, second.challenge, secondSolution, {consume: async () => true}),
        true,
    )

    const originalWarn = console.warn
    const warnings: string[] = []
    console.warn = (...args: unknown[]) => warnings.push(args.map(String).join(' '))
    try {
        const third = await createChallenge(secret, 1, 120)
        const thirdSolution = await solve(third.challenge, third.difficulty)
        assert.equal(
            await verifyChallenge(secret, third.challenge, thirdSolution, {
                consume: async () => {
                    throw new Error('storage down')
                },
            }),
            true,
        )
    } finally {
        console.warn = originalWarn
    }
    assert.match(warnings.join('\n'), /shared replay check failed/)
})
