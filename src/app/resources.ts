/** Serves paginated context resources to orchestrator_read so large bodies stay out of model prompts until requested. */
import type { SessionId } from '@deepseek-ai/dsh-session'
import { UserError, key, latestReport, reached, runningAssignment, threadKey, ticketStage, type Ticket, type Trigger } from '../core/index.ts'
import { detail as lineDetail, linesView, unlinkedTickets, type LineSummary } from './lines.ts'
import { batchOf, inputMessage, triggerMessage, workerSessionId } from '../executor/dsh.ts'
import { readGithub } from '../sources/github-read.ts'
import { feishuReferences, feishuRead } from '../sources/feishu-read.ts'
import { feishuRef } from '../sources/feishu.ts'
import { feishuTriggerId } from '../sources/feishu-trigger.ts'
import { WORKBENCH, workbenchKind, type WorkbenchConfig } from '../sources/workbench.ts'
import { discussionWindow, ownerDiscussion } from '../sources/workbench-session.ts'
import { eventIndexAtSeq, inspectSession } from '../infra/session-inspection.ts'
import { ASSIGNMENTS, INPUTS, assignmentLine, decisionCard, decisionDetails, inputLine, newestPage, preview, reportHistory, textPage, threadCard, ticketCard,
  ticketDetails, triggerCard, type TicketThread } from './cards.ts'
import { threadTitle } from './views/records.ts'
import { transcriptEntry, transcriptSummary } from './context.ts'
import { builtInParts, defaultPrompts } from './prompts.ts'
import type { Context } from '@deepseek-ai/cordis'
import type { Commands } from '../infra/commands.ts'
import type { PromptVersion, Prompts } from './prompts.ts'
import type { Sessions } from './sessions.ts'
import type { Settings } from './settings.ts'
import { KV } from '../kv.ts'
import type { Store } from './store.ts'
import type { TextCache } from './cache.ts'
import type { SourceRegistry } from '../sources/registry.ts'
import type { TriageMatters } from './triage-matters.ts'
import type { productionOverview } from './production-triage.ts'

/** Resource descriptors exposed via orchestrator_read, marking which resources worker sessions may also read for their own ticket. */
export const RESOURCES: readonly { name: string; holds: string; executor?: true }[] = [
  { name: 'tickets', holds: 'newest cards: person/review, blocked, failed, answer or delivery needs attention; working/queued is pending; idle means no report; ended cards show outcome' },
  { name: 'triggers', holds: 'trigger cards with where each went, newest first' },
  { name: 'threads', holds: 'subscribed threads, newest activity first, with their labels, tickets, current assessment and polling errors' },
  { name: 'conversation', holds: 'Owner discussion (24h, newest first, attachments); worker improvement candidates only.', executor: true },
  { name: 'conversation/history/<session>[/<seq>]', holds: 'Previous Main history.' },
  { name: 'thread/<key>', holds: 'one thread: its label and link, its tickets and latest decisions, and its triggers, newest first', executor: true },
  { name: 'decisions', holds: 'decisions, newest first' },
  { name: 'decision/<id>', holds: 'one decision with its audit' },
  { name: 'lines', holds: 'work lines: active Ticket, latest result, next check, judgement, unlinked Tickets' },
  { name: 'line/<id>', holds: 'one line\'s Tickets and judgements' },
  { name: 'triage/matters', holds: 'readable message suggestions, current revisions and evidence references' },
  { name: 'triage/evidence/<id>', holds: 'one source receipt' },
  { name: 'triage/receipts', holds: 'pending receipts' },
  { name: 'line/<id>/evidence', holds: 'source receipt references linked to a line and its Tickets' },
  { name: 'ticket/<id>', holds: 'card, origin, threads, required skills, recent assignments, report excerpts, inputs and latest saved discussion conclusion', executor: true },
  { name: 'ticket/<id>/assignment', holds: 'its assignment text', executor: true },
  { name: 'ticket/<id>/evidence', holds: 'linked source receipts', executor: true },
  { name: 'ticket/<id>/evidence/<reference>', holds: 'one source receipt', executor: true },
  { name: 'ticket/<id>/assignments', holds: 'its assignments, newest first, with the start of each report and the method and skills it recorded', executor: true },
  { name: 'ticket/<id>/reports', holds: 'recent report conclusions and evidence; full text at ticket/<id>/report/<id>', executor: true },
  { name: 'ticket/<id>/inputs', holds: 'its inputs, newest first', executor: true },
  { name: 'ticket/<id>/result', holds: 'its latest report', executor: true },
  { name: 'ticket/<id>/report/<id>', holds: 'the report of one of its assignments, with the method and skills it recorded', executor: true },
  { name: 'ticket/<id>/transcript', holds: 'its DSH Executor Session\'s messages, newest first; Codex workers use the persisted result and assignment reports', executor: true },
  { name: 'ticket/<id>/message/<n>', holds: 'one message of that transcript', executor: true },
  { name: 'ticket/<id>/input/<id>', holds: 'one input it was delivered', executor: true },
  { name: 'trigger/<id>', holds: 'a trigger\'s text, where it went, the message it replies to and the messages around it on its thread',
    executor: true },
  { name: 'trigger/<id>/context', holds: 'plugin-provided original context', executor: true },
  { name: 'trigger/<id>/context/<cursor>', holds: 'next source page via next_resource', executor: true },
  { name: 'settings', holds: 'settings by block, each with the revision a save names: the small blocks whole, the Policy and the Source '
    + 'instances summarized' },
  { name: 'settings/<block>', holds: 'one settings block whole, as orchestrator_settings_save takes it: policy, eval, executor, pause or '
    + 'source:<id>' },
  { name: 'prompts', holds: 'the prompt revision each Session reads, the skills, and the saved versions' },
  { name: 'prompts/<revision>', holds: 'one prompt version by number, or current, the one the Session works under', executor: true },
  { name: 'prompts/defaults', holds: 'the built-in prompt configuration, and the built-in parts by the key an override names' },
  { name: 'prompt-preview/<id>', holds: 'a composed prompt that orchestrator_prompts_save previewed' },
  { name: 'models', holds: 'model providers, the DSH default and each role\'s model' },
  { name: 'models/<provider>', holds: 'one provider\'s models' },
  { name: 'feishu/<trigger-id>/…', holds: 'a Feishu original, as the dsh-superagent-feishu skill describes', executor: true },
  { name: 'github/…', holds: 'a GitHub original, as the dsh-superagent-github skill describes', executor: true },
]
export const resourceGrammar = (executor: boolean): string => RESOURCES.filter(resource => !executor || resource.executor)
  .map(resource => `${resource.name}: ${resource.holds}`).join('; ')

export interface ResourceHost {
  readonly matters?: Pick<TriageMatters, 'overview' | 'workEvidence' | 'readEvidence'>
  readonly productionOverview?: (page: Parameters<typeof productionOverview>[2]) => ReturnType<typeof productionOverview>
  readonly store: Pick<Store, 'get' | 'keys' | 'settings' | 'triggers' | 'tickets' | 'threads' | 'read' | 'decisions' | 'replyStatus'>
  readonly pages: TextCache
  readonly prompts: Pick<Prompts, 'current' | 'version' | 'history' | 'skills' | 'defaultChanged'>
  readonly commands: Commands
  readonly sources: Pick<SourceRegistry, 'threadContext' | 'publishFiles' | 'imRead'>
  readonly masterId: string
  readonly context: Context
  promptVersion(sessionId: string): PromptVersion
  /** Whether a Session may read `revision` (the revision it currently runs under or any revision it ran under previously). */
  mayRead(sessionId: string, revision: number): boolean
  feishuPageSize(): number
  sourceLink(trigger: Trigger, signal?: AbortSignal): Promise<{ source_url?: string; source_url_read?: string }>
}
export interface MainResourceHost extends ResourceHost {
  readonly sessions: Pick<Sessions, 'status' | 'modelRetry'>
  readonly settings: Pick<Settings, 'view' | 'block'>
}
interface Read {
  host: ResourceHost; resource: string; rest: string; offset: number; limit?: number
  sessionId: string; ticketId?: string; signal?: AbortSignal
}
type Route = readonly [name: string, read: (read: Read) => unknown]

/** Enforces that main-Session-only resources cannot be read by worker Sessions. */
const main = ({ host, ticketId }: Read): MainResourceHost => {
  if (ticketId || !('settings' in host)) throw new Error('This resource belongs to the main Session')
  return host as MainResourceHost
}
const text = ({ resource, offset, limit }: Read, body: string) => textPage(resource, body, offset, limit ?? 4000)
function list<T>({ offset, limit }: Read, fetch: (offset: number, count: number) => T[]) {
  const size = Math.min(limit ?? 20, 50)
  const items = fetch(offset, size + 1)
  return { items: items.slice(0, size), next_offset: items.length > size ? offset + size : null }
}
/** Check whether a worker session's ticket is authorized to read a trigger (via delivery, ticket origin, or followed thread). */
const readable = (host: ResourceHost, ticket: Ticket, trigger: Trigger): boolean => reached(ticket, trigger, key => host.store.threads.get(key))
  || ticket.origin.triggerIds.includes(trigger.id) || trigger.threads.some(ref => ticket.follows?.some(follow => follow.thread === threadKey(ref)))
const trigger = (host: ResourceHost, id: string, ticketId?: string): Trigger => {
  const found = host.store.triggers.get(id)
  if (!found) throw new UserError('unknownTrigger')
  const ticket = ticketId ? host.store.tickets.get(ticketId) : undefined
  if (ticketId && (!ticket || !readable(host, ticket, found))) throw new UserError('notReached')
  return found
}
/** Fetch and cache a source resource on offset 0, serving subsequent offsets from the session cache. */
async function sourcePage(read: Read, source: string, fetch: () => Promise<unknown>) {
  const { host, resource, offset, sessionId } = read
  const body = offset === 0 ? JSON.stringify(await fetch()) : host.pages.get(`${sessionId}:${resource}`)
  if (body === undefined) throw new Error(`Read this ${source} resource from offset 0 first`)
  if (offset === 0) host.pages.set(`${sessionId}:${resource}`, body)
  return text(read, body)
}
const THREAD_DECISIONS = 5
const triggerLine = (trigger: Trigger) => ({ trigger_id: trigger.id, actor: trigger.actor.id, human: trigger.human, at: trigger.at,
  preview: preview(trigger.text), chars: trigger.text.length, read: `trigger/${trigger.id}` })
async function transcript(host: ResourceHost, ticketId: string, signal?: AbortSignal) {
  const executor = host.store.tickets.get(ticketId)?.execution?.executor
  if (executor === 'codex' || executor !== 'dsh' && host.store.get(KV.codex.binding(ticketId))) {
    throw new Error(`Codex transcript browsing is not supported here. Read ticket/${ticketId}/result or ticket/${ticketId}/assignments for the persisted work reports.`)
  }
  return (await inspectSession(host.context.sessionQuery, workerSessionId(ticketId), signal)).events
}

const ROUTES: readonly Route[] = [
  ['tickets', read => {
    const host = main(read), tickets = host.store.tickets.list()
    const card = (ticket: Ticket) => ({ ...ticketCard(ticket), ...host.sessions.modelRetry(runningAssignment(ticket) && workerSessionId(ticket.id)) })
    return list(read, (offset, count) => tickets.slice(offset, offset + count).map(card))
  }],
  ['triggers', read => {
    const { store } = main(read)
    return list(read, (offset, count) => store.read.recentTriggers(offset, count).map(item => triggerCard(item, store.triggers.disposition(item.id))))
  }],
  ['threads', read => {
    const { store } = main(read)
    const threads = store.read.subscribedThreads().sort((a, b) => (b.lastAt ?? b.createdAt).localeCompare(a.lastAt ?? a.createdAt))
    return list(read, (offset, count) => threads.slice(offset, offset + count).map(thread => threadCard(thread, threadTitle(store, thread))))
  }],
  // The owner's Main Session is the only discussion this window reads; a Ticket's worker reads it read-only for improvement candidates.
  ['conversation', async read => {
    const { host, offset, limit, signal } = read
    const source = host.context.orchestrator.context(workbenchKind)
    await source.ready
    if (!source.config<WorkbenchConfig>(WORKBENCH)?.ownerId) {
      throw new Error('Reading the owner conversation requires the enabled native workbench Source with a configured owner')
    }
    if (!host.masterId) throw new Error('The owner conversation is unavailable before the Main Session starts')
    const inspection = await inspectSession(host.context.sessionQuery, host.masterId, signal)
    const window = discussionWindow(inspection, host.masterId, { offset, ...limit ? { limit } : {},
      attachments: host.context.get('attachments') })
    const references = new Set(window.messages.flatMap(message => message.references))
    return { session_id: window.sessionId, through_seq: window.throughSeq, window_start: window.windowStart,
      partial: window.partial, items: window.messages, attachments: window.attachments.filter(item => references.has(item.reference)),
      next_offset: window.nextOffset }
  }],
  ['conversation/history/', async read => {
    main(read)
    const { host, rest, signal } = read, [id, seq, extra] = rest.split('/')
    if (!id || extra || host.store.get(KV.runtime.mainTransition(id))?.phase !== 'active') throw new Error('Unknown previous Main segment')
    const source = host.context.orchestrator.context(workbenchKind)
    await source.ready
    if (!source.config<WorkbenchConfig>(WORKBENCH)?.ownerId) throw new Error('Owner conversation access is unavailable')
    const inspection = await inspectSession(host.context.sessionQuery, id, signal)
    ownerDiscussion(inspection, id)
    if (seq !== undefined) {
      if (!/^\d+$/.test(seq)) throw new Error('Invalid history sequence')
      const index = eventIndexAtSeq(inspection.events, Number(seq))
      const event = index >= 0 ? inspection.events[index] : undefined, entry = event && transcriptEntry(event)
      if (!entry) throw new Error('Unknown history entry')
      return text(read, JSON.stringify({ sessionId: id, seq: event!.seq, at: new Date(event!.time).toISOString(), ...entry }))
    }
    return list(read, (offset, count) => {
      const items: { seq: number; at: string; type: string; preview: string; read: string }[] = []
      let seen = 0
      for (let index = inspection.events.length - 1; index >= 0 && items.length < count; index--) {
        const event = inspection.events[index]!, summary = transcriptSummary(event, 160)
        if (!summary) continue
        if (seen++ < offset) continue
        items.push({ seq: event.seq, at: new Date(event.time).toISOString(), type: summary.type,
          preview: summary.preview, read: `conversation/history/${id}/${event.seq}` })
      }
      return items
    })
  }],
  ['thread/', read => {
    const { host, rest, ticketId } = read
    const thread = host.store.threads.get(rest)
    const ticket = ticketId ? host.store.tickets.get(ticketId) : undefined
    // Worker Sessions may only read threads their own ticket subscribes to or follows.
    if (!thread || (ticketId && !(thread.subscriptions.includes(ticketId) || ticket?.follows?.some(follow => follow.thread === rest)))) {
      throw new Error('Unknown or inaccessible thread')
    }
    const { store } = host
    const { read: _read, tickets: ids, ...card } = threadCard(thread, threadTitle(store, thread))
    const page = list(read, (offset, count) => store.read.threadPage(thread.key, offset, count).map(triggerLine))
    // Worker sessions cannot inspect other tickets or decisions on a shared thread.
    if (ticketId) return { ...card, ...page }
    const tickets = ids.flatMap(id => { const found = store.tickets.get(id); return found ? [ticketCard(found)] : [] })
    const decisions = store.decisions.byThread(thread.key).slice(-THREAD_DECISIONS).reverse().map(decisionCard)
    return { ...card, tickets, decisions, ...page }
  }],
  ['decisions', read => list(read, (offset, count) => main(read).store.read.recentDecisions(offset, count).map(decisionCard))],
  ['decision/', read => {
    const decision = main(read).store.decisions.get(read.rest)
    if (!decision) throw new Error('Unknown decision')
    return decisionDetails(decision)
  }],
  // The main Session's overview of work lines and the open Tickets that still belong to none; workers correctly cannot read it.
  ['lines', read => {
    const host = main(read), now = new Date()
    const view = linesView(host.store, now), unlined = unlinkedTickets(host.store)
    const withRead = (line: LineSummary) => ({ ...line, read: `line/${line.id}` })
    return { generated_at: view.generatedAt, counts: { open: view.open.length, closed: view.closedTotal, unlinked: unlined.count },
      open: view.open.slice(0, 30).map(withRead), closed: view.closed.map(withRead),
      recent_unlinked: unlined.items.map(ticket => ({ ...ticketStage(ticket), ticket_id: ticket.id, title: ticket.title,
        updated_at: ticket.updatedAt, read: `ticket/${ticket.id}` })) }
  }],
  ['line/', read => {
    const host = main(read), [id, section, ...extra] = read.rest.split('/')
    if (extra.length || section !== undefined && section !== 'evidence') throw new Error('Unknown line resource')
    const line = lineDetail(host.store, id!)
    if (!line) throw new Error('Unknown line')
    if (section === 'evidence') {
      if (!host.matters) throw new Error('Evidence view is unavailable')
      return host.matters.workEvidence({ kind: 'line', id: id! }, read.offset || undefined, Math.min(read.limit ?? 20, 50))
    }
    return line
  }],
  ['triage/matters', read => {
    const host = main(read)
    if (!host.matters) throw new Error('Evidence view is unavailable')
    const page = host.matters.overview({ before: read.offset || undefined, limit: Math.min(read.limit ?? 5, 25), active: true })
    return { ...page, groups: page.groups.map(({ members, ...group }) => ({ ...group,
      references: members.map(member => ({ reference: member.id, read: `triage/evidence/${member.id}` })) })), next_offset: page.nextBefore }
  }],
  ['triage/receipts', read => {
    const host = main(read)
    if (!host.productionOverview) throw new Error('Information receipts are unavailable')
    const page = host.productionOverview({ unresolved: true, before: read.offset || undefined, limit: Math.min(read.limit ?? 5, 25) })
    // Match the HTTP projection's JSON boundary before native tool transport validates the value.
    return JSON.parse(JSON.stringify({ ...page, groups: page.groups.map(group => ({ ...group,
      read: `triage/receipt/${group.id}/${group.generation}` })), next_offset: page.nextBefore }))
  }],
  ['triage/receipt/', read => {
    const host = main(read), [id, generation, ...extra] = read.rest.split('/')
    if (!id || !generation || !/^[1-9]\d*$/.test(generation) || extra.length) throw new Error('Unknown information receipt')
    if (!host.productionOverview) throw new Error('Information receipts are unavailable')
    const group = host.productionOverview({ id }).groups[0]
    if (!group) throw new Error('Unknown information receipt')
    if (group.generation !== Number(generation)) throw new Error('Receipt changed; read triage/receipts for its current reference')
    if (read.offset > 0 && group.redacted) throw new Error('Source access changed; read this receipt from offset 0 again')
    return sourcePage(read, 'information receipt', async () => {
      const inputs = group.redacted ? [] : group.items.map(item => ({ triggerId: item.triggerId,
        text: host.store.triggers.get(item.triggerId)?.text }))
      // Handoff IDs must be available on the first text page, ahead of long per-input reasons.
      const { id, generation, matters, ...receipt } = group
      return { id, generation, matters, ...receipt, inputs }
    })
  }],
  ['triage/evidence/', read => {
    const host = main(read)
    if (!host.matters) throw new Error('Evidence view is unavailable')
    const body = host.matters.readEvidence(read.rest)
    return sourcePage(read, 'evidence', async () => body)
  }],
  ['settings', read => main(read).settings.view()],
  ['settings/', read => text(read, JSON.stringify(main(read).settings.block(read.rest)))],
  ['prompts', read => {
    const host = main(read), current = host.prompts.current(), status = host.sessions.status()
    const history = host.prompts.history(read.offset, Math.min(read.limit ?? 20, 50)), skills = host.prompts.skills(current.config).map(([name]) => name)
    // The built-in parts whose text changed since the team overrode them, and those this version no longer has, which the
    // panel shows and the next save drops.
    const changes = host.prompts.defaultChanged(current.config)
    const changed = changes.filter(item => !item.removed).map(item => item.part)
    const removed = changes.filter(item => item.removed).map(item => item.part)
    return { revision: status.revision, read: `prompts/${current.revision}`, notification_pending: status.notificationPending,
      ...changed.length ? { default_changed: changed } : {}, ...removed.length ? { removed_parts: removed } : {},
      sessions: status.sessions.map(session => ({ session_id: session.sessionId, revision: session.revision })),
      skills: { built_in: skills.filter(name => !(name in current.config.skills)).map(name => `dsh-superagent-${name}`),
        team: Object.keys(current.config.skills).map(name => `dsh-superagent-${name}`) },
      items: history.revisions.map(({ previousRevision, savedAt, ...version }) =>
        ({ ...version, previous_revision: previousRevision, saved_at: savedAt })),
      next_offset: history.next_offset }
  }],
  // A worker Session may read only its current prompt revision and revisions it previously ran under.
  ['prompts/', read => {
    const { host, resource, rest, sessionId, ticketId } = read
    const prompts = host.prompts
    const bound = host.promptVersion(sessionId)
    const parts = () => Object.fromEntries(Object.entries(builtInParts()).map(([key, part]) => [key, part.text]))
    const version = rest === 'current' ? bound : rest === 'defaults' && !ticketId ? { revision: 0, config: defaultPrompts(), parts: parts() }
      : /^\d+$/.test(rest) ? (Number(rest) === 0 && prompts.current().revision === 0 ? prompts.current() : prompts.version(Number(rest))) : undefined
    if (!version || (ticketId && !host.mayRead(sessionId, version.revision))) throw new Error('Unknown or inaccessible prompt version')
    return text({ ...read, resource: rest === 'current' ? `prompts/${version.revision}` : resource }, JSON.stringify(version))
  }],
  ['prompt-preview/', read => {
    const body = main(read).pages.get(`${read.sessionId}:${read.resource}`)
    if (body === undefined) throw new Error('Unknown preview for this Session')
    return text(read, body)
  }],
  ['models', async read => {
    const host = main(read), catalog = await host.context.sessionController.modelCatalog(), settings = host.store.settings()
    const roles = { orchestrator: settings.eval.model, worker: settings.executor.model }
    return { default: catalog.default, roles, failures: catalog.failures,
      providers: catalog.groups.map(group => ({ id: group.id, name: group.name, count: group.models.length, read: `models/${group.id}` })) }
  }],
  ['models/', async read => {
    const models = (await main(read).context.sessionController.modelCatalog()).groups.find(group => group.id === read.rest)?.models
    if (!models) throw new Error('Unknown model provider')
    return list(read, (offset, count) => models.slice(offset, offset + count))
  }],
  ['feishu/', async read => {
    const source = trigger(read.host, read.rest.split('/')[0]!, read.ticketId)
    const ref = feishuRef(source)
    if (!ref) throw new Error('A Feishu source trigger is required')
    const commands = read.host.commands.withSignal(read.signal)
    return sourcePage(read, 'feishu', () => feishuRead(commands, ref, read.resource, read.host.feishuPageSize()))
  }],
  ['github/', read => sourcePage(read, 'github', () => readGithub(read.host.commands.withSignal(read.signal), read.resource))],
  ['trigger/', async read => {
    const { host, rest, ticketId, offset, signal } = read
    const [id, section, cursor, ...more] = rest.split('/')
    if (!id || more.length || (section !== undefined && section !== 'context') || cursor === '') throw new Error('Unknown context resource')
    const found = trigger(host, id, ticketId)
    const context = host.sources.threadContext(found)
    if (section === 'context') {
      if (!context) throw new Error('This Source does not provide original context')
      return sourcePage(read, found.source, async () => {
        const page = await context.read(host.commands.withSignal(signal), 'thread', cursor === undefined ? undefined : decodeURIComponent(cursor))
        return { ...page, ...(page.next ? { next_resource: `trigger/${id}/context/${encodeURIComponent(page.next)}` } : {}) }
      })
    }
    const ref = feishuRef(found)
    // Redact decision IDs, other tickets, and unreachable neighbour triggers when a worker session reads a trigger.
    const ticket = ticketId ? host.store.tickets.get(ticketId) : undefined
    const shown = (item: Trigger | undefined) => item && (!ticket || readable(host, ticket, item)) ? item : undefined
    const disposition = host.store.triggers.disposition(found.id)
    const visible = disposition && ticket ? { ...disposition, decisionId: undefined, fanout: disposition.fanout.filter(id => id === ticket.id) }
      : disposition
    // Omit card preview and self-reference because this resource returns the full text.
    const { preview: _preview, chars: _chars, read: _read, ...card } = triggerCard(found, visible)
    const parent = found.source === 'feishu' && typeof found.meta.parentId === 'string' ? found.meta.parentId : undefined
    const repliedTo = shown(parent ? host.store.triggers.get(feishuTriggerId(parent)) : undefined)
    const neighbours = host.store.read.neighbours(threadKey(found.threads[0]!), found.at, found.id)
    const around = { before: shown(neighbours.before), after: shown(neighbours.after) }
    return { ...card, ...await host.sourceLink(found, signal), acknowledgement: host.store.replyStatus(key('ack', found.id)) ?? 'not_requested',
      ...(ref ? { context: feishuReferences(ref) } : {}),
      ...(context ? { source_context_read: `trigger/${id}/context` } : {}),
      ...(offset === 0 ? {
        ...repliedTo ? { replied_to: triggerLine(repliedTo) } : {},
        around: { ...around.before ? { before: triggerLine(around.before) } : {}, ...around.after ? { after: triggerLine(around.after) } : {} },
      } : {}),
      ...text(read, found.text) }
  }],
  ['ticket/', async read => {
    const { host, resource, rest, ticketId, signal } = read
    const [id, section, part, ...more] = rest.split('/')
    if (!id || more.length) throw new Error('Unknown context resource')
    if (ticketId && ticketId !== id) throw new Error('Ticket does not belong to this worker')
    const ticket = host.store.tickets.get(id)
    if (!ticket) throw new UserError('unknownTicket')
    if (section === 'evidence') {
      if (!host.matters) throw new Error('Evidence view is unavailable')
      const target = { kind: 'ticket' as const, id }
      if (!part) return host.matters.workEvidence(target, read.offset || undefined, Math.min(read.limit ?? 20, 50))
      const body = host.matters.readEvidence(part, target)
      return sourcePage(read, 'evidence', async () => body)
    }
    if (section === undefined) {
      const running = runningAssignment(ticket) && workerSessionId(ticket.id)
      const retry = 'sessions' in host ? (host as MainResourceHost).sessions.modelRetry(running) : {}
      // Merge subscribed threads (including context-only subscriptions) and source-bound threads without duplicates.
      const bound = new Set((ticket.follows ?? []).map(follow => follow.thread))
      const subscribed = host.store.read.subscribedThreads().filter(thread => thread.subscriptions.includes(id))
      const marked = (key: string, context: boolean): TicketThread =>
        ({ thread: key, ...context ? { context: true } : {}, ...bound.has(key) ? { bound: true } : {} })
      const threads = [...subscribed.map(thread => marked(thread.key, !!thread.context?.includes(id))),
        ...[...bound].filter(key => !subscribed.some(thread => thread.key === key)).map(key => marked(key, false))]
      return { ...ticketDetails(ticket, threads, batchOf(host, ticket), !!ticketId),
        discussion_conclusion: host.store.get(KV.workbench.conclusion(id)),
        ...(ticket.execution?.executor !== 'dsh' ? { executionStages: host.store.get(KV.codex.stages(id)) } : {}),
        ...(ticket.execution?.handoffs?.length ? { executorHandoffs: ticket.execution.handoffs } : {}), ...retry }
    }
    if (section === 'assignments' || section === 'inputs') {
      if (part !== undefined) throw new Error('Unknown context resource')
      const size = Math.min(read.limit ?? (section === 'assignments' ? ASSIGNMENTS : INPUTS), 50)
      const { items, next_offset } = section === 'assignments'
        ? newestPage(ticket.assignments, read.offset, size, item => assignmentLine(ticket, item), resource)
        : newestPage(ticket.inputs, read.offset, size, input => inputLine(ticket, input, !!ticketId), resource)
      return { items, next_offset: next_offset ?? null }
    }
    if (section === 'reports') {
      if (part !== undefined) throw new Error('Unknown context resource')
      return reportHistory(ticket, read.offset, Math.min(read.limit ?? ASSIGNMENTS, 50))
    }
    let body: string
    if (section === 'input' && part) {
      // Render the input on demand with its resolved source link, matching either its short key or full input ID.
      const input = ticket.inputs.find(item => key(item.id) === part || item.id === part)
      const trigger = input?.kind === 'trigger' ? host.store.triggers.get(input.triggerId) : undefined
      const card = trigger && input?.kind === 'trigger' ? triggerMessage(trigger, await host.sourceLink(trigger, signal), input.note) : undefined
      const message = input && inputMessage(input, card)
      if (message === undefined) throw new Error('Unknown ticket input')
      body = message
    } else if (section === 'message' && part && /^\d+$/.test(part)) {
      const event = (await transcript(host, id, signal))[Number(part)]
      const entry = event && transcriptEntry(event)
      if (!entry) throw new Error('Unknown transcript entry')
      body = JSON.stringify(entry)
    } else if (section === 'report' && part) {
      const report = ticket.assignments.find(item => item.id === part)?.report
      if (!report) throw new Error('Unknown assignment report')
      const skills = report.skills?.length ? ['Skills:', ...report.skills.map(skill => `- ${skill.name}${skill.path ? ` (${skill.path})` : ''}`
        + `${skill.revision ? `, revision ${skill.revision}` : ''}${skill.template ? `, template: ${skill.template}` : ''}`)] : []
      body = [...report.method ? [`Method: ${report.method}`] : [], ...skills, ...skills.length ? [''] : [], report.summary].join('\n')
    } else if (part !== undefined) throw new Error('Unknown context resource')
    else if (section === 'assignment') body = ticket.execution?.assignment ?? ''
    else if (section === 'result') body = latestReport(ticket)?.summary ?? ''
    else if (section === 'transcript') {
      const events = await transcript(host, id, signal)
      const cacheKey = `${read.sessionId}:${read.resource}:${events.length}:${events.at(-1)?.seq ?? -1}`
      const cached = host.pages.get(cacheKey)
      if (cached !== undefined) body = cached
      else {
        const lines: string[] = []
        for (let index = events.length - 1; index >= 0; index--) {
          const summary = transcriptSummary(events[index]!, 80)
          if (summary) lines.push(JSON.stringify({ ...summary, read: `ticket/${id}/message/${index}` }))
        }
        body = lines.join('\n')
        host.pages.set(cacheKey, body)
      }
    } else throw new Error('Unknown context resource')
    return text(read, body)
  }],
]

/**
 * Read a paginated resource for the main Session or a ticket's worker Session.
 * Legacy prefixes (`event/`, `task/`, `observation/`) remain accepted so references in older Session history stay readable.
 */
export async function readResource(host: ResourceHost, resource: string, offset: number, limit: number | undefined, ticketId?: string,
  signal?: AbortSignal) {
  const name = resource.replace(/^event\//, 'trigger/').replace(/^task\//, 'ticket/').replace(/^observation\//, 'decision/')
  const route = ROUTES.find(([route]) => route.endsWith('/') ? name.startsWith(route) : name === route)
  if (!route) throw new Error('Unknown context resource')
  const sessionId = ticketId ? workerSessionId(ticketId) : host.masterId
  const rest = route[0].endsWith('/') ? name.slice(route[0].length) : ''
  return route[1]({ host, resource: name, rest, offset, sessionId, ...limit ? { limit } : {}, ...ticketId ? { ticketId } : {},
    ...signal ? { signal } : {} })
}
