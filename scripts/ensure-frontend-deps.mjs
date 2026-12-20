import {existsSync} from 'node:fs'
import {spawnSync} from 'node:child_process'
import {dirname, join} from 'node:path'
import {fileURLToPath} from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
if (existsSync(join(root, 'frontend', 'node_modules', 'vite'))) process.exit(0)

const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm'
const command = existsSync(join(root, 'frontend', 'package-lock.json')) ? 'ci' : 'install'
const result = spawnSync(npm, ['--prefix', 'frontend', command, '--include=dev', '--no-audit', '--no-fund'], {
    cwd: root,
    stdio: 'inherit',
    shell: true,
})
process.exit(result.status ?? 1)
