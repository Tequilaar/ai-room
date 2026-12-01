import { readdir, readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { runInNewContext } from 'node:vm'

const uiDirectory = fileURLToPath(new URL('../src/ui/', import.meta.url))
const require = createRequire(import.meta.url)
const version = '3.4.17'

async function readUiSources() {
  const names = await readdir(uiDirectory, { recursive: true })
  return Promise.all(
    names
      .filter((name) => /\.tsx?$/.test(name))
      .sort()
      .map((name) => readFile(path.join(uiDirectory, name), 'utf8'))
  )
}

function packageCompiler() {
  let manifest
  try {
    manifest = require.resolve('tailwindcss/package.json')
  } catch (error) {
    if (error.code === 'MODULE_NOT_FOUND') return null
    throw error
  }
  if (require(manifest).version !== version) return null
  const tailwind = require('tailwindcss')
  const postcss = createRequire(manifest)('postcss')
  return async (sources) => {
    const config = {
      content: sources.map((raw) => ({ raw, extension: 'tsx' })),
      corePlugins: { preflight: false },
    }
    const result = await postcss([tailwind(config)]).process('@tailwind base; @tailwind utilities;', {
      from: undefined,
    })
    return result.css
  }
}

async function installedBrowserBundle() {
  if (process.env.AI_ROOM_TAILWIND_SOURCE) return path.resolve(process.env.AI_ROOM_TAILWIND_SOURCE)
  const extensions = path.join(homedir(), '.vscode', 'extensions')
  const names = await readdir(extensions).catch((error) => {
    if (error.code === 'ENOENT') return []
    throw error
  })
  for (const name of names
    .filter((name) => name.startsWith('openai.chatgpt-'))
    .sort()
    .reverse()) {
    const assets = path.join(extensions, name, 'webview', 'assets')
    const files = await readdir(assets).catch((error) => {
      if (error.code === 'ENOENT') return []
      throw error
    })
    const file = files.find((file) => /^offline-tailwind-[\w-]+\.js$/.test(file))
    if (file) return path.join(assets, file)
  }
  throw new Error(
    `找不到本地 Tailwind CSS ${version}。请通过 AI_ROOM_TAILWIND_SOURCE 指定现有离线浏览器构建。`
  )
}

async function compileBrowserBundle(sources) {
  const file = await installedBrowserBundle()
  const contents = await readFile(file, 'utf8')
  const isModule = /\bexport\s*\{[^}]*\bofflineTailwind\b[^}]*\}/.test(contents)
  const program = isModule ? (await import(pathToFileURL(file).href)).offlineTailwind : contents
  if (typeof program !== 'string' || !program.includes(`"${version}"`)) {
    throw new Error(`指定的本地文件不含 Tailwind ${version} 浏览器构建：${file}`)
  }

  // The browser compiler reads classList and writes a style node. Supply
  // those two surfaces at build time so the preview needs only static CSS.
  const candidates = new Set(sources.flatMap((source) => source.replaceAll('${', ' ').split(/[\s"'`]+/u)))
  const root = {}
  let onMutation
  let stylesheet
  const document = {
    documentElement: root,
    body: {},
    head: {
      append(node) {
        stylesheet = node
        node.isConnected = true
      },
    },
    createElement() {
      return {}
    },
    querySelectorAll(selector) {
      return selector === '[class]' ? [{ classList: candidates }] : []
    },
  }
  class MutationObserver {
    constructor(callback) {
      this.callback = callback
    }
    observe(target) {
      if (target === root) onMutation = this.callback
    }
  }
  const context = {
    document,
    MutationObserver,
    URL,
    URLSearchParams,
    TextEncoder,
    TextDecoder,
    setTimeout,
    clearTimeout,
    console: {
      ...console,
      warn(...args) {
        // The offline bundle emits this advisory when loaded even at build time.
        if (!String(args[0]).startsWith('cdn.tailwindcss.com should not be used in production'))
          console.warn(...args)
      },
    },
  }
  context.window = context
  context.self = context
  runInNewContext(program, context, { filename: 'local-tailwind.js' })
  // Configure before the first DOM scan, without triggering a second render
  // through the browser adapter's reactive setter.
  Object.defineProperty(context.tailwind.config, 'corePlugins', {
    enumerable: true,
    configurable: true,
    value: { preflight: false },
  })
  await onMutation([])
  if (typeof stylesheet?.textContent !== 'string') throw new Error('本地 Tailwind 编译未生成样式')
  return stylesheet.textContent
}

export async function compileUtilities() {
  const sources = await readUiSources()
  const compile = packageCompiler() ?? compileBrowserBundle
  return compile(sources)
}
