import {test} from 'node:test'
import assert from 'node:assert/strict'
import {Hono} from 'hono'
import {authMiddleware} from '../src/middleware'
import {toApiError} from '../src/lib/errors'
import type {AppConfig, AppEnv} from '../src/types'

function makeApp(apiToken: string): Hono<AppEnv> {
    const app = new Hono<AppEnv>()
    app.use('*', async (c, next) => {
        c.set('config', {apiToken, authSecret: ''} as unknown as AppConfig)
        await next()
    })
    app.get('/test', authMiddleware, (c) => c.text('ok'))
    app.onError((error) => {
        const apiError = toApiError(error)
        return new Response(JSON.stringify({type: apiError.symbol}), {
            status: apiError.status,
            headers: {'content-type': 'application/json'},
        })
    })
    return app
}

test('API token is accepted from headers but rejected from query string', async () => {
    const app = makeApp('secret-token')

    const bearer = await app.request('/test', {headers: {authorization: 'Bearer secret-token'}})
    assert.equal(bearer.status, 200)

    const apiKey = await app.request('/test', {headers: {'x-api-key': 'secret-token'}})
    assert.equal(apiKey.status, 200)

    const queryOnly = await app.request('/test?key=secret-token')
    assert.equal(queryOnly.status, 401)
    const body = (await queryOnly.json()) as {type?: string}
    assert.equal(body.type, 'UNAUTHORIZED')

    const queryWithWrongHeader = await app.request('/test?key=secret-token', {
        headers: {'x-api-key': 'wrong-token'},
    })
    assert.equal(queryWithWrongHeader.status, 401)
})
