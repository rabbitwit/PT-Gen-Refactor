import {test} from 'node:test'
import assert from 'node:assert/strict'
import type {Context} from 'hono'
import {getClientIp} from '../src/lib/client-ip'
import type {AppConfig, AppEnv} from '../src/types'

function mockContext(
    env: unknown,
    options: {trustProxy?: boolean; headers?: Record<string, string>} = {},
): Context<AppEnv> {
    const config = {
        runtime: 'node',
        trustProxy: options.trustProxy ?? false,
    } as AppConfig
    return {
        env,
        req: {
            raw: new Request('http://localhost/'),
            header: (name: string) => options.headers?.[name.toLowerCase()],
        },
        get: (key: string) => (key === 'config' ? config : undefined),
    } as unknown as Context<AppEnv>
}

test('Bun requestIP supplies the client IP when proxy headers are not trusted', () => {
    const context = mockContext({
        requestIP: (request: Request) => {
            assert.ok(request instanceof Request)
            return {address: '203.0.113.42'}
        },
    })

    assert.equal(getClientIp(context), '203.0.113.42')
})

test('Bun requestIP failure falls back to unknown or Node-style socket', () => {
    const unavailable = mockContext({
        requestIP: () => null,
    })
    assert.equal(getClientIp(unavailable), 'unknown')

    const nodeStyle = mockContext({
        requestIP: () => {
            throw new Error('closed')
        },
        incoming: {socket: {remoteAddress: '198.51.100.7'}},
    })
    assert.equal(getClientIp(nodeStyle), '198.51.100.7')
})

test('TRUST_PROXY still takes precedence over Bun requestIP', () => {
    const context = mockContext(
        {requestIP: () => ({address: '203.0.113.42'})},
        {trustProxy: true, headers: {'x-forwarded-for': '198.51.100.9'}},
    )

    assert.equal(getClientIp(context), '198.51.100.9')
})
