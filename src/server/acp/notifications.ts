import type { Criterion, Todo } from '../../shared/types.js'
import type { ToolCall, ToolResult } from '../../shared/types.js'
import type { ChoiceOption } from '../../shared/protocol.js'
import type { CompactionRecord, SessionSnapshot, ToolCallWithResult } from '../events/types.js'
import type { StoredEvent } from '../events/types.js'
import type { AcpConfigOption } from './config-options.js'
import type { AcpAvailableCommand } from './commands.js'
import type { AskUserType } from './elicitation.js'
import type {
  AcpSessionMessageChunkUpdate,
  AcpSessionMessageUpdate,
  AcpSubAgentUpdate,
  SubAgentTracker,
} from './subagents.js'
import { serverT } from '../i18n.js'

export interface AcpTextContent {
  type: 'text'
  text: string
}

export interface AcpPlanEntry {
  content: string
  priority: 'high' | 'medium' | 'low'
  status: 'pending' | 'in_progress' | 'completed'
}

export type AcpToolKind =
  'read' | 'edit' | 'delete' | 'move' | 'search' | 'execute' | 'think' | 'fetch' | 'switch_mode' | 'other'

export type AcpSessionUpdate =
  | { sessionUpdate: 'user_message_chunk'; messageId: string; content: AcpTextContent }
  | { sessionUpdate: 'agent_message_chunk'; messageId: string; content: AcpTextContent }
  | { sessionUpdate: 'agent_thought_chunk'; messageId: string; content: AcpTextContent }
  | {
      sessionUpdate: 'tool_call'
      toolCallId: string
      title: string
      kind: AcpToolKind
      status: 'pending'
      rawInput: Record<string, unknown>
      locations?: Array<{ path: string }>
    }
  | {
      sessionUpdate: 'tool_call_update'
      toolCallId: string
      status: 'completed' | 'failed'
      content?: Array<{ type: 'content'; content: AcpTextContent }>
      rawOutput?: unknown
    }
  | { sessionUpdate: 'plan'; entries: AcpPlanEntry[] }
  // usage_update and session_info_update are base ACP session/update kinds —
  // every client implements them, so they are emitted unconditionally. The
  // plan_update/plan_removed and notice surfaces below are OpenFox extensions
  // gated on the client's plan and session.notices capabilities.
  | { sessionUpdate: 'usage_update'; used: number; size: number }
  | {
      sessionUpdate: 'plan_update'
      plan: { type: 'items'; planId: string; entries: AcpPlanEntry[] }
    }
  | { sessionUpdate: 'plan_removed'; planId: string }
  | {
      sessionUpdate: 'notice'
      severity: 'info' | 'warning' | 'error'
      title: string
      description?: string
    }
  | { sessionUpdate: 'session_info_update'; title?: string; updatedAt?: string }
  // ACP protocol session-compaction surface. The union mirrors the protocol
  // schema (all four statuses + error, and the streaming chunk variant) so
  // the type stays wire-compatible as the protocol evolves. OpenFox emits
  // `in_progress` when a compaction starts and exactly one terminal status
  // (`completed`, `failed` or `cancelled`) when it ends.
  | {
      sessionUpdate: 'compaction_update'
      compactionId: string
      status: 'in_progress' | 'completed' | 'failed' | 'cancelled'
      summary?: Array<{ type: 'text'; text: string }>
      error?: string
    }
  | { sessionUpdate: 'compaction_summary_chunk'; compactionId: string; content: AcpTextContent }
  | { sessionUpdate: 'current_mode_update'; currentModeId: string }
  | { sessionUpdate: 'config_option_update'; configOptions: AcpConfigOption[] }
  | { sessionUpdate: 'available_commands_update'; availableCommands: AcpAvailableCommand[] }
  | AcpSubAgentUpdate
  | AcpSessionMessageUpdate
  | AcpSessionMessageChunkUpdate

export interface AcpUpdateFrame {
  jsonrpc: '2.0'
  method: 'session/update'
  params: { sessionId: string; update: AcpSessionUpdate }
}

export interface UpdateOptions {
  getCriteria?: (() => Criterion[] | undefined) | undefined
  compactionCapable?: boolean
  planCapable?: boolean
}

const CRITERIA_PLAN_ID = 'plan-1'
const TODOS_PLAN_ID = 'plan-todos'

const TOOL_KINDS: Record<string, AcpToolKind> = {
  read_file: 'read',
  write_file: 'edit',
  edit_file: 'edit',
  glob: 'search',
  grep: 'search',
  run_command: 'execute',
  web_fetch: 'fetch',
  web_search: 'fetch',
}

export function toolKind(name: string): AcpToolKind {
  return TOOL_KINDS[name] ?? 'other'
}

function toolCallTitle(name: string, args: Record<string, unknown>): string {
  const path = typeof args['path'] === 'string' ? args['path'] : undefined
  if (path) return `${name} ${path}`
  const command = typeof args['command'] === 'string' ? args['command'] : undefined
  if (command) return `${name} ${command}`
  return name
}

function criterionPlanStatus(status: Criterion['status']): AcpPlanEntry['status'] {
  if (status.type === 'pending') return 'pending'
  if (status.type === 'in_progress') return 'in_progress'
  return 'completed'
}

function criteriaToPlanEntries(criteria: Criterion[]): AcpPlanEntry[] {
  return criteria.map((criterion) => ({
    content: criterion.description,
    priority: 'medium' as const,
    status: criterionPlanStatus(criterion.status),
  }))
}

function todosToPlanEntries(todos: Todo[]): AcpPlanEntry[] {
  return todos.map((todo) => ({
    content: todo.content,
    priority: 'medium' as const,
    status: todo.status,
  }))
}

export function toolCallUpdate(toolCall: ToolCall): AcpSessionUpdate {
  const path = typeof toolCall.arguments?.['path'] === 'string' ? toolCall.arguments['path'] : undefined
  return {
    sessionUpdate: 'tool_call',
    toolCallId: toolCall.id,
    title: toolCallTitle(toolCall.name, toolCall.arguments),
    kind: toolKind(toolCall.name),
    status: 'pending',
    rawInput: toolCall.arguments,
    ...(path !== undefined ? { locations: [{ path }] } : {}),
  }
}

export function toolResultUpdate(toolCallId: string, result: ToolResult): AcpSessionUpdate {
  const text = result.output ?? result.error
  return {
    sessionUpdate: 'tool_call_update',
    toolCallId,
    status: result.success ? 'completed' : 'failed',
    ...(text !== undefined ? { content: [{ type: 'content', content: { type: 'text', text } }] } : {}),
    rawOutput: result,
  }
}

function snapshotToolCallUpdates(toolCall: ToolCallWithResult): AcpSessionUpdate[] {
  // ask_user is never a tool_call in ACP — the question is surfaced as an
  // elicitation (or plain text), never as a tool_call frame.
  if (toolCall.name === 'ask_user') return []
  const updates: AcpSessionUpdate[] = [toolCallUpdate(toolCall)]
  if (toolCall.result !== undefined) {
    updates.push(toolResultUpdate(toolCall.id, toolCall.result))
  }
  return updates
}

export function compactionUpdate(record: CompactionRecord): AcpSessionUpdate {
  return {
    sessionUpdate: 'compaction_update',
    compactionId: record.newWindowId,
    status: 'completed',
    ...(record.summary ? { summary: [{ type: 'text', text: record.summary }] } : {}),
  }
}

interface CompactionEventData {
  newWindowId?: string
  error?: string
  summary?: string
  subAgentId?: string
  subAgentType?: string
}

function compactionStatusUpdate(
  data: CompactionEventData,
  options: UpdateOptions | undefined,
  status: 'in_progress' | 'completed' | 'failed' | 'cancelled',
): AcpSessionUpdate | null {
  if (!options?.compactionCapable || data.subAgentId || !data.newWindowId) return null
  return {
    sessionUpdate: 'compaction_update',
    compactionId: data.newWindowId,
    status,
    ...(data.error ? { error: data.error } : {}),
    ...(data.summary ? { summary: [{ type: 'text', text: data.summary }] } : {}),
  }
}

/**
 * Expand the messages absorbed into a turn snapshot into ACP session updates.
 *
 * After a completed turn, cleanupOldEvents deletes the raw message/tool events
 * and the snapshot becomes the only source of history — replaying raw events
 * alone would drop the entire conversation.
 *
 * Compaction entities survive the same prune (they are absorbed into
 * `snapshot.contextWindows`), so they are interleaved with the messages by
 * timestamp — otherwise a loading client would never see them, while a live
 * client does.
 */
export function sortedCompactionUpdates(
  contextWindows: CompactionRecord[] | undefined,
  compactionCapable: boolean | undefined,
): Array<{ timestamp: number; update: AcpSessionUpdate }> {
  if (!compactionCapable) return []
  return (contextWindows ?? [])
    .filter((record) => !record.subAgentId)
    .sort((a, b) => a.timestamp - b.timestamp)
    .map((record) => ({ timestamp: record.timestamp, update: compactionUpdate(record) }))
}

export function snapshotUsageUpdate(snapshot: SessionSnapshot): AcpSessionUpdate | null {
  const state = snapshot.contextState as { currentTokens?: unknown; maxTokens?: unknown } | undefined
  if (!state || typeof state.currentTokens !== 'number' || typeof state.maxTokens !== 'number') return null
  return { sessionUpdate: 'usage_update', used: state.currentTokens, size: state.maxTokens }
}

export function toAcpSessionUpdatesForSnapshot(snapshot: SessionSnapshot, options?: UpdateOptions): AcpSessionUpdate[] {
  const compactions = sortedCompactionUpdates(snapshot.contextWindows, options?.compactionCapable)
  let compactionIndex = 0
  const updates: AcpSessionUpdate[] = []
  const flushCompactions = (beforeTimestamp: number) => {
    while (compactionIndex < compactions.length) {
      const next = compactions[compactionIndex]
      if (!next || next.timestamp > beforeTimestamp) break
      updates.push(next.update)
      compactionIndex++
    }
  }

  for (const message of snapshot.messages) {
    flushCompactions(message.timestamp)
    if (message.subAgentId || message.subAgentType) continue
    if (message.role === 'user') {
      if (message.isSystemGenerated || !message.content) continue
      updates.push({
        sessionUpdate: 'user_message_chunk',
        messageId: message.id,
        content: { type: 'text', text: message.content },
      })
      continue
    }
    if (message.role !== 'assistant') continue
    if (message.thinkingContent) {
      updates.push({
        sessionUpdate: 'agent_thought_chunk',
        messageId: message.id,
        content: { type: 'text', text: message.thinkingContent },
      })
    }
    for (const toolCall of message.toolCalls ?? []) {
      updates.push(...snapshotToolCallUpdates(toolCall))
    }
    if (message.content) {
      updates.push({
        sessionUpdate: 'agent_message_chunk',
        messageId: message.id,
        content: { type: 'text', text: message.content },
      })
    }
  }
  // Compactions after the last message (e.g. the most recent one) still land
  // at the end of the replay
  flushCompactions(Number.MAX_VALUE)
  const usageUpdate = snapshotUsageUpdate(snapshot)
  if (usageUpdate) updates.push(usageUpdate)
  return updates
}

export function toAcpSessionUpdate(event: StoredEvent, options?: UpdateOptions): AcpSessionUpdate | null {
  switch (event.type) {
    case 'message.delta': {
      const data = event.data as { messageId: string; content: string; subAgentType?: string }
      if (data.subAgentType) return null
      return {
        sessionUpdate: 'agent_message_chunk',
        messageId: data.messageId,
        content: { type: 'text', text: data.content },
      }
    }
    case 'message.thinking': {
      const data = event.data as { messageId: string; content: string }
      return {
        sessionUpdate: 'agent_thought_chunk',
        messageId: data.messageId,
        content: { type: 'text', text: data.content },
      }
    }
    case 'tool.call': {
      const toolCall = (event.data as { toolCall: ToolCall }).toolCall
      if (toolCall.name === 'ask_user') return null
      return toolCallUpdate(toolCall)
    }
    case 'tool.result': {
      const { toolCallId, result } = event.data as { toolCallId: string; result: ToolResult }
      return toolResultUpdate(toolCallId, result)
    }
    case 'chat.ask_user': {
      // Never a tool_call in ACP — the question surfaces as an elicitation
      // (or plain text), so the event has no session/update frame.
      return null
    }
    case 'criteria.set': {
      const criteria = (event.data as { criteria: Criterion[] }).criteria
      if (options?.planCapable) {
        if (criteria.length === 0) return { sessionUpdate: 'plan_removed', planId: CRITERIA_PLAN_ID }
        return {
          sessionUpdate: 'plan_update',
          plan: { type: 'items', planId: CRITERIA_PLAN_ID, entries: criteriaToPlanEntries(criteria) },
        }
      }
      return { sessionUpdate: 'plan', entries: criteriaToPlanEntries(criteria) }
    }
    case 'criterion.updated': {
      const criteria = options?.getCriteria?.()
      if (!criteria) return null
      if (options?.planCapable) {
        return {
          sessionUpdate: 'plan_update',
          plan: { type: 'items', planId: CRITERIA_PLAN_ID, entries: criteriaToPlanEntries(criteria) },
        }
      }
      return { sessionUpdate: 'plan', entries: criteriaToPlanEntries(criteria) }
    }
    case 'todo.updated': {
      const todos = (event.data as { todos: Todo[] }).todos
      if (options?.planCapable) {
        return {
          sessionUpdate: 'plan_update',
          plan: { type: 'items', planId: TODOS_PLAN_ID, entries: todosToPlanEntries(todos) },
        }
      }
      return { sessionUpdate: 'plan', entries: todosToPlanEntries(todos) }
    }
    case 'context.state': {
      const data = event.data as { currentTokens?: unknown; maxTokens?: unknown; subAgentId?: string }
      if (data.subAgentId) return null
      if (typeof data.currentTokens !== 'number' || typeof data.maxTokens !== 'number') return null
      return { sessionUpdate: 'usage_update', used: data.currentTokens, size: data.maxTokens }
    }
    case 'session.name_generated': {
      const data = event.data as { name?: unknown }
      if (typeof data.name !== 'string' || data.name === '') return null
      return { sessionUpdate: 'session_info_update', title: data.name }
    }
    case 'mode.changed': {
      const data = event.data as { mode?: unknown }
      if (typeof data.mode !== 'string') return null
      return { sessionUpdate: 'current_mode_update', currentModeId: data.mode }
    }
    case 'context.compacted': {
      // Requires the client's session.compaction capability, applies to live
      // delivery and history replay alike. Sub-agent compactions never rotate
      // the parent window, so they are not session-level entities.
      return compactionStatusUpdate(event.data as CompactionEventData, options, 'completed')
    }
    case 'context.compaction_started':
      return compactionStatusUpdate(event.data as CompactionEventData, options, 'in_progress')
    case 'context.compaction_failed':
      return compactionStatusUpdate(event.data as CompactionEventData, options, 'failed')
    case 'context.compaction_cancelled':
      return compactionStatusUpdate(event.data as CompactionEventData, options, 'cancelled')
    default:
      return null
  }
}

export function toAcpUpdateFrame(event: StoredEvent, options?: UpdateOptions): AcpUpdateFrame | null {
  const update = toAcpSessionUpdate(event, options)
  if (!update) return null
  return { jsonrpc: '2.0', method: 'session/update', params: { sessionId: event.sessionId, update } }
}

export interface AskUserData {
  callId: string
  question: string
  type: AskUserType | undefined
  options: ChoiceOption[] | undefined
}

export interface AcpEventNotifierOptions {
  write: (line: string) => void
  getCriteria?: () => Criterion[] | undefined
  compactionCapable?: boolean
  planCapable?: boolean
  noticesCapable?: boolean
  /**
   * Supply the session's live config options so a mode.changed streamed mid-turn
   * also emits a config_option_update (in addition to current_mode_update for
   * legacy clients). The getter may be async (agent loading) — the caller awaits handle().
   */
  getConfigOptions?: () => Promise<AcpConfigOption[]> | AcpConfigOption[]
  /**
   * Form elicitation is available on this client — a chat.ask_user event triggers
   * an elicitation/create request (awaited before subsequent events are flushed).
   */
  onAskUser?: (data: AskUserData) => Promise<void>
  /**
   * Routes sub-agent-internal events (child messages, tool calls and results)
   * to the child session when the client advertised the subagents capability,
   * or drops them otherwise. Consumed events are not emitted as parent frames.
   */
  subAgentTracker?: SubAgentTracker
  /**
   * Shared danger-zone episode state. A new notifier is built per prompt
   * turn, so the flag must outlive the notifier — pass a per-session object
   * (one warning per entry into the danger zone, not per turn).
   */
  dangerZoneState?: DangerZoneState
}

export interface DangerZoneState {
  active: boolean
}

export class AcpEventNotifier {
  private readonly write: (line: string) => void
  private readonly getCriteria: (() => Criterion[] | undefined) | undefined
  private readonly compactionCapable: boolean
  private readonly planCapable: boolean
  private readonly noticesCapable: boolean
  private readonly dangerZoneState: DangerZoneState
  private readonly getConfigOptions: (() => Promise<AcpConfigOption[]> | AcpConfigOption[]) | undefined
  private readonly onAskUser: ((data: AskUserData) => Promise<void>) | undefined
  private readonly subAgentTracker: SubAgentTracker | undefined
  /** Tool call ids of ask_user calls — tool.result events carry no tool name,
   *  so their suppression is matched against the ids seen in tool.call. */
  private readonly askUserToolCallIds = new Set<string>()

  constructor(options: AcpEventNotifierOptions) {
    this.write = options.write
    this.getCriteria = options.getCriteria
    this.compactionCapable = options.compactionCapable ?? false
    this.planCapable = options.planCapable ?? false
    this.noticesCapable = options.noticesCapable ?? false
    this.dangerZoneState = options.dangerZoneState ?? { active: false }
    this.getConfigOptions = options.getConfigOptions
    this.onAskUser = options.onAskUser
    this.subAgentTracker = options.subAgentTracker
  }

  private skipAskUserEvent(event: StoredEvent): boolean {
    if (event.type === 'tool.call') {
      const toolCall = (event.data as { toolCall: ToolCall }).toolCall
      if (toolCall.name === 'ask_user') {
        this.askUserToolCallIds.add(toolCall.id)
        return true
      }
      return false
    }
    if (event.type === 'tool.result') {
      return this.askUserToolCallIds.has((event.data as { toolCallId: string }).toolCallId)
    }
    return false
  }

  async handle(event: StoredEvent): Promise<void> {
    if (event.type === 'chat.ask_user') {
      if (this.onAskUser) await this.onAskUser(event.data as AskUserData)
      return
    }
    if (this.subAgentTracker && (await this.subAgentTracker.handle(event))) return
    if (this.skipAskUserEvent(event)) return
    const frame = toAcpUpdateFrame(event, {
      getCriteria: this.getCriteria,
      compactionCapable: this.compactionCapable,
      planCapable: this.planCapable,
    })
    if (frame) {
      this.write(JSON.stringify(frame) + '\n')
      if (frame.params.update.sessionUpdate === 'current_mode_update' && this.getConfigOptions) {
        const configOptions = await this.getConfigOptions()
        this.write(
          JSON.stringify({
            jsonrpc: '2.0' as const,
            method: 'session/update' as const,
            params: {
              sessionId: event.sessionId,
              update: { sessionUpdate: 'config_option_update', configOptions },
            },
          }) + '\n',
        )
      }
    }
    this.trackDangerZone(event)
  }

  private trackDangerZone(event: StoredEvent): void {
    if (event.type !== 'context.state') return
    const data = event.data as { dangerZone?: unknown; subAgentId?: string }
    if (data.subAgentId) return
    const danger = data.dangerZone === true
    if (danger && !this.dangerZoneState.active && this.noticesCapable) {
      this.write(
        JSON.stringify({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: event.sessionId,
            update: {
              sessionUpdate: 'notice',
              severity: 'warning',
              title: serverT({ en: 'Context window nearly full', fr: 'Fenêtre de contexte bientôt pleine' }),
              description: serverT({
                en: 'The conversation is approaching the context window limit — consider compacting it.',
                fr: 'La conversation approche de la limite de la fenêtre de contexte — pensez à la compacter.',
              }),
            },
          },
        }) + '\n',
      )
    }
    this.dangerZoneState.active = danger
  }
}
