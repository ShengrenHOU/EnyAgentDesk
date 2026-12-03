/** One immutable live-preferred Session read without creating or resuming an Agent. */
import type { SessionQueryEngine } from '@deepseek-ai/dsh-session-query'
import type { SessionInspection } from '@deepseek-ai/dsh-session-persistence'
import type { SessionEvent, SessionId } from '@deepseek-ai/dsh-session'

export async function inspectSession(query: Pick<SessionQueryEngine, 'observeSession'>, sessionId: string,
  signal?: AbortSignal): Promise<SessionInspection> {
  using observation = await query.observeSession(sessionId as SessionId, { signal, projectionMode: 'none' })
  return { meta: observation.header, inheritedEventCount: observation.inheritedEventCount, events: observation.events }
}

/** O(1) lookup on contiguous Session logs and tail boundaries, with reverse fallback for sparse fixtures. */
export function eventIndexAtSeq(events: readonly SessionEvent[], seq: number): number {
  if (!Number.isSafeInteger(seq) || seq < 0 || !events.length) return -1
  if (seq < events.length && events[seq]?.seq === seq) return seq
  if (events.at(-1)?.seq === seq) return events.length - 1
  for (let index = events.length - 1; index >= 0; index--) {
    if (events[index]?.seq === seq) return index
  }
  return -1
}
