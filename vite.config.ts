import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { join } from 'node:path'
import { defineConfig, type Plugin } from 'vite'

// The CAD dataset is multi-GB, so `public/` is copied into the build by hand, minus `data/cad`.
const copyPublicWithoutCadData = (): Plugin => {
  let outDir = 'dist'
  return {
    name: 'copy-public-without-cad-data',
    apply: 'build',
    config: () => ({ build: { copyPublicDir: false } }),
    configResolved: (config) => {
      outDir = config.build.outDir
    },
    closeBundle: () => {
      if (!existsSync('public')) return
      cpSync('public', outDir, {
        recursive: true,
        filter: (source) => !source.replaceAll('\\', '/').endsWith('data/cad'),
      })
    },
  }
}

const BENCHMARK_DIR = 'benchmarks'
const BENCHMARK_ROUTE = '/__benchmarks'

// Saved benchmark runs are kept as one JSON file each in `benchmarks/`, so they can be versioned with the
// code. A page cannot write to disk, so the dev and preview servers do it for `src/benchmark/storage.ts`:
// GET lists every run, PUT /<id> writes one, DELETE /<id> removes it.
const benchmarkFiles = (): Plugin => {
  const pad = (n: number) => String(n).padStart(2, '0')
  // <local date>_<local time>_<scenario>_<id>.json: sorts by time and is found again by its id.
  const fileName = (run: { id: string; createdAt: number; scenario: string }) => {
    const d = new Date(run.createdAt)
    const date = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
    const time = `${pad(d.getHours())}-${pad(d.getMinutes())}-${pad(d.getSeconds())}`
    const scenario = String(run.scenario).replace(/[^a-z0-9]+/gi, '-')
    return `${date}_${time}_${scenario}_${run.id}.json`
  }
  const files = () =>
    existsSync(BENCHMARK_DIR) ? readdirSync(BENCHMARK_DIR).filter((f) => f.endsWith('.json')) : []
  const remove = (id: string) => {
    for (const file of files()) {
      if (file.endsWith(`_${id}.json`)) rmSync(join(BENCHMARK_DIR, file))
    }
  }

  const handle = (req: IncomingMessage, res: ServerResponse, next: () => void) => {
    const send = (status: number, body: unknown) => {
      res.statusCode = status
      res.setHeader('Content-Type', 'application/json')
      res.end(JSON.stringify(body))
    }
    const fail = (error: unknown) => send(500, { error: String(error) })
    // The route prefix is already stripped: '/' is the collection, '/<id>' one run.
    const id = (req.url ?? '/').split('?')[0].slice(1)
    try {
      if (req.method === 'GET' && id === '') {
        const runs: unknown[] = []
        for (const file of files()) {
          try {
            runs.push(JSON.parse(readFileSync(join(BENCHMARK_DIR, file), 'utf8')))
          } catch {
            console.warn(`[benchmarks] skipping unreadable ${file}`)
          }
        }
        return send(200, runs)
      }
      if (!/^[a-z0-9-]+$/i.test(id)) return send(400, { error: 'Invalid run id.' })
      if (req.method === 'DELETE') {
        remove(id)
        return send(200, {})
      }
      if (req.method === 'PUT') {
        let body = ''
        req.setEncoding('utf8')
        req.on('data', (chunk: string) => (body += chunk))
        req.on('error', fail)
        req.on('end', () => {
          try {
            const run = JSON.parse(body)
            if (run?.id !== id || typeof run.createdAt !== 'number') {
              return send(400, { error: 'Body is not the run named in the URL.' })
            }
            mkdirSync(BENCHMARK_DIR, { recursive: true })
            remove(id)
            const file = fileName(run)
            writeFileSync(join(BENCHMARK_DIR, file), `${JSON.stringify(run, null, 2)}\n`)
            send(200, { file: `${BENCHMARK_DIR}/${file}` })
          } catch (error) {
            fail(error)
          }
        })
        return
      }
      next()
    } catch (error) {
      fail(error)
    }
  }

  return {
    name: 'benchmark-files',
    configureServer: (server) => {
      server.middlewares.use(BENCHMARK_ROUTE, handle)
    },
    configurePreviewServer: (server) => {
      server.middlewares.use(BENCHMARK_ROUTE, handle)
    },
  }
}

export default defineConfig({
  base: './',
  plugins: [copyPublicWithoutCadData(), benchmarkFiles()],
})
