import {test} from 'node:test'
import assert from 'node:assert/strict'
import {tryBackendEndpoints} from '../src/lib/json-backend'
import {loadStaticDatabase} from '../src/lib/static-database'
import {buildCacheKeys} from '../src/lib/persistent-cache'
import {redactError} from '../src/lib/redact'
import {app} from '../src'
import type {Bindings} from '../src/types'

function captureWarn(): {messages: string[]; restore: () => void} {
    const messages: string[] = []
    const original = console.warn
    console.warn = (...args: unknown[]) => messages.push(args.map(String).join(' '))
    return {
        messages,
        restore: () => {
            console.warn = original
        },
    }
}

function captureError(): {messages: string[]; restore: () => void} {
    const messages: string[] = []
    const original = console.error
    console.error = (...args: unknown[]) => messages.push(args.map(String).join(' '))
    return {
        messages,
        restore: () => {
            console.error = original
        },
    }
}

test('backend endpoint fallback logs redact URL query credentials and error messages', async () => {
    const capture = captureWarn()
    try {
        const result = await tryBackendEndpoints(
            [
                'https://backend.example/api/v1?token=top-secret',
                'https://backend2.example/api/v1?api_key=second-secret',
            ],
            async (base) => {
                if (base.includes('backend.example')) {
                    throw new Error('failed https://upstream.example/v1?api_key=secret-in-message')
                }
                return 'ok'
            },
            'douban',
        )
        assert.equal(result, 'ok')
        const output = capture.messages.join('\n')
        assert.match(output, /backend\.example\/api\/v1/)
        assert.doesNotMatch(output, /top-secret|second-secret|secret-in-message/)
    } finally {
        capture.restore()
    }
})

test('redactError redacts error messages, stacks, causes and custom properties', () => {
    const error = new Error('failed https://upstream.example/v1?api_key=message-secret') as Error & {
        requestUrl?: string
    }
    error.requestUrl = 'https://backend.example/path?token=property-secret'
    ;(error as Error & {cause?: unknown}).cause = new Error(
        'inner https://cause.example/path?token=cause-secret',
    )

    const output = redactError(error)
    assert.match(output, /upstream\.example\/v1/)
    assert.match(output, /backend\.example\/path/)
    assert.match(output, /cause\.example\/path/)
    assert.doesNotMatch(output, /message-secret|property-secret|cause-secret/)
})

test('unexpected 5xx errors log redacted error details', async () => {
    app.get('/__test/log-redaction-5xx', () => {
        const error = new Error('boom https://upstream.example/v1?api_key=log-secret') as Error & {
            requestUrl?: string
        }
        error.requestUrl = 'https://backend.example/path?token=property-secret'
        ;(error as Error & {cause?: unknown}).cause = new Error(
            'inner https://cause.example/path?token=cause-secret',
        )
        throw error
    })

    const originalFetch = globalThis.fetch
    const capture = captureError()
    try {
        const response = await app.request(
            '/__test/log-redaction-5xx',
            {},
            {
                ENABLED_CACHE: 'false',
                RATE_LIMIT_MAX: '0',
            } as unknown as Bindings,
        )
        assert.equal(response.status, 500)
        const body = await response.text()
        const output = capture.messages.join('\n')
        assert.match(output, /INTERNAL_ERROR/)
        assert.match(output, /upstream\.example\/v1/)
        assert.doesNotMatch(output, /log-secret|property-secret|cause-secret/)
        assert.doesNotMatch(body, /log-secret|property-secret|cause-secret/)
    } finally {
        globalThis.fetch = originalFetch
        capture.restore()
    }
})

test('static database failure logs redact mirror base URLs and error messages', async () => {
    const originalFetch = globalThis.fetch
    const capture = captureWarn()
    try {
        globalThis.fetch = (() =>
            Promise.resolve(new Response('', {status: 500}))) as typeof fetch
        const env = {
            DATABASE_BASE_URL: 'https://mirror.example/base?token=mirror-secret',
        } as unknown as Bindings
        await loadStaticDatabase(env, 'steam', buildCacheKeys('steam', '887766'))

        globalThis.fetch = (() => {
            throw new Error('network failed https://mirror.example/x?token=error-secret')
        }) as typeof fetch
        await loadStaticDatabase(env, 'steam', buildCacheKeys('steam', '887767'))

        const output = capture.messages.join('\n')
        assert.match(output, /\[Database]/)
        assert.doesNotMatch(output, /mirror-secret|error-secret/)
    } finally {
        globalThis.fetch = originalFetch
        capture.restore()
    }
})
