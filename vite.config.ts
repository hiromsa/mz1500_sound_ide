import fs from 'node:fs'
import path from 'node:path'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import { defineConfig, type Plugin } from 'vitest/config'

function gmWorkbenchDevPlugin(): Plugin {
  const rootDir = import.meta.dirname
  const wavDir = path.join(rootDir, '.workbench', 'gm_wavs')
  const catalogPath = path.join(rootDir, 'src', 'core', 'fm', 'gmWorkbenchCatalog.json')

  return {
    name: 'gm-workbench-dev-plugin',
    configureServer(server) {
      server.middlewares.use('/__gm_workbench/wav/', (req, res, next) => {
        const rawName = (req.url || '').split('?')[0].replace(/^\/+/, '')
        const safeName = path.basename(rawName)
        if (!safeName || safeName !== rawName) {
          res.statusCode = 400
          res.end('Invalid filename')
          return
        }
        const filePath = path.join(wavDir, safeName)
        if (!fs.existsSync(filePath)) {
          next()
          return
        }
        res.setHeader('Content-Type', 'audio/wav')
        res.setHeader('Cache-Control', 'no-store')
        fs.createReadStream(filePath).pipe(res)
      })

      server.middlewares.use('/__gm_workbench/catalog', (req, res) => {
        if (req.method === 'GET') {
          if (!fs.existsSync(catalogPath)) {
            res.setHeader('Content-Type', 'application/json')
            res.end(JSON.stringify({ version: 1, generatedAt: '', items: [] }))
            return
          }
          res.setHeader('Content-Type', 'application/json')
          res.setHeader('Cache-Control', 'no-store')
          fs.createReadStream(catalogPath).pipe(res)
          return
        }
        if (req.method === 'POST') {
          const chunks: Buffer[] = []
          req.on('data', (c: Buffer) => chunks.push(c))
          req.on('end', () => {
            try {
              const body = Buffer.concat(chunks).toString('utf8')
              const parsed = JSON.parse(body)
              fs.writeFileSync(catalogPath, JSON.stringify(parsed, null, 2), 'utf8')
              res.setHeader('Content-Type', 'application/json')
              res.end(JSON.stringify({ ok: true }))
            } catch (err) {
              res.statusCode = 400
              res.end(String(err))
            }
          })
          return
        }
        res.statusCode = 405
        res.end('Method Not Allowed')
      })
    },
  }
}

// https://vite.dev/config/
export default defineConfig({
  // GitHub Pages (https://hiromsa.github.io/mz1500_sound_ide/) 向けのサブパス設定
  base: '/mz1500_sound_ide/',
  assetsInclude: ['**/*.wasm'],
  optimizeDeps: {
    exclude: ['tetorica-fm2612'],
  },
  plugins: [react(), tailwindcss(), gmWorkbenchDevPlugin()],
  test: {
    // 単体テストは src/ 配下のみを対象とする。
    // tools/qdf-probe の実測プローブ (.qdf / .bin を tools/cs-probe/out/ へ書き込む) は
    // `npm run test:probe` で明示実行する (vitest.probe.config.ts)。
    include: ['src/**/*.test.{ts,tsx}'],
  },
})
