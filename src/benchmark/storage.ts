import type { BenchmarkRun } from './types'

const KEY = 'culling-benchmarks-v1'
/** Served by the `benchmark-files` plugin in `vite.config.ts` (dev and preview servers only). */
const ROUTE = '/__benchmarks'

const readLocal = (): BenchmarkRun[] => {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(KEY) ?? '[]')
    return Array.isArray(parsed) ? (parsed as BenchmarkRun[]) : []
  } catch {
    return []
  }
}

const newestFirst = (runs: BenchmarkRun[]) => runs.sort((a, b) => b.createdAt - a.createdAt)

const putFile = async (run: BenchmarkRun): Promise<boolean> => {
  try {
    const response = await fetch(`${ROUTE}/${run.id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(run),
    })
    return response.ok
  } catch {
    return false
  }
}

/**
 * Saved runs, newest first. With the dev or preview server they are JSON files in the repository's
 * `benchmarks/` folder (one per run); a static build has no server to write them, so it falls back to
 * localStorage. `getSnapshot` is stable between changes (for useSyncExternalStore).
 */
class BenchmarkStorage {
  private runs: BenchmarkRun[] = newestFirst(readLocal())
  private listeners = new Set<() => void>()
  /** True once the server answered with the runs on disk. */
  private files = false
  private readonly ready = this.connect()

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  getSnapshot = (): BenchmarkRun[] => this.runs

  /** Returns an error message, or null when saved. */
  async save(run: BenchmarkRun): Promise<string | null> {
    await this.ready
    if (this.files) {
      if (!(await putFile(run))) {
        return 'Could not save: the dev server did not write the file. Is it still running?'
      }
    }
    const next = [run, ...this.runs.filter((r) => r.id !== run.id)]
    if (!this.files) {
      try {
        localStorage.setItem(KEY, JSON.stringify(next))
      } catch {
        return 'Could not save: browser storage is full or unavailable. Delete older runs and try again.'
      }
    }
    this.runs = next
    this.emit()
    return null
  }

  remove(id: string): void {
    const next = this.runs.filter((r) => r.id !== id)
    if (this.files) {
      fetch(`${ROUTE}/${id}`, { method: 'DELETE' }).catch(() =>
        console.warn(`Could not delete benchmark ${id} from disk.`),
      )
    } else {
      try {
        localStorage.setItem(KEY, JSON.stringify(next))
      } catch {
        /* keep the in-memory list consistent with what the user asked for */
      }
    }
    this.runs = next
    this.emit()
  }

  /** Loads the runs on disk and moves the ones still in localStorage (saved before the folder existed) there. */
  private async connect(): Promise<void> {
    let onDisk: BenchmarkRun[]
    try {
      const response = await fetch(ROUTE)
      // A static host answers 404, and the dev server's SPA fallback would answer with index.html.
      if (!response.ok || !response.headers.get('Content-Type')?.includes('application/json'))
        return
      const parsed: unknown = await response.json()
      if (!Array.isArray(parsed)) return
      onDisk = parsed as BenchmarkRun[]
    } catch {
      return
    }
    this.files = true

    const known = new Set(onDisk.map((r) => r.id))
    const local = readLocal().filter((r) => !known.has(r.id))
    const moved = await Promise.all(local.map(putFile))
    if (moved.every(Boolean)) {
      try {
        localStorage.removeItem(KEY)
      } catch {
        /* nothing to clean up */
      }
    }
    this.runs = newestFirst([...onDisk, ...local])
    this.emit()
  }

  private emit(): void {
    for (const listener of this.listeners) listener()
  }
}

export const benchmarkStorage = new BenchmarkStorage()
