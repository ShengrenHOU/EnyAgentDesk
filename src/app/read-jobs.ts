/** Read-only computation uses a reusable worker thread backed by native DSH Jobs for observation and cancellation. */
import { MessageChannel, Worker, type MessagePort } from 'node:worker_threads'
import type { Context } from '@deepseek-ai/cordis'
import type { JobOutcome } from '@deepseek-ai/dsh-jobs'
import type { EvidenceAccess, ReadPage, ReadResults } from './read-models.ts'
import type { Store } from './store.ts'
import type { SourceRegistry } from '../sources/registry.ts'
import type { Trigger } from '../core/model.ts'
import { KV } from '../kv.ts'

declare module '@deepseek-ai/dsh-jobs/view' {
  interface JobKindMap { superagentRead: 'superagent-read' }
}

const DEFAULT_IDLE_MS = 30_000

interface PendingRead {
  readonly id: number
  readonly kind: keyof ReadResults
  readonly at: number
  readonly page: ReadPage | undefined
  readonly assertAccess: () => void
  readonly resolveAccess: (trigger: Trigger) => EvidenceAccess
  readonly finish: (outcome: { ok: true; value: unknown } | { ok: false; error: Error }) => void
}

interface LiveWorker {
  readonly worker: Worker
  readonly port: MessagePort
  readonly signal: Int32Array
  readonly exited: Promise<void>
  current?: PendingRead
  readonly queue: PendingRead[]
  idleTimer?: ReturnType<typeof setTimeout>
  terminated: boolean
}

type WorkerFrame = { id: number; ok: true; value: unknown } | { id: number; ok: false; error: string }

/** Owns a single persistent read worker, coalescing identical in-flight views without caching completed business data. */
export class ReadJobs {
  private readonly active = new Map<keyof ReadResults, { key: string; promise: Promise<ReadResults[keyof ReadResults]> }>()
  private readonly cancel = new Set<() => void>()
  private readonly release: () => void
  private live?: LiveWorker
  private nextRequestId = 0
  private closed = false
  constructor(
    private readonly ctx: Context,
    private readonly store: Store,
    private readonly sources?: SourceRegistry,
    private readonly idleMs = DEFAULT_IDLE_MS,
  ) {
    this.release = ctx.jobs.attachController('Superagent read views')
    this.store.onClose(() => this.closeSync())
  }
  private ensureWorker(): LiveWorker {
    if (this.live && !this.live.terminated) {
      if (this.live.idleTimer) { clearTimeout(this.live.idleTimer); this.live.idleTimer = undefined }
      return this.live
    }
    const source = import.meta.url.endsWith('.ts')
    const { port1, port2 } = new MessageChannel(), shared = new SharedArrayBuffer(8)
    let worker: Worker
    try {
      worker = new Worker(new URL(source ? './read-worker.ts' : './read-worker.js', import.meta.url), {
        workerData: { path: this.store.path, persistent: true, access: { port: port2, signal: shared } },
        transferList: [port2],
        env: {},
        execArgv: source ? ['--experimental-transform-types'] : [],
      })
    } catch (error) {
      port1.close(); port2.close()
      throw error
    }
    const exitDone = Promise.withResolvers<void>()
    const live: LiveWorker = { worker, port: port1, signal: new Int32Array(shared), exited: exitDone.promise, queue: [], terminated: false }
    port1.on('message', (payload: { requestId?: number; trigger: Trigger } | Trigger) => {
      const requestId = 'trigger' in payload && typeof payload.requestId === 'number' ? payload.requestId : undefined
      const trigger = 'trigger' in payload && requestId !== undefined ? payload.trigger : payload as Trigger
      const task = live.current
      try {
        if (!task || (requestId !== undefined && task.id !== requestId)) throw new Error('Stale read access check')
        port1.postMessage({ requestId, value: task.resolveAccess(trigger) })
      } catch (error) {
        port1.postMessage({ requestId, error: error instanceof Error ? error.message : String(error) })
      } finally {
        Atomics.store(live.signal, 0, 1)
        Atomics.notify(live.signal, 0)
      }
    })
    worker.on('message', (frame: WorkerFrame) => {
      const task = live.current
      if (!task || task.id !== frame.id) return
      live.current = undefined
      if (frame.ok) {
        try { task.assertAccess(); task.finish({ ok: true, value: frame.value }) }
        catch (error) { task.finish({ ok: false, error: error instanceof Error ? error : new Error(String(error)) }) }
      } else {
        task.finish({ ok: false, error: new Error(frame.error) })
      }
      this.pumpWorker(live)
    })
    const failAll = (error: Error) => {
      live.terminated = true
      if (this.live === live) this.live = undefined
      if (live.idleTimer) { clearTimeout(live.idleTimer); live.idleTimer = undefined }
      const active = live.current
      live.current = undefined
      const pending = [active, ...live.queue.splice(0)].filter((item): item is PendingRead => item !== undefined)
      for (const task of pending) task.finish({ ok: false, error })
    }
    worker.once('error', error => { failAll(error instanceof Error ? error : new Error(String(error))) })
    worker.once('exit', code => {
      port1.close()
      failAll(new Error(`Read worker exited (${code})`))
      exitDone.resolve()
    })
    this.live = live
    return live
  }
  private pumpWorker(live: LiveWorker): void {
    if (live.terminated || live.current) return
    const next = live.queue.shift()
    if (!next) {
      live.worker.unref(); live.port.unref()
      if (live.idleTimer) clearTimeout(live.idleTimer)
      if (!this.closed && this.idleMs > 0) {
        live.idleTimer = setTimeout(() => {
          if (this.live === live && !live.current && !live.queue.length) void this.retireWorker(live, true)
        }, this.idleMs)
        live.idleTimer.unref()
      }
      return
    }
    if (live.idleTimer) { clearTimeout(live.idleTimer); live.idleTimer = undefined }
    live.current = next
    live.worker.ref(); live.port.ref()
    live.worker.postMessage({ type: 'run', id: next.id, kind: next.kind, at: next.at, page: next.page })
  }
  private async retireWorker(live: LiveWorker, graceful: boolean): Promise<void> {
    live.terminated = true
    if (this.live === live) this.live = undefined
    if (live.idleTimer) { clearTimeout(live.idleTimer); live.idleTimer = undefined }
    if (graceful && !live.current && !live.queue.length) {
      try {
        live.worker.ref()
        live.worker.postMessage({ type: 'close' })
      } catch {
        void live.worker.terminate()
      }
    } else {
      Atomics.store(live.signal, 0, 1)
      Atomics.notify(live.signal, 0)
      void live.worker.terminate()
    }
    await live.exited
  }
  run<K extends keyof ReadResults>(kind: K, page?: ReadPage): Promise<ReadResults[K]> {
    if (this.closed) return Promise.reject(new Error('Read jobs are closed'))
    const key = JSON.stringify([kind, page]), current = this.active.get(kind)
    if (current) return current.key === key ? current.promise as Promise<ReadResults[K]>
      // A failed page does not prevent a different read; each view kind queues at most one active slot.
      : current.promise.then(() => this.run(kind, page), () => this.run(kind, page))
    const result = Promise.withResolvers<ReadResults[K]>(), completion = Promise.withResolvers<JobOutcome>()
    const revision = this.store.get(KV.settings.revision)
    const kinds = new Map(this.sources?.instances().map(instance => [instance.id, this.sources?.kind(instance.id)]))
    const assertAccess = () => {
      const registered = this.sources?.instances() ?? []
      if (revision !== this.store.get(KV.settings.revision) || registered.length !== kinds.size
        || registered.some(instance => this.sources?.kind(instance.id) !== kinds.get(instance.id))) {
        throw new Error('Source configuration changed; reload this view')
      }
    }
    const resolveAccess = (trigger: Trigger): EvidenceAccess => {
      assertAccess()
      if (!this.sources) throw new Error('Evidence reads require the live Source owner')
      const evidence = this.sources.imEvidence(trigger)
      return evidence ? { evidence, header: this.sources.imHeader(trigger) } : {}
    }
    let settled = false
    const jobId = this.ctx.jobs.start({ kind: 'superagent-read', label: `Read ${kind}`, run: () => {
      const live = this.ensureWorker()
      const requestId = ++this.nextRequestId
      const task: PendingRead = {
        id: requestId,
        kind,
        at: Date.now(),
        page,
        assertAccess,
        resolveAccess,
        finish: outcome => {
          if (settled) return
          settled = true
          if (outcome.ok) {
            result.resolve(outcome.value as ReadResults[K])
            completion.resolve({ status: 'completed' })
          } else {
            result.reject(outcome.error)
            const finishJob = () => completion.resolve({ status: 'failed', detail: 'Read model failed' })
            if (live.terminated) void live.exited.then(finishJob)
            else finishJob()
          }
        },
      }
      live.queue.push(task)
      this.pumpWorker(live)
      return {
        done: completion.promise,
        cancel: () => {
          const queuedAt = live.queue.indexOf(task)
          if (queuedAt >= 0) {
            live.queue.splice(queuedAt, 1)
            task.finish({ ok: false, error: new Error('Read worker exited (0)') })
            this.pumpWorker(live)
            return
          }
          if (live.current === task || !live.terminated) void this.retireWorker(live, false)
        },
      }
    } })
    const stop = () => { this.ctx.jobs.kill(jobId, undefined, 'Read view owner is closing') }
    this.cancel.add(stop)
    const promise = result.promise.finally(async () => {
      try {
        await completion.promise
        // Producer cleanup precedes the registry's terminal commit and output drain.
        await this.ctx.jobs.wait(jobId, 10_000)
        this.ctx.jobs.remove(jobId)
      } finally { this.cancel.delete(stop); this.active.delete(kind) }
    })
    this.active.set(kind, { key, promise })
    return promise
  }
  private closeSync(): void {
    if (this.closed) return
    const live = this.live
    if (live && !live.terminated && Atomics.load(live.signal, 1) === 0) {
      if (live.idleTimer) { clearTimeout(live.idleTimer); live.idleTimer = undefined }
      Atomics.store(live.signal, 0, 1)
      Atomics.notify(live.signal, 0)
      try {
        live.worker.postMessage({ type: 'close' })
        if (!live.current) Atomics.wait(live.signal, 1, 0, 2_000)
      } catch { /* worker already exiting */ }
    }
    void this.close()
  }
  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    for (const stop of this.cancel) stop()
    await Promise.allSettled([...this.active.values()].map(current => current.promise))
    if (this.live) await this.retireWorker(this.live, true)
    this.release()
  }
}
