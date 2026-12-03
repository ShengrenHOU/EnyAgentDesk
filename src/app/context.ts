/** Built-in prompt sections, role policies, and transcript projections for orchestrator and worker Sessions. */
import { bundledSkills, promptFile } from './skill-files.ts'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { preview, textPage } from './cards.ts'
export { textPage }

/** Built-in host-delivery and tool-usage rules shared by all Sessions; a team may override them (`builtInParts`). */
export const sharedPrompt = promptFile('shared')
export const masterPrompt = promptFile('orchestrator')
export const workerPrompt = promptFile('worker')
/** Built-in policy sections referenced by role prompts; a team may override them. */
export const guides: Readonly<Record<string, string>> = Object.fromEntries(['subscriptions', 'replies', 'dispatch', 'work']
  .map(name => [name, promptFile(name)]))
/** Bundled Source skills registered by dsh-superagent; a team may override their text. */
export const sourceSkills: Readonly<Record<'feishu' | 'github', string>> = { feishu: bundledSkills.feishu.content, github: bundledSkills.github.content }
export const cliNotes = promptFile('cli')
/** Default text for the team-editable prompt sections (communication, ticket scope, and PR delivery). */
export const teamDefaults = {
  communication: promptFile('team/communication'), scope: promptFile('team/scope'), delivery: promptFile('team/delivery'),
}

export const mainAdmissionPolicy = promptFile('admission')

const handoff = { shared: promptFile('handoff'), orchestrator: promptFile('handoff-orchestrator'), worker: promptFile('handoff-worker') }
export const handoffPolicy = (role: 'orchestrator' | 'worker'): string => `${handoff.shared}\n${handoff[role]}`

/** Retains message content while omitting streamed chunks, usage accounting, and reasoning blocks. */
export function transcriptEntry(event: SessionEvent) {
  if (event.type !== 'user/message' && event.type !== 'tool/result' && event.type !== 'assistant/message') return undefined
  const message = event.type === 'user/message' ? event.data : event.data.message
  return { type: event.type, message: { role: message.role, content: message.content.filter(block => block.type !== 'reasoning') } }
}

/** Bounded preview and size estimate for a transcript event without joining or stringifying multi-megabyte payloads. */
export function transcriptSummary(event: SessionEvent, maxPreviewChars: number): {
  type: 'user/message' | 'tool/result' | 'assistant/message'; preview: string; chars: number
} | undefined {
  if (event.type !== 'user/message' && event.type !== 'tool/result' && event.type !== 'assistant/message') return undefined
  const message = event.type === 'user/message' ? event.data : event.data.message
  const parts: string[] = []
  let prefixChars = 0, rawChars = 0, blockCount = 0
  for (const block of message.content) {
    if (block.type === 'reasoning') continue
    blockCount++
    const part = block.type === 'text' ? block.text : `[${block.type}]`
    rawChars += part.length
    if (prefixChars < 4096) {
      const slice = part.slice(0, 4096 - prefixChars)
      parts.push(slice)
      prefixChars += slice.length
    }
  }
  const chars = rawChars <= 2048 ? JSON.stringify(transcriptEntry(event)).length : rawChars + blockCount * 24 + 48
  return { type: event.type, preview: preview(parts.join(' ')).slice(0, maxPreviewChars), chars }
}
