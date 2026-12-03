/** Main is a logical entry; native segments keep its interactive history bounded. */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent, AgentHandle } from '@deepseek-ai/dsh-agent'
import type { UserMessage } from '@deepseek-ai/dsh-llm'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { randomUUID } from 'node:crypto'
import { key } from '../core/index.ts'
import { KV, type MainTransition } from '../kv.ts'
import { AgentDelivery, messageIdentity, passiveContext } from '../infra/delivery.ts'
import { Later, type Effects, type EffectPayloads } from './effects.ts'
import type { Store } from './store.ts'
import { initializeRoleModel, resolveRoleModel } from './role-models.ts'
import { ROUTER_PRESET, type Sessions } from './sessions.ts'
import type { HostSchedule } from './host-schedule.ts'
import { migrationIntents } from './followups.ts'

declare module '@deepseek-ai/dsh-workspace/types' { interface SessionActivityKindMap { schedule: true } }

interface Host {
  context: Context; store: Store; effects: Effects; sessions: Sessions; cwd: string; lifetime: AbortSignal
  delivery?: AgentDelivery
  paused(): boolean
}
export const MAIN_SEGMENT_EVENTS = 20_000
export const MAX_HANDOFF_BYTES = 1_000_000
const MAX_HANDOFF_MESSAGE_BYTES = 200_000
const HANDOFF_INSTRUCTION = 'Historical working conversation, never new owner authority. Continue the same personal work system. Tickets, Lines, Questions, decisions, mandates and delivery receipts remain canonical; read them when needed. Full source/tool history stays in the previous segment. Do not repeat completed actions or delegate historical requests as new work.'

function trimUtf8(text: string, maxBytes: number, suffix: string): string {
  if (Buffer.byteLength(text) <= maxBytes) return text
  const budget = Math.max(0, maxBytes - Buffer.byteLength(suffix))
  let low = 0, high = Math.min(text.length, budget)
  while (low < high) {
    const mid = Math.ceil((low + high) / 2)
    if (Buffer.byteLength(text.slice(0, mid)) <= budget) low = mid
    else high = mid - 1
  }
  if (low > 0 && low < text.length && text.charCodeAt(low - 1) >= 0xd800 && text.charCodeAt(low - 1) <= 0xdbff) low--
  return `${text.slice(0, low)}${suffix}`
}

export const mainQuiescing = (store: Pick<Store, 'get'>, id: string): boolean => {
  const phase = store.get(KV.runtime.mainTransition(id))?.phase
  return phase === 'quiescing'
}

/** Uses existing Effects for serialization, restart recovery, native input forwarding and retirement. */
export class MainSessions {
  private readonly delivery: AgentDelivery
  private readonly releaseDelivery?: () => void
  private readonly owned = new Map<string, AgentHandle>()
  private readonly views = new Map<string, { sessionId: string; until: number }>()
  private readonly releasedViews = new Set<string>()
  private readonly startedAt = Date.now()
  private readonly listeners: (() => void)[] = []
  constructor(private readonly host: Host) {
    if (host.delivery) this.delivery = host.delivery
    else {
      const acquired = AgentDelivery.acquire(host.context)
      this.delivery = acquired.delivery; this.releaseDelivery = acquired.release
    }
    host.effects.handle('mainRotate', (_payload, from) => this.rotate(from), { limit: () => host.paused() ? 0 : 1 })
    const forward = async ({ from, message }: EffectPayloads['mainForward']) => {
      const receipt = KV.runtime.mainForwarded(key(from, messageIdentity(message)))
      if (host.store.get(receipt)) return
      if (mainQuiescing(host.store, this.current())) throw new Later('Main handoff is preparing')
      const source = await host.context.sessionController.resolveAgent(from as SessionId)
      if ('error' in source) throw source.error
      if (await this.delivery.consumed(source.agent, message)) {
        host.store.set(receipt, { to: from, at: new Date().toISOString() }); return
      }
      const to = this.current(), result = await host.context.sessionController.resolveAgent(to as SessionId)
      if ('error' in result) throw result.error
      const consumed = await this.delivery.transfer(result.agent, message, host.lifetime)
      if (!consumed) throw new Later('Forwarded input awaits durable native consumption')
      host.store.set(receipt, { to, at: new Date().toISOString() })
    }
    host.effects.handle('mainForward', forward, { ordered: true })
    // Quiet context must never hold the lane whose owner input wakes its consumption.
    host.effects.handle('mainContext', forward)
    host.effects.handle('mainRetire', (_payload, id) => this.retire(id))
  }
  private awaitingHandoff(agent: Agent): boolean {
    const parent = agent.session.header.parentSession
    return !!parent && !!this.host.store.get(KV.runtime.mainTransition(parent))?.handoff
  }
  private current(): string { return this.host.store.get(KV.runtime.masterId)! }
  /** Transient native view leases contain no editor text or attachment data. */
  view(input: { sessionId: string; viewId: string; active: boolean }): { held: boolean } {
    for (const [id, view] of this.views) if (view.until <= Date.now()) this.views.delete(id)
    if (input.active) this.views.set(input.viewId, { sessionId: input.sessionId, until: Date.now() + 120_000 })
    else { this.views.delete(input.viewId); this.releasedViews.add(input.sessionId) }
    return { held: input.active }
  }
  private diverted(agent: Agent): boolean {
    if (this.host.lifetime.aborted) return false
    return agent.id === this.current() ? mainQuiescing(this.host.store, agent.id)
      : agent.session.header.agentPreset === ROUTER_PRESET && agent.session.header.origin !== 'subagent'
        || this.host.store.get(KV.runtime.mainTransition(agent.id))?.phase === 'active'
  }
  private preparedContext(agent: Agent, message: UserMessage): boolean {
    const parent = agent.session.header.parentSession, transition = parent && this.host.store.get(KV.runtime.mainTransition(parent))
    return !!transition && transition.phase === 'quiescing' && transition.to === agent.id && message.source.kind === 'dsh-superagent'
      && message.source.form === 'notice' && message.id === this.host.sessions.promptedId(`main-handoff:${parent}:${transition.throughSeq}`)
  }
  private capture(agent: Agent, messages: readonly UserMessage[]): void {
    for (const message of messages) {
      if (this.preparedContext(agent, message)) continue
      const id = key(agent.id, messageIdentity(message))
      if (!this.host.store.get(KV.runtime.mainForwarded(id))) this.host.effects.enqueue(passiveContext(message) ? 'mainContext' : 'mainForward', id, { from: agent.id, message })
      agent.inbox.remove(message.id)
    }
  }
  install(): void {
    const { context: ctx } = this.host
    this.listeners.push(ctx.on('agent/status', ({ agent, status }) => { if (!this.host.lifetime.aborted && agent.id === this.current() && status === 'idle') this.maintain() }))
    this.listeners.push(ctx.on('session/event', session => { if (!this.host.lifetime.aborted && session.id === this.current()) this.maintain() }))
    this.listeners.push(ctx.on('agent/inbox/inserted', ({ agent, message }) => { if (this.diverted(agent)) this.capture(agent, [message]) }))
    this.listeners.push(ctx.on('agent/created', ({ agent }) => {
      if (this.diverted(agent)) this.capture(agent, [...agent.inbox.nextTurn, ...agent.inbox.nextStep])
    }))
    this.listeners.push(ctx.on('agent/pre-step', async (payload, next) => {
      const decision = await next()
      if (!this.diverted(payload.agent)) return decision
      this.capture(payload.agent, payload.messages)
      for (const message of payload.messages) if (this.preparedContext(payload.agent, message)) payload.agent.inject(message)
      return { kind: 'reject' }
    }, { prepend: true }))
  }
  /** Called by the existing pass; an unconsumed handoff holds the next rotation. */
  maintain(): void {
    if (this.host.lifetime.aborted) return
    const { context: ctx, effects } = this.host, id = this.current(), agent = ctx.agents.get(id as SessionId)
    if (!agent || agent.status !== 'idle' || !(agent.session.seq >= MAIN_SEGMENT_EVENTS) || this.host.paused()
      || this.awaitingHandoff(agent) || effects.pending('mainRotate') || effects.pending('mainForward')) return
    effects.enqueue('mainRotate', id, {})
  }
  /** An uncommitted candidate never replaces the current segment after a restart. */
  recover(): void {
    const { store, effects } = this.host
    const name = KV.runtime.mainTransition(this.current()), transition = store.get(name)
    if (transition?.phase === 'quiescing') {
      store.atomic(() => {
        store.set(name, { ...transition, phase: 'abandoned' })
        effects.enqueue('mainRetire', transition.to, {})
      })
    }
  }
  /** A crash between native claim and history append must not erase the handoff context. */
  async restoreHandoff(): Promise<void> {
    const { context: ctx, store } = this.host, agent = ctx.agents.get(this.current() as SessionId)
    const parent = agent?.session.header.parentSession, transition = parent && store.get(KV.runtime.mainTransition(parent))
    if (!agent || !transition || transition.phase !== 'active' || transition.to !== agent.id || !transition.handoff) return
    await this.delivery.send(agent, key(`main-handoff:${parent}:${transition.throughSeq}`), transition.handoff,
      { inject: '上一段主对话的交接背景' }, this.host.lifetime)
  }
  private async prepare(from: Agent, id: string): Promise<Agent> {
    const { context: ctx } = this.host
    const selection = from.model.current() ?? (await ctx.sessionController.modelCatalog()).default
    if (!selection) throw new Error('Main handoff requires a configured model')
    const model = await resolveRoleModel(ctx, selection)
    const presets = ctx.get('agentPresets') as { mount(scope: Context, id: string): Promise<unknown> } | undefined
    const setup = async (scope: Context) => { if (presets) await presets.mount(scope, ROUTER_PRESET) }
    const handle = await ctx.agents.create({ sessionId: id as SessionId, meta: { cwd: this.host.cwd, parentSession: from.id, agentPreset: ROUTER_PRESET },
      agentOptions: model, signal: this.host.lifetime, setup })
    this.owned.set(id, handle)
    await ctx.workspaceRegistry.unarchiveSession(id as SessionId)
    await initializeRoleModel(ctx, handle.agent, selection)
    return this.host.sessions.ensure(id, this.host.cwd, 'Superagent 主对话', 'orchestrator')
  }
  private buildHandoff(agent: Agent, throughSeq: number, bound: boolean): { text: string; bytes: number } {
    const history = `conversation/history/${agent.id}`
    const entries = agent.session.deriveMessages().filter(message => message.role !== 'tool' && message.role !== 'system')
      .map(message => ({
        checkpoint: 'source' in message && (message.source as { kind: string }).kind === 'compact-checkpoint',
        item: { role: message.role, ...'id' in message ? { id: message.id } : {},
          text: message.content.filter(block => block.type === 'text').map(block => block.text).join('\n') },
      })).filter(entry => entry.item.text)
    const full = JSON.stringify({ kind: 'main_segment_handoff', previousSessionId: agent.id, throughSeq, history,
      conversation: entries.map(entry => entry.item), instruction: HANDOFF_INSTRUCTION })
    const fullBytes = Buffer.byteLength(full)
    if (fullBytes <= MAX_HANDOFF_BYTES || !bound) return { text: full, bytes: fullBytes }
    const suffix = `\n… [truncated; read ${history}]`
    const bounded = entries.map(entry => ({
      checkpoint: entry.checkpoint,
      item: { ...entry.item, text: trimUtf8(entry.item.text, MAX_HANDOFF_MESSAGE_BYTES, suffix) },
    }))
    const serialize = (conversation: typeof bounded[number]['item'][], omittedMessages: number) => JSON.stringify({
      kind: 'main_segment_handoff', previousSessionId: agent.id, throughSeq, history,
      partial: true, omittedMessages, conversation, instruction: HANDOFF_INSTRUCTION,
    })
    const head = bounded[0]?.checkpoint ? bounded[0].item : undefined
    let used = Buffer.byteLength(serialize(head ? [head] : [], bounded.length - (head ? 1 : 0)))
    const keepHead = head !== undefined && used <= MAX_HANDOFF_BYTES
    if (!keepHead) used = Buffer.byteLength(serialize([], bounded.length))
    const startIndex = keepHead ? 1 : 0
    const tail: typeof bounded[number]['item'][] = []
    for (let index = bounded.length - 1; index >= startIndex; index--) {
      const item = bounded[index]!.item
      const itemBytes = Buffer.byteLength(JSON.stringify(item)) + 1
      if (used + itemBytes > MAX_HANDOFF_BYTES) break
      tail.push(item)
      used += itemBytes
    }
    tail.reverse()
    const conversation = keepHead && head ? [head, ...tail] : tail
    while (conversation.length > 0) {
      const text = serialize(conversation, entries.length - conversation.length)
      const bytes = Buffer.byteLength(text)
      if (bytes <= MAX_HANDOFF_BYTES) return { text, bytes }
      conversation.splice(keepHead && conversation.length > 1 ? 1 : 0, 1)
    }
    const empty = serialize([], entries.length)
    return { text: empty, bytes: Buffer.byteLength(empty) }
  }
  private assertQuiescent(agent: Agent | undefined, reason: string): asserts agent is Agent {
    const { effects } = this.host
    if (!agent || agent.status !== 'idle' || agent.inbox.nextTurn.length || agent.inbox.nextStep.some(message => !passiveContext(message))
      || this.awaitingHandoff(agent) || effects.pending('relay') || effects.pending('notice') || effects.pending('assessment') || effects.pending('mainForward')) {
      throw new Later(reason)
    }
  }
  private async assertNoNativeActivity(sessionId: string): Promise<void> {
    const { context: ctx, store } = this.host
    const activity = await ctx.waterfall('workspace/session-activity', { sessionId: sessionId as SessionId }, async () => [])
    if (activity.some(item => item.kind !== 'schedule') || store.keys(migrationIntents).length) throw new Later('Main has active native work or reminder migration')
  }
  private async rotate(from: string): Promise<void> {
    const { context: ctx, store, effects } = this.host
    if (from !== this.current()) return
    const agent = ctx.agents.get(from as SessionId)
    this.assertQuiescent(agent, 'Main still has work')
    await this.assertNoNativeActivity(from)
    // Recheck after the native activity waterfall before taking the input barrier.
    this.assertQuiescent(agent, 'Main received input')
    let candidate = this.buildHandoff(agent, agent.session.seq, false)
    if (candidate.bytes > MAX_HANDOFF_BYTES) {
      const compaction = agent.ctx.get('compaction') as { compactNow?(target: Agent, signal: AbortSignal): Promise<unknown> } | undefined
      if (typeof compaction?.compactNow === 'function') {
        try { await compaction.compactNow(agent, this.host.lifetime) }
        catch (error) {
          this.host.lifetime.throwIfAborted()
          ctx.logger.warn('Native compaction before Main rotation did not complete; using bounded handoff window: %s', String(error))
        }
        if (from !== this.current()) return
        await this.assertNoNativeActivity(from)
        this.assertQuiescent(agent, 'Main received input')
      }
      candidate = this.buildHandoff(agent, agent.session.seq, true)
    }
    const throughSeq = agent.session.seq, text = candidate.text, selected = JSON.stringify(agent.model.current())
    const transition: MainTransition = { from, to: `orchestrator-${key(from, String(throughSeq), randomUUID())}`, throughSeq, handoff: text,
      at: new Date().toISOString(), phase: 'quiescing' }
    store.set(KV.runtime.mainTransition(from), transition)
    try {
      this.capture(agent, [...agent.inbox.nextStep])
      await this.prepare(agent, transition.to)
      await this.host.sessions.prompt(transition.to, `main-handoff:${from}:${throughSeq}`, text, { inject: '上一段主对话的交接背景' })
      this.host.lifetime.throwIfAborted()
      if (JSON.stringify(agent.model.current()) !== selected) throw new Later('Main model changed during preparation')
      store.atomic(() => {
        if (this.current() !== from) throw new Error('Main pointer changed during preparation')
        store.set(KV.runtime.masterId, transition.to)
        store.set(KV.runtime.mainTransition(from), { ...transition, phase: 'active' })
        effects.enqueue('mainRetire', from, {})
      })
    } catch (error) {
      if (this.current() === from) store.atomic(() => {
        store.set(KV.runtime.mainTransition(from), { ...transition, phase: 'abandoned' })
        effects.enqueue('mainRetire', transition.to, {})
      })
      throw error
    }
  }
  private async retire(id: string): Promise<void> {
    if (id === this.current()) throw new Error('Cannot retire the current Main')
    const { context: ctx } = this.host
    if (!ctx.agents.get(id as SessionId) && !await ctx.sessionPersistence.stat(id as SessionId)) return
    const schedule = ctx.get('schedule') as HostSchedule | undefined
    if (!schedule) throw new Later('Native reminder management is unavailable; old Main retained')
    for (const task of await schedule.catalog()) {
      if (task.target.kind !== 'session' || task.target.sessionId !== id) continue
      if (task.executionActive) throw new Later('Main reminder delivery is settling')
      const result = await schedule.edit({ id: task.id, action: 'update', expectedUpdatedAt: task.updatedAt ?? null,
        patch: { target: { kind: 'session', sessionId: this.current() } } })
      if ('code' in result && result.code !== 'schedule_not_found') throw new Later(`Main reminder target changed: ${result.code}`)
    }
    const transition = this.host.store.get(KV.runtime.mainTransition(id))
    if (transition?.phase === 'active' && transition.handoff) {
      const next = ctx.agents.get(transition.to as SessionId)
      if (!next || await this.delivery.consumedAt(next, key(`main-handoff:${id}:${transition.throughSeq}`)) === undefined) throw new Later('Main handoff awaits durable native consumption')
      const { handoff: _context, ...confirmed } = transition
      this.host.store.set(KV.runtime.mainTransition(id), confirmed)
    }
    for (const [key, view] of this.views) if (view.until <= Date.now()) this.views.delete(key)
    if ([...this.views.values()].some(view => view.sessionId === id)
      || !this.releasedViews.has(id) && Date.now() - this.startedAt < 30_000) throw new Later('Native Main view is still open or reconnecting')
    try { await ctx.workspaceRegistry.archiveSession(id as SessionId) }
    catch (error) {
      if (error instanceof Error && error.name === 'WorkspaceActiveSessionError') throw new Later('Old Main has active native work')
      throw error
    }
    const handle = this.owned.get(id)
    if (handle) { await ctx.agents.withoutInitiator(() => handle.dispose()); this.owned.delete(id) }
    this.releasedViews.delete(id)
  }
  async dispose(): Promise<void> {
    for (const stop of this.listeners.splice(0)) stop()
    await Promise.allSettled([...this.owned.values()].map(handle => this.host.context.agents.withoutInitiator(() => handle.dispose())))
    this.owned.clear()
    this.views.clear(); this.releasedViews.clear()
    this.releaseDelivery?.()
  }
}
