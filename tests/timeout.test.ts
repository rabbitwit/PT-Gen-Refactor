import {test} from 'node:test'
import assert from 'node:assert/strict'
import {createServer} from 'node:http'
import type {AddressInfo} from 'node:net'
import {fetchWithTimeout, isTimeoutError} from '../src/lib/timeout'

test('fetchWithTimeout aborts while reading a slow response body', async () => {
    const server = createServer((_request, response) => {
        response.writeHead(200, {'content-type': 'application/json'})
        response.write('{"partial":')
        const timer = setTimeout(() => response.end('true}'), 400)
        response.on('close', () => clearTimeout(timer))
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))

    try {
        const {port} = server.address() as AddressInfo
        const response = await fetchWithTimeout(`http://127.0.0.1:${port}/slow`, {}, 80)
        await assert.rejects(
            () => response.text(),
            (error: unknown) =>
                isTimeoutError(error) || (error instanceof Error && error.name === 'TimeoutError'),
        )
    } finally {
        server.closeAllConnections?.()
        await new Promise<void>((resolve) => server.close(() => resolve()))
    }
})

test('fetchWithTimeout returns a response body completed within timeout', async () => {
    const server = createServer((_request, response) => {
        response.writeHead(200, {'content-type': 'application/json'})
        response.end('{"ok":true}')
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))

    try {
        const {port} = server.address() as AddressInfo
        const response = await fetchWithTimeout(`http://127.0.0.1:${port}/fast`, {}, 500)
        assert.deepEqual(await response.json(), {ok: true})
    } finally {
        server.closeAllConnections?.()
        await new Promise<void>((resolve) => server.close(() => resolve()))
    }
})
