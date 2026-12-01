import { defineConfig } from 'vite'
import { compileUtilities } from './scripts/tailwind.mjs'

// Keep the checked build usable from Finder, including with networking disabled.
// The development server still uses the normal Vite module graph.
function offlinePage() {
  return {
    name: 'ai-room-offline-page',
    enforce: 'post',
    generateBundle: {
      order: 'post',
      handler(_, bundle) {
        const page = bundle['index.html']
        if (!page || page.type !== 'asset') throw new Error('Vite did not emit index.html')
        // The source index is also a Finder shortcut to this self-contained build.
        let html = String(page.source).replace(/<script id="finder-entry">[\s\S]*?<\/script>/, '')
        const fileName = (url) => url.replace(/^\.\//, '').replace(/^\//, '')
        html = html.replace(/<script\b[^>]*\bsrc="([^"]+)"[^>]*><\/script>/g, (_, url) => {
          const key = fileName(url)
          const chunk = bundle[key]
          if (chunk?.type !== 'chunk' || chunk.imports.length || chunk.dynamicImports.length) {
            throw new Error('The offline entry must consist of one JavaScript chunk')
          }
          delete bundle[key]
          return '<script type="module">' + chunk.code.replace(/<\/script/gi, '<\\/script') + '</script>'
        })
        html = html.replace(/<link\b[^>]*rel="stylesheet"[^>]*href="([^"]+)"[^>]*>/g, (_, url) => {
          const key = fileName(url)
          const css = bundle[key]
          if (css?.type !== 'asset') throw new Error('Missing local stylesheet')
          delete bundle[key]
          return '<style>' + String(css.source).replace(/<\/style/gi, '<\\/style') + '</style>'
        })
        // All production resources are embedded, including styles and icons.
        const policy =
          "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; connect-src 'none'; base-uri 'none'; form-action 'none'"
        page.source = html.replace(
          '<head>',
          '<head><meta http-equiv="Content-Security-Policy" content="' + policy + '">'
        )
      },
    },
  }
}

function localUtilities() {
  const id = 'virtual:ai-room-utilities.css'
  return {
    name: 'ai-room-tailwind',
    resolveId(source) {
      if (source === id) return '\0' + id
    },
    async load(source) {
      if (source === '\0' + id) return await compileUtilities()
    },
    handleHotUpdate(ctx) {
      if (ctx.file.includes('/src/ui/')) {
        const css = ctx.server.moduleGraph.getModuleById('\0' + id)
        if (css) return [...ctx.modules, css]
      }
    },
  }
}

export default defineConfig({
  base: './',
  plugins: [localUtilities(), offlinePage()],
  server: { host: '127.0.0.1' },
  preview: { host: '127.0.0.1' },
  build: { target: 'es2022', modulePreload: false, cssCodeSplit: false, assetsInlineLimit: 65536 },
  test: { include: ['tests/**/*.test.ts'], environment: 'node' },
})
