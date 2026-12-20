import {test} from 'node:test'
import assert from 'node:assert/strict'
import {generateImdbFormat} from '../src/format/generators'

test('generateImdbFormat returns an empty string for empty data', () => {
    assert.equal(generateImdbFormat({}), '')
})

test('generateImdbFormat omits missing, zero and empty fields', () => {
    const output = generateImdbFormat({
        title: 'Sparse Title',
        year: 0,
        rating: 0,
        vote_count: 0,
        image: '',
        release_date: {year: 0, month: 0, day: 0, country: ''},
    })

    assert.match(output, /Title\s+Sparse Title/)
    assert.doesNotMatch(output, /\[img]/)
    assert.doesNotMatch(output, /\bYear\b/)
    assert.doesNotMatch(output, /\bRating\b/)
    assert.doesNotMatch(output, /\bReleased\b/)
    assert.doesNotMatch(output, /undefined|null|0-00-00/)
})

test('generateImdbFormat degrades incomplete release dates', () => {
    const yearOnly = generateImdbFormat({
        title: 'Date',
        release_date: {year: 2024, month: 0, day: 0, country: ''},
    })
    assert.match(yearOnly, /Released\s+2024\b/)
    assert.doesNotMatch(yearOnly, /2024-00/)

    const monthOnly = generateImdbFormat({
        title: 'Date',
        release_date: {year: 2024, month: 5, day: 0, country: ''},
    })
    assert.match(monthOnly, /Released\s+2024-05\b/)
    assert.doesNotMatch(monthOnly, /2024-05-00/)
})

test('generateImdbFormat formats full data and normalizes people fields', () => {
    const output = generateImdbFormat({
        title: 'Fallback Title',
        original_title: '',
        image: 'https://example.com/poster.jpg',
        year: 2024,
        type: 'tvseries',
        runtime: '45 min',
        rating: 8.5,
        vote_count: 1000,
        origin_country: ['United States'],
        languages: ['English'],
        genres: ['Drama'],
        episodes: 8,
        seasons: [1],
        release_date: {year: 2024, month: 5, day: 1, country: 'Canada'},
        release: [
            {date: 'September 1, 2024', country: 'USA'},
            {date: 'Unknown 2, 2024', country: 'UK'},
        ],
        aka: ['Alt Title', {title: 'Another Title', country: 'UK'}],
        keywords: ['keyword one', '', 'keyword two'],
        directors: ['Director One', {name: 'Director Two'}, null],
        writers: [{name: 'Writer One'}, {person: {name: 'Writer Two'}}, ''],
        cast: [{name: 'Actor One', character: 'Role One'}, 'Actor Two', null],
        plot: 'A plot.',
    })

    assert.match(output, /Title\s+Fallback Title/)
    assert.match(output, /\[img]https:\/\/example\.com\/poster\.jpg\[\/img]/)
    assert.match(output, /Duration\s+45 min/)
    assert.match(output, /Rating\s+8\.5 \/ 10 from 1000 users/)
    assert.match(output, /Released\s+.*2024-05-01 \(Canada\)/)
    assert.match(output, /2024-09-01 \(United States\)/)
    assert.match(output, /Unknown 2, 2024 \(United Kingdom\)/)
    assert.match(output, /Director\s+Director One \/ Director Two/)
    assert.match(output, /Writer\s+Writer One \/ Writer Two/)
    assert.match(output, /Cast\s+Actor One \(Role One\) \/ Actor Two/)
    assert.ok(!output.includes('[object Object]'))
    assert.ok(!output.includes('null'))
})
