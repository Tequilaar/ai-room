import { writeFile } from 'node:fs/promises'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { build } from 'vite'
import offlineConfig from '../../vite.config.mjs'

const root = fileURLToPath(new URL('.', import.meta.url))
const tsc = fileURLToPath(new URL('../../node_modules/typescript/bin/tsc', import.meta.url))
execFileSync(process.execPath, [tsc, '--project', 'tsconfig.json'], { cwd: root, stdio: 'inherit' })

// The Finder shortcut has no module URL for Chrome's file:// preloader to fetch.
// Supply the source entry only to Vite, then inline its output using the existing bundler.
const result = await build({
  ...offlineConfig,
  plugins: [{
    name: 'delegation-build-entry',
    transformIndexHtml: {
      order: 'pre',
      handler: html => html.replace('</body>', '<script type="module" src="./main.tsx"></script></body>'),
    },
  }, ...offlineConfig.plugins],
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
