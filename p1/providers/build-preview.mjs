import { readFile, writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { build } from 'vite'

const root = fileURLToPath(new URL('.', import.meta.url))
const template = await readFile(new URL('./preview.template.html', import.meta.url), 'utf8')
const sourceTag = /<script type="module" id="entry">([\s\S]*?)<\/script>/
const source = template.match(sourceTag)?.[1]
if (!source) throw new Error('Missing inline entry script')
const entry = fileURLToPath(new URL('./preview-entry.mjs', import.meta.url))
const bundle = await build({
  configFile: false, root, envDir: false, publicDir: false,
  logLevel: 'silent',
  plugins: [{
    name: 'inline-preflight-entry',
    resolveId(id) { return id === entry ? id : null },
    load(id) { return id === entry ? source : null },
  }],
  build: {
    lib: { entry, name: 'ProviderPreflight', formats: ['iife'] },
    write: false, minify: false, target: 'es2022', modulePreload: false,
  },
})
const files = (Array.isArray(bundle) ? bundle : [bundle]).flatMap(result => result.output)
if (files.length !== 1 || files[0].type !== 'chunk' || files[0].imports.length || files[0].dynamicImports.length) {
  throw new Error('Expected one self-contained browser script')
}
const script = files[0].code.replace(/<\/script/gi, '<\\/script')
await writeFile(new URL('./index.html', import.meta.url),
  template.replace(sourceTag, () => '<script>' + script + '</script>'))
