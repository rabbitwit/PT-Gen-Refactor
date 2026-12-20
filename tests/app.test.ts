import {test} from 'node:test'
import assert from 'node:assert/strict'
import {app} from '../src'

test('protected 405 handlers require authentication', async () => {
    const env = {API_TOKEN: 'secret-token', RATE_LIMIT_MAX: '0'}

    const unauthorized = await app.request('/api/egress', {method: 'POST'}, env)
    assert.equal(unauthorized.status, 401)

    const authorized = await app.request(
        '/api/egress',
        {method: 'POST', headers: {authorization: 'Bearer secret-token'}},
        env,
    )
    assert.equal(authorized.status, 405)
    assert.equal(authorized.headers.get('Allow'), 'GET, HEAD, OPTIONS')
})

test('405 handlers still consume the rate limit', async () => {
    const env = {API_TOKEN: 'secret-token', RATE_LIMIT_MAX: '1', TRUST_PROXY: 'true'}

    const first = await app.request(
        '/api/search',
        {method: 'POST', headers: {'x-forwarded-for': '198.51.100.10'}},
        env,
    )
    assert.equal(first.status, 401)

    const second = await app.request(
        '/api/search',
        {method: 'POST', headers: {'x-forwarded-for': '198.51.100.10'}},
        env,
    )
    assert.equal(second.status, 429)

    const publicFirst = await app.request(
        '/api/config',
        {method: 'POST', headers: {'x-forwarded-for': '198.51.100.11'}},
        env,
    )
    assert.equal(publicFirst.status, 405)

    const publicSecond = await app.request(
        '/api/config',
        {method: 'POST', headers: {'x-forwarded-for': '198.51.100.11'}},
        env,
    )
    assert.equal(publicSecond.status, 429)
})

test('public GET endpoints consume the IP rate limit', async () => {
    const env = {ENABLED_CACHE: 'false', RATE_LIMIT_MAX: '1', TRUST_PROXY: 'true'}
    const paths = [
        '/api/config',
        '/health',
        '/health/',
        '/api/health',
        '/api/health/',
        '/docs',
        '/docs/',
        '/openapi.json',
        '/api/openapi.json',
    ]

    for (const [index, path] of paths.entries()) {
        const ip = `198.51.100.${30 + index}`
        const first = await app.request(path, {headers: {'x-forwarded-for': ip}}, env)
        assert.equal(first.status, 200, `${path} first request should succeed`)

        const second = await app.request(path, {headers: {'x-forwarded-for': ip}}, env)
        assert.equal(second.status, 429, `${path} second request should be rate limited`)
        assert.ok(second.headers.get('Retry-After'))
    }

    const first405 = await app.request(
        '/health',
        {method: 'POST', headers: {'x-forwarded-for': '198.51.100.60'}},
        env,
    )
    assert.equal(first405.status, 405)
    const second405 = await app.request(
        '/health',
        {method: 'POST', headers: {'x-forwarded-for': '198.51.100.60'}},
        env,
    )
    assert.equal(second405.status, 429)
})

test('protected responses disable shared caching and vary on auth headers', async () => {
    const env = {ENABLED_CACHE: 'false', API_TOKEN: 'secret-token', RATE_LIMIT_MAX: '0'}
    const response = await app.request(
        '/api/v1/providers',
        {headers: {authorization: 'Bearer secret-token'}},
        env,
    )

    assert.equal(response.status, 200)
    assert.equal(response.headers.get('Cache-Control'), 'private, no-store')
    const vary = response.headers.get('Vary') ?? ''
    assert.match(vary, /Authorization/i)
    assert.match(vary, /Cookie/i)
})

test('normal API routes rate limit before authentication and ignore forged proxy headers', async () => {
    const trusted = {
        ENABLED_CACHE: 'false',
        API_TOKEN: 'secret-token',
        RATE_LIMIT_MAX: '1',
        TRUST_PROXY: 'true',
    }
    const first = await app.request(
        '/api/v1/providers',
        {headers: {'x-forwarded-for': '198.51.100.70'}},
        trusted,
    )
    assert.equal(first.status, 401)
    const second = await app.request(
        '/api/v1/providers',
        {headers: {'x-forwarded-for': '198.51.100.70'}},
        trusted,
    )
    assert.equal(second.status, 429)

    const untrusted = {
        ENABLED_CACHE: 'false',
        API_TOKEN: 'secret-token',
        RATE_LIMIT_MAX: '1',
        requestIP: () => ({address: '203.0.113.90'}),
    }
    const firstUntrusted = await app.request(
        '/api/v1/providers',
        {headers: {'x-forwarded-for': '198.51.100.71'}},
        untrusted,
    )
    assert.equal(firstUntrusted.status, 401)
    const secondUntrusted = await app.request(
        '/api/v1/providers',
        {headers: {'x-forwarded-for': '198.51.100.72'}},
        untrusted,
    )
    assert.equal(secondUntrusted.status, 429)
})

test('CORS only reflects whitelisted origins and handles preflight', async () => {
    const env = {ENABLED_CACHE: 'false', RATE_LIMIT_MAX: '0', CORS_ORIGINS: 'https://app.example.com'}

    const unknown = await app.request(
        '/api/config',
        {headers: {origin: 'https://evil.example'}},
        env,
    )
    assert.equal(unknown.status, 200)
    assert.equal(unknown.headers.get('Access-Control-Allow-Origin'), null)
    assert.equal(unknown.headers.get('Access-Control-Allow-Credentials'), null)

    const allowed = await app.request(
        '/api/config',
        {headers: {origin: 'https://app.example.com'}},
        env,
    )
    assert.equal(allowed.headers.get('Access-Control-Allow-Origin'), 'https://app.example.com')
    assert.equal(allowed.headers.get('Access-Control-Allow-Credentials'), 'true')
    assert.match(allowed.headers.get('Vary') ?? '', /Origin/i)

    const preflight = await app.request(
        '/api/v1/providers',
        {method: 'OPTIONS', headers: {origin: 'https://app.example.com'}},
        env,
    )
    assert.equal(preflight.status, 204)
    assert.equal(preflight.headers.get('Access-Control-Allow-Origin'), 'https://app.example.com')
    assert.equal(preflight.headers.get('Access-Control-Allow-Methods'), 'GET, HEAD, OPTIONS')

    const unknownPreflight = await app.request(
        '/api/v1/providers',
        {method: 'OPTIONS', headers: {origin: 'https://evil.example'}},
        env,
    )
    assert.equal(unknownPreflight.status, 204)
    assert.equal(unknownPreflight.headers.get('Access-Control-Allow-Origin'), null)
})

test('error responses do not echo secrets from the request URL', async () => {
    const env = {ENABLED_CACHE: 'false', API_TOKEN: 'secret-token', RATE_LIMIT_MAX: '0'}
    const response = await app.request(
        '/api/v1/providers?api_key=topsecret',
        {headers: {authorization: 'Bearer wrong-token'}},
        env,
    )
    assert.equal(response.status, 401)
    const body = await response.text()
    assert.doesNotMatch(body, /topsecret/)
})

test('IMDb is advertised as available on every runtime', async () => {
    const env = {RUNTIME: 'edge', ENABLED_CACHE: 'false'}

    const healthResponse = await app.request('/api/health', {}, env)
    assert.equal(healthResponse.status, 200)
    const health = (await healthResponse.json()) as {
        data: {capabilities: {imdb: boolean; graphql: boolean}}
    }
    assert.equal(health.data.capabilities.imdb, true)
    assert.equal(health.data.capabilities.graphql, true)

    const docsResponse = await app.request('/docs', {headers: {'accept-language': 'zh-CN'}}, env)
    assert.equal(docsResponse.status, 200)
    const html = await docsResponse.text()
    assert.match(html, /imdb: on/)
    assert.doesNotMatch(html, /当前部署的 IMDb 通道不可用/)
    assert.doesNotMatch(html, /badge off">501/)
})

test('OpenAPI and docs match actual error codes and env names', async () => {
    const env = {ENABLED_CACHE: 'false'}

    const specResponse = await app.request('/openapi.json', {}, env)
    assert.equal(specResponse.status, 200)
    const spec = (await specResponse.json()) as {
        paths: Record<string, {get?: {responses: Record<string, {description?: string}>; description?: string}; post?: {responses: Record<string, unknown>}}>
    }

    const detailResponses = spec.paths['/api/v1/{provider}/{id}'].get!.responses
    assert.equal(detailResponses['501']?.description, '缺少必需的配置')
    assert.equal(detailResponses['503']?.description, '上游持续挑战')

    const imdbSearchResponses = spec.paths['/api/v1/imdb/search'].get!.responses
    assert.ok(imdbSearchResponses['401'])
    assert.ok(imdbSearchResponses['429'])
    assert.ok(imdbSearchResponses['501'])
    assert.ok(imdbSearchResponses['504'])

    const challengeResponses = spec.paths['/api/auth/challenge'].get!.responses
    assert.ok(challengeResponses['501'])
    assert.equal(challengeResponses['503'], undefined)

    const sessionResponses = spec.paths['/api/auth/session'].post!.responses
    assert.ok(sessionResponses['501'])

    assert.match(spec.paths['/api/v1/trakt/search'].get!.description ?? '', /TRAKT_API_CLIENT_ID/)
    assert.doesNotMatch(JSON.stringify(spec), /TRAKT_CLIENT_ID|php-backend/)

    const docsResponse = await app.request('/docs', {headers: {'accept-language': 'zh-CN'}}, env)
    assert.equal(docsResponse.status, 200)
    const docsSlashResponse = await app.request('/docs/', {headers: {'accept-language': 'zh-CN'}}, env)
    assert.equal(docsSlashResponse.status, 200)
    const docs = await docsResponse.text()
    assert.match(docs, /TRAKT_API_CLIENT_ID/)
    assert.doesNotMatch(docs, /TRAKT_CLIENT_ID|QQ_COOKIE|php-backend/)
    assert.match(docs, /api \/ graphql \/ html \/ probe \/ backend/)
    assert.match(docs, /private, no-store/)
    assert.match(docs, /public, max-age=TTL\/2, s-maxage=TTL, stale-while-revalidate=TTL/)
    assert.doesNotMatch(docs, /graphql \/ html（豆瓣接口不返回该头）/)
    assert.doesNotMatch(docs, /成功响应 public \+ s-maxage/)
})
