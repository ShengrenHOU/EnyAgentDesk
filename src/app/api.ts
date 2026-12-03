/** Type-only management API contract between the web panel and host routes, imported by the panel without bundling host code. */
import type { TriageMatters } from './triage-matters.ts'
import type { AutomaticTriage } from './automatic-triage.ts'
import type { ProductionTriage } from './production-triage.ts'
import type { productionOverview } from './production-triage.ts'
import type { ModelCatalog } from '@deepseek-ai/dsh-api-session-controller/types'
import type { PromptConfig, Prompts } from './prompts.ts'
import type { PromptsView, StateView, TicketPageView } from './http.ts'
import type { HistoryView } from './settings-history.ts'
import type { OverviewView, OwnerDeskView } from './views/overview.ts'
import type { SettingsView } from './views/settings.ts'
import type { SourceStatusView } from './views/sources.ts'
import type { DecisionListView, SearchView, ThreadDetailView, ThreadListView } from './views/threads.ts'
import type { TicketListView } from './views/tickets.ts'
import type { ExecutorTransfer } from './tools/routing.ts'
import type { FollowupRequest, FollowupReceipt, Followups } from './followups.ts'
import type { ManagementPatch, updateTicketManagement } from './management.ts'
import type { LinesView } from './lines.ts'
import type { ReadResults } from './read-models.ts'

export const TICKET_FILTERS = ['open', 'person', 'working', 'idle', 'ended'] as const
export const THREAD_FILTERS = ['subscribed', 'evaluating', 'recent', 'all'] as const
export type TicketFilter = typeof TICKET_FILTERS[number]
export type ThreadFilter = typeof THREAD_FILTERS[number]
interface Paged { offset?: number; limit?: number }
/** Whether a context update was already injected into the main Session or is still pending delivery. */
type Delivery = 'injected' | 'pending'

export interface Api {
  'GET workbench': { response: ReturnType<typeof import('./views/overview.ts').workbenchView> }
  'GET source-health': { response: ReturnType<typeof import('./views/sources.ts').sourcesHealth> }
  'GET automatic-triage': { query?: { after?: number }; response: ReturnType<AutomaticTriage['status']> }
  'POST automatic-triage/recover': { body: { owners: Parameters<AutomaticTriage['recover']>[0]; action: 'retry' | 'release' | 'dismiss' }; response: ReturnType<AutomaticTriage['recover']> }
  'POST production-triage/:id/retry': { body: { generation: number }; response: Pick<ReturnType<ProductionTriage['retry']>, 'id' | 'generation' | 'state'> }
  'POST triage/dismiss-blocked': { response: { automaticGroups: number; automaticMessages: number; productionBatches: number; productionMessages: number } }
  'GET state': { response: StateView }
  'GET production-triage': { query?: { before?: number; limit?: number; unresolved?: boolean }; response: ReturnType<typeof productionOverview> }
  'GET triage-matters': { query?: { before?: number; limit?: number; active?: boolean }; response: ReturnType<TriageMatters['overview']> }
  'GET overview': { response: OverviewView }
  'GET owner-desk': { response: OwnerDeskView }
  'GET followups': { response: ReturnType<Followups['pending']> }
  'GET followups/automations': { response: Awaited<ReturnType<Followups['automations']>> }
  'POST tickets/:id/followup/migrate': { body: { request_id: string }; response: Awaited<ReturnType<Followups['migrate']>> }
  'DELETE tickets/:id/followup/automation': { query: { request_id: string }; response: Awaited<ReturnType<Followups['cancelAutomation']>> }
  'GET search': { query: { q: string }; response: SearchView }
  'GET sources': { response: SourceStatusView[] }
  'GET settings': { response: SettingsView }
  'POST sources/:id/labels': { response: { added: string[] } }
  'GET threads': { query?: Paged & { filter?: ThreadFilter }; response: ThreadListView }
  'GET threads/:key': { query?: { limit?: number; before?: string; around?: string }; response: ThreadDetailView }
  'POST threads/:key/unsubscribe': { response: { removed: boolean; thread: string; context_delivery: Delivery } }
  'POST triggers/:id/requeue': { response: { queued: boolean } }
  'GET decisions': { query?: Paged & { kind?: string; window?: '24h' }; response: DecisionListView }
  'POST decisions/:id/dismiss': { response: { dismissed: true } }
  'GET tickets': { query?: Paged & { state?: TicketFilter }; response: TicketListView }
  'GET tickets/:id': { response: TicketPageView }
  'GET tickets/:id/evidence': { query?: { before?: number }; response: ReturnType<TriageMatters['workEvidence']> }
  'GET lines': { response: LinesView }
  'GET lines/:id': { response: NonNullable<ReadResults['line']> }
  'GET lines/:id/evidence': { query?: { before?: number }; response: ReturnType<TriageMatters['workEvidence']> }
  'POST lines/:id/membership': { body: { ticketId: string; targetLineId: string | null; evidence: string }; response: { changed: boolean } }
  'PUT tickets/:id/management': { body: ManagementPatch; response: ReturnType<typeof updateTicketManagement> }
  'POST tickets/:id/executor': { body: ExecutorTransfer; response: { changed: boolean; executor: 'codex' | 'dsh' } }
  'POST tickets/:id/followup': { body: FollowupRequest; response: FollowupReceipt }
  'DELETE tickets/:id/followup': { query?: { request_id?: string; all?: 'true' }; response: ReturnType<Followups['cancel']> }
  'POST tickets/:id/retry': { response: { retried: true } }
  'POST tickets/:id/continue': { body: { instruction: string }; response: { continued: true; ticketId: string; executor: 'dsh' } }
  'POST tickets/:id/stop': { body: { reason?: string }; response: { stopped: true } }
  'POST executor/pause': { body: { paused: boolean }; response: { paused: boolean } }
  'POST main/view': { body: { sessionId: string; viewId: string; active: boolean }; response: { held: boolean } }
  'PUT settings/:block': { body: { value: unknown; revision: number }; response: { revision: number; restarting: boolean } }
  'GET policy/history': { response: HistoryView }
  'POST policy-sync/:id': { response: { policy: unknown } }
  'POST setup/check': { response: { restarting: true } }
  'GET models': { response: ModelCatalog }
  'GET prompts': { query?: { revision?: number; offset?: number }; response: PromptsView }
  'PUT prompts': { body: { config: PromptConfig; baseRevision: number }; response: { revision: number; context_delivery: Delivery } }
  'POST prompts/preview': { body: PromptConfig; response: ReturnType<Prompts['preview']> }
}
type Path<K> = K extends `${string} ${infer P}` ? P : never
type Params<P> = P extends `${string}:${infer Name}/${infer Rest}` ? Record<Name, string> & Params<Rest>
  : P extends `${string}:${infer Name}` ? Record<Name, string> : unknown
export type RouteParams<K extends keyof Api> = Params<Path<K>>
export type ApiRequest<K extends keyof Api> = RouteParams<K> & Omit<Api[K], 'response'>
export type ApiResponse<K extends keyof Api> = Api[K]['response']
