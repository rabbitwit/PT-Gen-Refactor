import {readdirSync} from 'node:fs'
import {spawnSync} from 'node:child_process'

const testDir = 'tests'
const files = readdirSync(testDir)
    .filter((name) => name.endsWith('.test.ts'))
    .sort()
    .map((name) => `${testDir}/${name}`)

if (files.length === 0) {
    console.error('No test files found in tests/')
    process.exit(1)
}

const result = spawnSync(process.execPath, ['--import', 'tsx', '--test', ...files], {
    stdio: 'inherit',
})

process.exit(result.status ?? 1)
