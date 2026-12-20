import {test} from 'node:test'
import assert from 'node:assert/strict'
import {resolveConfig} from '../src/config'
import type {AppConfig} from '../src/types'
import type {HttpClient} from '../src/lib/http'
import {ApiError} from '../src/lib/errors'
import {searchSteam} from '../src/providers/steam'
import {searchTrakt, fetchTrakt} from '../src/providers/trakt'
import {fetchHongguo} from '../src/providers/hongguo'
import {fetchTmdb} from '../src/providers/tmdb'

function jsonResponse(payload: unknown): Response {
    return new Response(JSON.stringify(payload), {
        status: 200,
        headers: {'content-type': 'application/json'},
    })
}

function testConfig(env: Record<string, string> = {}): AppConfig {
    return resolveConfig({ENABLED_CACHE: 'false', ...env})
}

test('Steam search only extracts a year from real release dates', async () => {
    const client: HttpClient = {
        label: 'mock',
        async request() {
            return jsonResponse({
                items: [
                    {id: 1, name: 'Coming Soon', releasedate: 'Coming Soon'},
                    {id: 2, name: 'Dated', releasedate: 'Oct 24, 2024'},
                ],
            })
        },
    }

    const items = await searchSteam(client, testConfig(), 'test', 10)
    assert.equal(items[0].year, '')
    assert.equal(items[1].year, '2024')
})

test('Trakt search rejects a non-array payload as an upstream error', async () => {
    const client: HttpClient = {
        label: 'mock',
        async request() {
            return jsonResponse({error: 'unexpected'})
        },
    }

    await assert.rejects(
        () => searchTrakt(client, testConfig({TRAKT_API_CLIENT_ID: 'client-id'}), 'test', 5),
        (error: unknown) => error instanceof ApiError && error.status === 502,
    )
})

test('Trakt detail maps jobs-based crew, cast and seasons', async () => {
    const client: HttpClient = {
        label: 'mock',
        async request(url) {
            if (url.includes('/seasons')) {
                return jsonResponse([
                    {number: 2, aired_episodes: 8},
                    {number: 1, episode_count: 10},
                    {number: 0, episode_count: 1},
                ])
            }
            if (url.includes('/people')) {
                return jsonResponse({
                    crew: {
                        directing: [
                            {person: {name: 'Director'}, jobs: ['director'], job: 'Producer'},
                            {person: {name: 'Not Director'}, jobs: ['producer'], job: 'director'},
                        ],
                        writing: [
                            {person: {name: 'Writer'}, jobs: ['writer', 'screenplay'], job: 'Producer'},
                            {person: {name: 'Not Writer'}, jobs: ['producer'], job: 'writer'},
                        ],
                        'created by': [{person: {name: 'Creator'}}],
                    },
                    cast: [{person: {name: 'Actor'}, character: 'Hero'}],
                })
            }
            return jsonResponse({
                title: 'Test Show',
                year: 2011,
                runtime: 50,
                aired_episodes: 62,
                ids: {trakt: 1399, slug: 'test-show'},
                rating: 8.5,
                votes: 100,
                genres: ['Drama'],
                overview: 'Overview',
                first_aired: '2011-04-17T01:00:00.000Z',
            })
        },
    }

    const result = (await fetchTrakt(
        client,
        testConfig({TRAKT_API_CLIENT_ID: 'client-id'}),
        'show',
        '1399',
    )) as unknown as Record<string, any>

    assert.deepEqual(result.people.directors, ['Director'])
    assert.deepEqual(result.people.writers, ['Writer'])
    assert.deepEqual(result.people.cast, [{name: 'Actor', character: 'Hero'}])
    assert.deepEqual(result.seasons, [
        {number: 1, episodeCount: 10},
        {number: 2, episodeCount: 8},
    ])
    assert.equal(result.runtime, 50)
    assert.equal(result.aired_episodes, 62)
})

test('Trakt falls back to created by when no writing jobs match', async () => {
    const client: HttpClient = {
        label: 'mock',
        async request(url) {
            if (url.includes('/seasons')) return jsonResponse([])
            if (url.includes('/people')) {
                return jsonResponse({
                    crew: {
                        writing: [{person: {name: 'Producer'}, jobs: ['producer']}],
                        'created by': [{person: {name: 'Creator'}}],
                    },
                })
            }
            return jsonResponse({title: 'Test Movie', ids: {trakt: 550}})
        },
    }

    const result = (await fetchTrakt(
        client,
        testConfig({TRAKT_API_CLIENT_ID: 'client-id'}),
        'movie',
        '550',
    )) as unknown as Record<string, any>

    assert.deepEqual(result.people.writers, ['Creator'])
})

test('Hongguo rejects redirects that leave the host whitelist', async () => {
    const client: HttpClient = {
        label: 'mock',
        async request() {
            return new Response(null, {status: 302, headers: {location: 'https://evil.example/'}})
        },
    }

    await assert.rejects(
        () => fetchHongguo(client, testConfig(), 'https://hongguoduanju.com/detail?series_id=123'),
        (error: unknown) => error instanceof ApiError && error.status === 400,
    )
})

test('Hongguo follows whitelisted redirects', async () => {
    let calls = 0
    const client: HttpClient = {
        label: 'mock',
        async request() {
            calls++
            if (calls === 1) {
                return new Response(null, {status: 302, headers: {location: '/s/abc/'}})
            }
            return new Response(
                'window._ROUTER_DATA = {"loaderData":{"detail_page":{"seriesDetail":{"series_name":"Test"}}}};',
                {status: 200},
            )
        },
    }

    const result = await fetchHongguo(client, testConfig(), 'https://hongguoduanju.com/detail?series_id=123')
    assert.equal(result.title, 'Test')
    assert.equal(calls, 2)
})

test('TMDb skips the extra IMDb rating request for base details', async () => {
    const calls: string[] = []
    const client: HttpClient = {
        label: 'mock',
        async request(url) {
            calls.push(url)
            if (url.includes('p.media-imdb.com')) {
                return new Response('imdb.rating.run({"resource":{"rating":8.8,"ratingCount":2000000}})')
            }
            return jsonResponse({
                id: 550,
                title: 'Fight Club',
                release_date: '1999-10-15',
                vote_average: 8.4,
                vote_count: 100,
                external_ids: {imdb_id: 'tt0137523'},
                credits: {crew: [], cast: []},
            })
        },
    }
    const config = testConfig({TMDB_API_KEY: 'test-key'})

    const base = (await fetchTmdb(client, config, 'movie', '550', {full: false})) as unknown as Record<
        string,
        unknown
    >
    assert.equal(calls.length, 1)
    assert.equal(base.imdb_rating, '')

    calls.length = 0
    const full = (await fetchTmdb(client, config, 'movie', '550')) as unknown as Record<string, unknown>
    assert.equal(calls.length, 2)
    assert.notEqual(full.imdb_rating, '')
})
