import {test} from 'node:test'
import assert from 'node:assert/strict'
import {normalizeFetchError} from '../src/imdb/service'
import {ErrorCode, toApiError} from '../src/lib/errors'

test('unknown errors do not expose internal messages', () => {
    const internalMessage = 'connect ECONNREFUSED internal-db:5432'

    const normalized = normalizeFetchError(new Error(internalMessage))
    assert.equal(normalized.symbol, ErrorCode.INTERNAL_ERROR)
    assert.equal(normalized.status, 500)
    assert.equal(normalized.message, '服务内部错误')
    assert.doesNotMatch(normalized.message, /ECONNREFUSED|internal-db/)

    const nonError = normalizeFetchError(internalMessage)
    assert.equal(nonError.message, '服务内部错误')

    const fallback = toApiError(new Error(internalMessage))
    assert.equal(fallback.message, '服务内部错误')
})
