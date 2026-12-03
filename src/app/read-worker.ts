/** Read-only SQLite worker supporting both persistent pooled requests and standalone one-shot verification. */
import { MessagePort, parentPort, receiveMessageOnPort, workerData } from 'node:worker_threads'
import { z } from 'zod'
import { Store } from './store.ts'
import { readModel, type EvidenceAccess, type ReadAccess } from './read-models.ts'

const KindSchema = z.enum(['stats', 'lines', 'matters', 'production', 'history', 'evidence', 'line'])
const PageSchema = z.object({
  before: z.number().int().positive().optional(),
  limit: z.number().int().min(1).max(100).optional(),
  active: z.boolean().optional(),
  unresolved: z.boolean().optional(),
  id: z.string().min(1).optional(),
  target: z.object({ kind: z.enum(['ticket', 'line']), id: z.string().min(1) }).optional(),
}).optional()
const AccessSchema = z.object({
  port: z.instanceof(MessagePort),
  signal: z.instanceof(SharedArrayBuffer),
}).optional()

const InitSchema = z.union([
  z.object({ path: z.string(), persistent: z.literal(true), access: AccessSchema }),
  z.object({ path: z.string(), kind: KindSchema, at: z.number().int(), page: PageSchema, access: AccessSchema }),
])

const RequestSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('close') }),
  z.object({ type: z.literal('run'), id: z.number().int().positive(), kind: KindSchema, at: z.number().int(), page: PageSchema }),
])

const ACCESS_TIMEOUT_MS = 15_000

const init = InitSchema.parse(workerData)
if (!parentPort) throw new Error('Read worker requires its parent channel')
const channel = parentPort
const store = new Store(init.path, () => {}, () => {}, { readOnly: true })

function makeAccess(requestId?: number): ReadAccess {
  const grants = new Map<string, EvidenceAccess>()
  return trigger => {
    if (!init.access) throw new Error('Evidence reads require the live Source owner')
    const current = grants.get(trigger.id)
    if (current) return current
    // Drain any stale reply left by an aborted request before issuing a new synchronous check.
    while (receiveMessageOnPort(init.access.port) !== undefined) { /* discard stale frame */ }
    const signal = new Int32Array(init.access.signal)
    Atomics.store(signal, 0, 0)
    init.access.port.postMessage(requestId === undefined ? trigger : { requestId, trigger })
    const waited = Atomics.wait(signal, 0, 0, ACCESS_TIMEOUT_MS)
    if (waited === 'timed-out') throw new Error('Source access check timed out')
    let reply: { requestId?: number; value?: EvidenceAccess; error?: string } | undefined
    for (;;) {
      const envelope = receiveMessageOnPort(init.access.port)
      if (!envelope) break
      const candidate = envelope.message as { requestId?: number; value?: EvidenceAccess; error?: string }
      if (requestId === undefined || candidate.requestId === requestId) { reply = candidate; break }
    }
    if (!reply) throw new Error('Source owner did not acknowledge the access check')
    if (typeof reply.error === 'string') throw new Error(reply.error)
    const value = reply.value ?? {}
    grants.set(trigger.id, value)
    return value
  }
}

function executeOne(kind: z.infer<typeof KindSchema>, at: number, page: z.infer<typeof PageSchema>, requestId?: number) {
  let inTx = false
  try {
    store.db.exec('BEGIN')
    inTx = true
    const value = readModel(store, kind, at, page, makeAccess(requestId))
    store.db.exec('COMMIT')
    inTx = false
    return { ok: true as const, value }
  } catch (error) {
    if (inTx) { try { store.db.exec('ROLLBACK') } catch { /* connection closing */ } }
    return { ok: false as const, error: error instanceof Error ? error.message : String(error) }
  }
}

if ('persistent' in init) {
  let closed = false
  const shutdown = () => {
    if (closed) return
    closed = true
    try { store.close() } finally {
      if (init.access && init.access.signal.byteLength >= 8) {
        const state = new Int32Array(init.access.signal)
        Atomics.store(state, 1, 1)
        Atomics.notify(state, 1)
      }
      init.access?.port.close()
      channel.close()
    }
  }
  channel.on('message', (raw: unknown) => {
    if (closed) return
    const message = RequestSchema.parse(raw)
    if (message.type === 'close') { shutdown(); return }
    const outcome = executeOne(message.kind, message.at, message.page, message.id)
    channel.postMessage({ id: message.id, ...outcome })
  })
} else {
  try {
    channel.postMessage(executeOne(init.kind, init.at, init.page))
  } finally {
    store.close()
    init.access?.port.close()
    channel.close()
  }
}
