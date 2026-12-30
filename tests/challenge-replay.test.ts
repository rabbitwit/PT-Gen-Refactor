import {test} from 'node:test'
import assert from 'node:assert/strict'
import {createChallenge, verifyChallenge} from '../src/lib/session'

async function solve(challenge: string, difficulty: number): Promise<string> {
    const encoder = new TextEncoder()
    for (let index = 0; index < 100_000; index++) {
        const solution = String(index)
        const digest = new Uint8Array(
            await crypto.subtle.digest('SHA-256', encoder.encode(`${challenge}:${solution}`)),
        )
        let bits = 0
        for (const byte of digest) {
            if (byte === 0) {
                bits += 8
                continue
            }
            bits += Math.clz32(byte) - 24
            break
        }
        if (bits >= difficulty) return solution
    }
    throw new Error('failed to solve test challenge')
}

test('verifyChallenge accepts a valid solution once and rejects replays in memory', async () => {
    const secret = 'test-secret'
    const issued = await createChallenge(secret, 1, 120)
    const solution = await solve(issued.challenge, issued.difficulty)

    assert.equal(await verifyChallenge(secret, issued.challenge, solution), true)
    assert.equal(await verifyChallenge(secret, issued.challenge, solution), false)
})

test('verifyChallenge rejects an expired challenge', async () => {
    const secret = 'test-secret'
    const issued = await createChallenge(secret, 1, -1)
    const solution = await solve(issued.challenge, issued.difficulty)

    assert.equal(await verifyChallenge(secret, issued.challenge, solution), false)
})
