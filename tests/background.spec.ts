/** A worker's background work in DSH: waiting for its shell jobs and subagents, and stopping them. */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { expect, it, vi } from 'vitest'
import { hasLiveSubagents, stopBackground, stopSubagents, untilQuiet } from '../src/executor/background.ts'
import { DshExecutor, type ExecutorHost } from '../src/executor/dsh.ts'
import type { Ticket } from '../src/core/index.ts'
import { jobRegistry } from './fixtures/host.ts'

/** A context with DSH's job registry and subagents, and an idle worker agent with one live subagent, `child-1`. */
function setup(waitForChildren: (agent: Agent) => Promise<boolean>, drainChildren: () => Promise<void> = async () => {}) {
  const jobs = jobRegistry()
  const agent = { id: 'worker-t1', status: 'idle', whenIdle: async () => {}, inbox: { nextTurn: [], nextStep: [] }, cancel: vi.fn() } as unknown as
    Agent & { status: string; cancel: ReturnType<typeof vi.fn> }
  const subagents = { waitForChildren: vi.fn(waitForChildren), listChildren: async () => [{ id: 'child-1' }], drainChildren: vi.fn(drainChildren) }
  const services: Record<string, unknown> = { jobs: jobs.service, subagents }
  const ctx = { get: (name: string) => services[name], agents: { get: () => agent } } as unknown as Context
  return { ctx, agent, jobs, subagents }
}

it('joins native tree work and interrupts the active descendant without closing admission', async () => {
  const { ctx, agent } = setup(async () => false)
  const tree = { waitForTreeWork: vi.fn(async () => false), capacityOf: () => ({ running: 1 }), listDescendants: async () => [{ kind: 'child', id: 'active', activity: 'running' }, { kind: 'child', id: 'old', activity: 'inactive' }], interrupt: vi.fn() }
  const host = { get: (name: string) => name === 'subagents' ? tree : ctx.get(name), agents: { get: () => undefined } } as unknown as Context
  expect(await hasLiveSubagents(host, agent)).toBe(true)
  await untilQuiet(host, agent, new AbortController().signal)
  expect(tree.waitForTreeWork).toHaveBeenCalledWith(agent)
  await stopSubagents(host, agent)
  expect(tree.interrupt).toHaveBeenCalledTimes(1)
  expect(tree.interrupt).toHaveBeenCalledWith('active', { kind: 'ancestor', agent })
})

it('is not quiet when an end during the subagent check woke the worker, whose own idle looks again', async () => {
  const { ctx, agent, jobs } = setup(async () => {
    // The job settles meanwhile, and its end wakes the worker.
    jobs.end(id); (agent as { status: string }).status = 'running'
    return false
  })
  const id = jobs.run('worker-t1')
  expect(await untilQuiet(ctx, agent, new AbortController().signal)).toBe(false)
})

it('stops waiting for subagents that never settle once the host stops', async () => {
  let joining!: () => void
  const joined = new Promise<void>(resolve => { joining = resolve })
  const { ctx, agent } = setup(() => { joining(); return new Promise(() => {}) })
  const stop = new AbortController()
  const quiet = untilQuiet(ctx, agent, stop.signal)
  // The host stops while the wait for its subagents runs.
  await joined
  stop.abort()
  expect(await quiet).toBe(false)
})

it('looks at the jobs only when one ends, not at each output of a noisy one', async () => {
  const { ctx, agent, jobs } = setup(async () => false)
  const id = jobs.run('worker-t1')
  const stop = new AbortController()
  const quiet = untilQuiet(ctx, agent, stop.signal)
  await new Promise(resolve => setTimeout(resolve, 0))
  const looked = jobs.service.list.mock.calls.length
  for (let line = 0; line < 100; line++) jobs.output(id)
  expect(jobs.service.list.mock.calls.length).toBe(looked)
  jobs.end(id)
  expect(await quiet).toBe(true)
})

it('joins a worker\'s subagents once for the looks that wait on them, as DSH cannot cancel the join', async () => {
  const { ctx, agent, subagents } = setup(() => new Promise(() => {}))
  for (let look = 0; look < 3; look++) {
    const stop = new AbortController()
    const quiet = untilQuiet(ctx, agent, stop.signal)
    stop.abort()
    expect(await quiet).toBe(false)
  }
  expect(subagents.waitForChildren).toHaveBeenCalledTimes(1)
})

it('gives up a release of subagents that does not end within 10 seconds, and cancels the turn their ends woke', async () => {
  const { ctx, agent } = setup(async () => false, () => new Promise(() => {}))
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    let stopped = false
    const stopping = stopSubagents(ctx, agent).then(() => { stopped = true })
    await vi.advanceTimersByTimeAsync(9_999)
    expect(stopped).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    await stopping
  } finally { vi.useRealTimers() }
  expect(agent.cancel).toHaveBeenCalledWith({ kind: 'user' }, { keepInbox: false })
})

it('preserves an idle DSH session for a future return but refuses a child still running after its turn', async () => {
  const { ctx, agent } = setup(async () => false)
  const ticket = { id: 't1', assignments: [{ id: 'a1', state: 'running' }] } as Ticket
  const make = (context: Context) => new DshExecutor({ context, store: { tickets: { get: () => ticket } },
    effects: { handle: () => {} }, lifetime: new AbortController().signal } as unknown as ExecutorHost)
  const idle = make(ctx)
  await idle.releaseTicket('t1')
  expect(ctx.agents.get(agent.id)).toBe(agent)
  expect(agent.cancel).not.toHaveBeenCalled()
  const busy = setup(() => new Promise(() => {}))
  await expect(make(busy.ctx).releaseTicket('t1')).rejects.toThrow('subagents must settle')
})

it('interrupts active subagents before killing jobs owned by both the worker and its descendants', async () => {
  const { agent, jobs } = setup(async () => false)
  let killedBeforeInterrupt = -1
  const workerJob = jobs.run('worker-t1')
  const childJob = jobs.run('child-settled')
  const tree = {
    waitForTreeWork: vi.fn(async () => false),
    capacityOf: () => ({ running: 1 }),
    listDescendants: async () => [{ kind: 'child', id: 'child-active', activity: 'running' }, { kind: 'child', id: 'child-settled', activity: 'inactive' }],
    interrupt: vi.fn(() => { killedBeforeInterrupt = jobs.service.kill.mock.calls.length }),
  }
  const host = { get: (name: string) => name === 'subagents' ? tree : name === 'jobs' ? jobs.service : undefined,
    agents: { get: (id: string) => id === 'worker-t1' ? agent : undefined } } as unknown as Context
  await stopBackground(host, 'worker-t1', 'assignment ended')
  expect(killedBeforeInterrupt).toBe(0)
  expect(jobs.service.kill).toHaveBeenCalledWith(workerJob, 'worker-t1', 'assignment ended')
  expect(jobs.service.kill).toHaveBeenCalledWith(childJob, 'child-settled', 'assignment ended')
})
