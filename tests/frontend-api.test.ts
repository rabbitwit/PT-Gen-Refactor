import {test} from 'node:test'
import assert from 'node:assert/strict'
import {resolve} from 'node:path'
import {pathToFileURL} from 'node:url'

interface ApiClientErrorLike extends Error {
    type?: string
    status?: number
    retryable?: boolean
}

interface FrontendApi {
    request: (path: string, options?: Record<string, unknown>) => Promise<unknown>
}

const apiUrl = pathToFileURL(resolve('frontend/src/api.js')).href

async function loadApi(): Promise<FrontendApi> {
    return (await import(apiUrl)) as FrontendApi
}

function withBrowserGlobals(fetchImpl: typeof fetch, run: () => Promise<void>): Promise<void> {
    const globalScope = globalThis as unknown as {
        window?: {location: {origin: string}}
        fetch: typeof fetch
    }
    const originalWindow = globalScope.window
    const originalFetch = globalScope.fetch
    globalScope.window = {location: {origin: 'http://localhost'}}
    globalScope.fetch = fetchImpl

    return run().finally(() => {
        globalScope.fetch = originalFetch
        if (originalWindow === undefined) delete globalScope.window
        else globalScope.window = originalWindow
    })
}

test('frontend request times out while reading a slow response body', async () => {
    const api = await loadApi()
    let aborted = false

    const slowFetch = (async (_url: unknown, init?: RequestInit) => {
        const signal = init?.signal
        return {
            status: 200,
            ok: true,
            json: () =>
                new Promise((_resolve, reject) => {
                    const abort = () => {
                        aborted = true
                        reject(Object.assign(new Error('aborted'), {name: 'AbortError'}))
                    }
                    if (signal?.aborted) abort()
                    else signal?.addEventListener('abort', abort, {once: true})
                }),
        } as unknown as Response
    }) as typeof fetch

    await withBrowserGlobals(slowFetch, async () => {
        await assert.rejects(
            api.request('/api/v1/search', {timeout: 25}),
            (error: ApiClientErrorLike) => error?.type === 'TIMEOUT' && error?.retryable === true,
        )
    })
    assert.equal(aborted, true)
})

test('frontend request accepts a response body completed within timeout', async () => {
    const api = await loadApi()

    const okFetch = (async () =>
        ({
            status: 200,
            ok: true,
            json: async () => {
                await new Promise((resolve) => setTimeout(resolve, 5))
                return {code: 20000, data: {ok: true}}
            },
        }) as unknown as Response) as typeof fetch

    await withBrowserGlobals(okFetch, async () => {
        assert.deepEqual(await api.request('/api/health', {timeout: 100}), {ok: true})
    })
})

test('frontend request still reports invalid JSON as BAD_RESPONSE', async () => {
    const api = await loadApi()

    const badJsonFetch = (async () =>
        ({
            status: 200,
            ok: true,
            json: async () => {
                throw new SyntaxError('Unexpected token')
            },
        }) as unknown as Response) as typeof fetch

    await withBrowserGlobals(badJsonFetch, async () => {
        await assert.rejects(
            api.request('/api/health', {timeout: 100}),
            (error: ApiClientErrorLike) => error?.type === 'BAD_RESPONSE' && error?.status === 200,
        )
    })
})
