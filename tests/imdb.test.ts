import {test} from 'node:test'
import assert from 'node:assert/strict'
import {fetchTitle} from '../src/imdb/service'
import {cookieHeaderFromResponse, isChallengeResponse, resetChallengeState} from '../src/imdb/waf'
import type {HttpClient} from '../src/lib/http'
import type {AppConfig} from '../src/types'

const config = {
    runtime: 'node',
    canUseBrowser: false,
    imdbCookie: 'aws-waf-token=test',
    imdbWafToken: '',
    imdbBackendUrls: [],
    requestTimeoutMs: 5_000,
    htmlTimeoutMs: 5_000,
    castLeadLimit: 10,
    castSupportingLimit: 20,
    castVoiceLimit: 5,
} as unknown as AppConfig

function htmlPage(title: string): string {
    const nextData = {
        props: {
            pageProps: {
                aboveTheFoldData: {titleText: {text: title}},
            },
        },
    }
    return `<html lang="en"><script id="__NEXT_DATA__" type="application/json">${JSON.stringify(nextData)}</script></html>`
}

function makeClient(onHtml: (count: number) => Response): {client: HttpClient; htmlRequests: () => number} {
    let htmlCount = 0
    const client: HttpClient = {
        label: 'mock',
        async request(url: string) {
            if (url.includes('www.imdb.com/title/')) {
                htmlCount += 1
                return onHtml(htmlCount)
            }
            return new Response('graphql failed', {status: 500})
        },
    }
    return {client, htmlRequests: () => htmlCount}
}

test('WAF challenge detection and cookie extraction', () => {
    assert.equal(isChallengeResponse(202, ''), true)
    assert.equal(isChallengeResponse(200, 'window.gokuProps = {}'), true)
    assert.equal(
        isChallengeResponse(200, '<script id="__NEXT_DATA__">window.gokuProps</script>'),
        false,
    )
    assert.equal(isChallengeResponse(403, 'forbidden'), false)

    const headers = new Headers()
    headers.append('set-cookie', 'a=1; Path=/')
    headers.append('set-cookie', 'b=2; HttpOnly')
    assert.equal(cookieHeaderFromResponse(new Response(null, {headers})), 'a=1; b=2')
})

test('HTML fallback does not register duplicate retry channels', async () => {
    resetChallengeState()
    const failing = makeClient(() => new Response('server error', {status: 500}))
    const originalWarn = console.warn
    console.warn = () => undefined
    try {
        await assert.rejects(() => fetchTitle(failing.client, config, 'tt0133093', {full: false}))
        assert.equal(failing.htmlRequests(), 1)
    } finally {
        console.warn = originalWarn
    }
})

test('HTML fallback retries once after a WAF challenge', async () => {
    resetChallengeState()
    const recovering = makeClient((count) =>
        count === 1
            ? new Response('window.gokuProps = {}', {status: 202})
            : new Response(htmlPage('Recovered Title'), {status: 200}),
    )
    const originalWarn = console.warn
    console.warn = () => undefined
    try {
        const result = await fetchTitle(recovering.client, config, 'tt0133093', {full: false})
        assert.equal(result.source, 'html')
        assert.equal(result.data.title, 'Recovered Title')
        assert.equal(recovering.htmlRequests(), 2)
    } finally {
        console.warn = originalWarn
    }
})
