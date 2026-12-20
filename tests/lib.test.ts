import {test} from 'node:test'
import assert from 'node:assert/strict'
import {cookieHeader, mergeCookieHeaders, normalizeCookieHeader, parseCookieString} from '../src/lib/cookie'
import {isSafeCachePath, isSafeCacheSegment, safeCacheSegment} from '../src/lib/cache-key'
import {normalizeDetailId, normalizeImdbId} from '../src/lib/ids'
import {formatUserRating} from '../src/lib/rating-format'
import {redactText, redactUnknown, redactUrl} from '../src/lib/redact'

test('cookie helpers parse, normalize and merge headers', () => {
    assert.deepEqual(parseCookieString('a=1; b=2=3; ; c = 4'), {a: '1', b: '2=3', c: '4'})
    assert.equal(cookieHeader({a: '1', b: '2'}), 'a=1; b=2')
    assert.equal(normalizeCookieHeader(' a=1; b=2 ; a=3 '), 'a=3; b=2')
    assert.equal(mergeCookieHeaders('a=1; b=2', 'b=3; c=4'), 'a=1; b=3; c=4')
})

test('cache key helpers reject traversal segments', () => {
    assert.equal(isSafeCacheSegment('tt0133093'), true)
    assert.equal(isSafeCacheSegment('../secret'), false)
    assert.equal(isSafeCachePath('douban/1292052', 'douban'), true)
    assert.equal(isSafeCachePath('douban/../other/1', 'douban'), false)
    assert.equal(isSafeCachePath('douban/1292052', 'imdb'), false)
    assert.match(safeCacheSegment('../secret'), /^~[0-9a-f]{16}$/)
})

test('id normalization validates and canonicalizes IDs', () => {
    assert.equal(normalizeImdbId('tt0111161'), 'tt0111161')
    assert.equal(normalizeImdbId('111161'), 'tt0111161')
    assert.throws(() => normalizeImdbId('not-an-id'), /无效的 IMDb ID/)
    assert.deepEqual(normalizeDetailId('tmdb', 'movie:550'), {sid: '550', type: 'movie'})
    assert.deepEqual(normalizeDetailId('trakt', 'series:1399'), {sid: '1399', type: 'show'})
    assert.throws(() => normalizeDetailId('tmdb', '550', 'invalid-type'), /不支持的 tmdb 媒体类型/)
})

test('rating formatting matches the public contract', () => {
    assert.equal(formatUserRating(8.5, 1234), '8.5 / 10 from 1,234 users')
    assert.equal(formatUserRating(0, 100), '0.0 / 10 from 0 users')
    assert.equal(formatUserRating('7.25', '2,000'), '7.3 / 10 from 2,000 users')
})

test('redaction removes credentials, query strings and circular references', () => {
    assert.equal(redactUrl('https://user:pass@example.com/path?api_key=secret#frag'), 'https://example.com/path')
    assert.equal(redactText('failed https://api.example.com/v1?api_key=secret&x=1'), 'failed https://api.example.com/v1')
    const value: Record<string, unknown> = {token: 'secret'}
    value.self = value
    const redacted = redactUnknown(value) as Record<string, unknown>
    assert.equal(redacted.token, 'secret')
    assert.equal(redacted.self, '[Circular]')
})
