import { writeFile } from 'node:fs/promises'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { build } from 'vite'
import offlineConfig from '../../vite.config.mjs'

const root = fileURLToPath(new URL('.', import.meta.url))
const tsc = fileURLToPath(new URL('../../node_modules/typescript/bin/tsc', import.meta.url))
execFileSync(process.execPath, [tsc, '--project', 'tsconfig.json'], { cwd: root, stdio: 'inherit' })

// Reuse the accepted standalone HTML bundler. Finder loads all styles and scripts
// from this page, with network connections disabled by its content security policy.
const result = await build({
  ...offlineConfig,
  configFile: false,
  root,
  cacheDir: '.vite-cache',
  envDir: false,
  publicDir: false,
  build: { ...offlineConfig.build, write: false },
})

const page = result.output.find(asset => asset.fileName === 'index.html')
if (page?.type !== 'asset') throw new Error('Missing local preview')
await writeFile(new URL('./review.html', import.meta.url), page.source)
