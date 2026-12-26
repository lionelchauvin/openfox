import type { SessionSnapshot, StoredEvent, TurnEvent } from '../events/types.js'
import type { ToolResult } from '../../shared/types.js'
import type { AcpSessionUpdate } from './notifications.js'
import { snapshotUsageUpdate, sortedCompactionUpdates, toolCallUpdate, toolResultUpdate } from './notifications.js'

export type AcpSubAgentStopReason = 'end_turn' | 'cancelled' | 'error' | 'unknown'

export interface AcpSubAgentStateUpdate {
  state: 'running' | 'idle' | 'requires_action' | 'unknown'
  stopReason?: AcpSubAgentStopReason
}

export interface AcpSubAgentUpdate {
  sessionUpdate: 'subagent_update'
  sessionId: string
  title?: string
  description?: string
  capabilities?: { cancel?: Record<string, unknown> | null }
  state?: AcpSubAgentStateUpdate
  cwd?: string
}

export interface AcpSessionMessageUpdate {
  sessionUpdate: 'session_message'
  sessionId: string
  messageId: string
  senderSessionId?: string
  recipientSessionId?: string
  content?: Array<{ type: 'text'; text: string }>
}

export interface AcpSessionMessageChunkUpdate {
  sessionUpdate: 'session_message_chunk'
  messageId: string
  content: { type: 'text'; text: string }
}

export type AcpSubAgentFrame = AcpSubAgentUpdate | AcpSessionMessageUpdate

export interface AnnouncedSubAgentRecord {
  parentSessionId: string
  subAgentType?: string
  finished: boolean
}

export class AnnouncedSubAgents {
  private readonly records = new Map<string, AnnouncedSubAgentRecord>()

  register(parentSessionId: string, childId: string, subAgentType?: string): void {
    this.records.set(childId, {
      parentSessionId,
      ...(subAgentType !== undefined ? { subAgentType } : {}),
      finished: false,
    })
  }

  isAnnounced(childId: string): boolean {
    return this.records.has(childId)
  }

  getRecord(childId: string): AnnouncedSubAgentRecord | undefined {
    return this.records.get(childId)
  }

  markFinished(childId: string): void {
    const record = this.records.get(childId)
    if (record) record.finished = true
  }

  isFinished(childId: string): boolean {
    return this.records.get(childId)?.finished === true
  }
}

export interface SubAgentTrackerOptions {
  capable: boolean
  parentSessionId: string
  cwd?: string
  compactionCapable?: boolean
  announced: AnnouncedSubAgents
  write: (sessionId: string, update: AcpSessionUpdate) => void
  getAgentDef?: (subAgentType: string) => Promise<{ name: string; description?: string } | undefined>
}

interface ChildRecord {
  subAgentType?: string
  associatedToolCallId?: string
  finished: boolean
}

interface PendingCall {
  toolCallId: string
  subAgentType?: string
  associated: boolean
}

function stopReasonFor(result: ToolResult): AcpSubAgentStopReason {
  if (result.success) return 'end_turn'
  if (result.error === 'Aborted') return 'cancelled'
  return 'error'
}

export class SubAgentTracker {
  private readonly capable: boolean
  private readonly parentSessionId: string
  private readonly cwd: string | undefined
  private readonly compactionCapable: boolean
  private readonly announced: AnnouncedSubAgents
  private readonly write: (sessionId: string, update: AcpSessionUpdate) => void
  private readonly getAgentDef:
    ((subAgentType: string) => Promise<{ name: string; description?: string } | undefined>) | undefined
  private readonly messageToChild = new Map<string, string>()
  private readonly children = new Map<string, ChildRecord>()
  private readonly pendingCalls: PendingCall[] = []
  private readonly toolCallToChild = new Map<string, string>()
  private readonly askUserToolCallIds = new Set<string>()
  private readonly definitionCache = new Map<string, Promise<{ name: string; description?: string } | undefined>>()

  constructor(options: SubAgentTrackerOptions) {
    this.capable = options.capable
    this.parentSessionId = options.parentSessionId
    this.cwd = options.cwd
    this.compactionCapable = options.compactionCapable ?? false
    this.announced = options.announced
    this.write = options.write
    this.getAgentDef = options.getAgentDef
  }

  /**
   * Route one turn event. Returns true when the event was consumed (it must
   * not be emitted as a parent-level session/update), false when the caller
   * should fall through to the regular parent handling.
   */
  async handle(event: StoredEvent): Promise<boolean> {
    switch (event.type) {
      case 'message.start': {
        const data = event.data as Extract<TurnEvent, { type: 'message.start' }>['data']
        if (!data.subAgentId) return false
        const childId = data.subAgentId
        this.messageToChild.set(data.messageId, childId)
        if (!this.capable) return true
        await this.ensureChild(childId, data.subAgentType)
        if (data.messageKind === 'auto-prompt' && data.content) {
          this.write(childId, {
            sessionUpdate: 'session_message',
            sessionId: childId,
            messageId: data.messageId,
            senderSessionId: this.parentSessionId,
            recipientSessionId: childId,
          })
          this.write(childId, {
            sessionUpdate: 'session_message_chunk',
            messageId: data.messageId,
            content: { type: 'text', text: data.content },
          })
        }
        return true
      }
      case 'context.state': {
        const data = event.data as { subAgentId?: string; currentTokens?: unknown; maxTokens?: unknown }
        if (!data.subAgentId) return false
        if (!this.capable) return true
        if (!this.children.has(data.subAgentId) || this.isChildFinished(data.subAgentId)) return true
        if (typeof data.currentTokens !== 'number' || typeof data.maxTokens !== 'number') return true
        this.write(data.subAgentId, {
          sessionUpdate: 'usage_update',
          used: data.currentTokens,
          size: data.maxTokens,
        })
        return true
      }
      case 'message.delta':
        return this.handleChildContentEvent(event, 'agent_message_chunk')
      case 'message.thinking':
        return this.handleChildContentEvent(event, 'agent_thought_chunk')
      case 'tool.call': {
        const data = event.data as Extract<TurnEvent, { type: 'tool.call' }>['data']
        const childId = this.messageToChild.get(data.messageId)
        if (!childId) {
          if (this.capable && data.toolCall.name === 'call_sub_agent') {
            const subAgentType =
              typeof data.toolCall.arguments?.['subAgentType'] === 'string'
                ? (data.toolCall.arguments['subAgentType'] as string)
                : undefined
            const pending: PendingCall = {
              toolCallId: data.toolCall.id,
              ...(subAgentType !== undefined ? { subAgentType } : {}),
              associated: false,
            }
            this.pendingCalls.push(pending)
            this.associateWithExistingChild(pending)
          }
          return false
        }
        if (!this.capable) return true
        if (this.isChildFinished(childId)) return true
        if (data.toolCall.name === 'ask_user') {
          this.askUserToolCallIds.add(data.toolCall.id)
          return true
        }
        this.write(childId, toolCallUpdate(data.toolCall))
        return true
      }
      case 'tool.result': {
        const data = event.data as Extract<TurnEvent, { type: 'tool.result' }>['data']
        const trackedChildId = this.toolCallToChild.get(data.toolCallId)
        if (trackedChildId) {
          this.toolCallToChild.delete(data.toolCallId)
          this.finishChild(trackedChildId, data.result)
          return false
        }
        const childId = this.messageToChild.get(data.messageId)
        if (!childId) return false
        if (!this.capable) return true
        if (this.askUserToolCallIds.has(data.toolCallId)) return true
        if (this.isChildFinished(childId)) return true
        this.write(childId, toolResultUpdate(data.toolCallId, data.result))
        return true
      }
      default:
        return false
    }
  }

  /** Turn ended — any child still running is no longer observable. */
  sweep(): void {
    if (!this.capable) return
    for (const [childId, child] of this.children) {
      if (child.finished) continue
      child.finished = true
      this.announced.markFinished(childId)
      this.write(this.parentSessionId, {
        sessionUpdate: 'subagent_update',
        sessionId: childId,
        state: { state: 'idle', stopReason: 'unknown' },
      })
    }
  }

  cancelChild(childId: string): boolean {
    const child = this.children.get(childId)
    if (!child || child.finished) return false
    child.finished = true
    this.announced.markFinished(childId)
    this.write(this.parentSessionId, {
      sessionUpdate: 'subagent_update',
      sessionId: childId,
      state: { state: 'idle', stopReason: 'cancelled' },
    })
    return true
  }

  async replaySnapshot(snapshot: SessionSnapshot): Promise<void> {
    if (!this.capable) return

    const resultsByToolCallId = new Map<string, ToolResult>()
    for (const message of snapshot.messages) {
      for (const toolCall of message.toolCalls ?? []) {
        if (toolCall.result !== undefined) resultsByToolCallId.set(toolCall.id, toolCall.result)
      }
    }

    const compactions = sortedCompactionUpdates(snapshot.contextWindows, this.compactionCapable)
    let compactionIndex = 0
    const flushCompactions = (beforeTimestamp: number) => {
      while (compactionIndex < compactions.length) {
        const next = compactions[compactionIndex]
        if (!next || next.timestamp > beforeTimestamp) break
        this.write(this.parentSessionId, next.update)
        compactionIndex++
      }
    }

    for (const message of snapshot.messages) {
      if (message.subAgentId || message.subAgentType) continue
      if (message.role !== 'assistant') continue
      for (const toolCall of message.toolCalls ?? []) {
        if (toolCall.name !== 'call_sub_agent') continue
        const subAgentType =
          typeof toolCall.arguments?.['subAgentType'] === 'string'
            ? (toolCall.arguments['subAgentType'] as string)
            : undefined
        this.pendingCalls.push({
          toolCallId: toolCall.id,
          ...(subAgentType !== undefined ? { subAgentType } : {}),
          associated: false,
        })
      }
    }

    for (const message of snapshot.messages) {
      flushCompactions(message.timestamp)
      const childId = message.subAgentId
      if (childId) {
        await this.ensureChild(childId, message.subAgentType, false)
        if (message.messageKind === 'auto-prompt' && message.content) {
          this.write(childId, {
            sessionUpdate: 'session_message',
            sessionId: childId,
            messageId: message.id,
            senderSessionId: this.parentSessionId,
            recipientSessionId: childId,
            content: [{ type: 'text', text: message.content }],
          })
        }
      } else if (message.subAgentType) {
        continue
      }
      if (message.role === 'user') {
        if (childId || message.isSystemGenerated || !message.content) continue
        this.write(this.parentSessionId, {
          sessionUpdate: 'user_message_chunk',
          messageId: message.id,
          content: { type: 'text', text: message.content },
        })
        continue
      }
      if (message.role !== 'assistant') continue
      const target = childId ?? this.parentSessionId
      if (message.thinkingContent) {
        this.write(target, {
          sessionUpdate: 'agent_thought_chunk',
          messageId: message.id,
          content: { type: 'text', text: message.thinkingContent },
        })
      }
      for (const toolCall of message.toolCalls ?? []) {
        if (toolCall.name === 'ask_user') continue
        this.write(target, toolCallUpdate(toolCall))
        if (toolCall.result !== undefined) {
          this.write(target, toolResultUpdate(toolCall.id, toolCall.result))
        }
      }
      if (message.content) {
        this.write(target, {
          sessionUpdate: 'agent_message_chunk',
          messageId: message.id,
          content: { type: 'text', text: message.content },
        })
      }
    }
    flushCompactions(Number.MAX_VALUE)

    for (const [toolCallId, childId] of [...this.toolCallToChild]) {
      this.toolCallToChild.delete(toolCallId)
      const result = resultsByToolCallId.get(toolCallId)
      this.finishChild(childId, result)
    }

    const usageUpdate = snapshotUsageUpdate(snapshot)
    if (usageUpdate) this.write(this.parentSessionId, usageUpdate)
  }

  private isChildFinished(childId: string): boolean {
    return this.children.get(childId)?.finished === true
  }

  private handleChildContentEvent(
    event: StoredEvent,
    sessionUpdate: 'agent_message_chunk' | 'agent_thought_chunk',
  ): boolean {
    const data = event.data as { messageId: string; content: string }
    const childId = this.messageToChild.get(data.messageId)
    if (!childId) return false
    if (!this.capable) return true
    if (this.isChildFinished(childId)) return true
    this.write(childId, {
      sessionUpdate,
      messageId: data.messageId,
      content: { type: 'text', text: data.content },
    })
    return true
  }

  private resolveDefinition(
    subAgentType: string | undefined,
  ): Promise<{ name: string; description?: string } | undefined> | undefined {
    if (!subAgentType || !this.getAgentDef) return undefined
    let cached = this.definitionCache.get(subAgentType)
    if (!cached) {
      const pending = this.getAgentDef(subAgentType)
      cached = pending
      this.definitionCache.set(subAgentType, cached)
      pending.catch(() => this.definitionCache.delete(subAgentType))
    }
    return cached
  }

  /**
   * A call_sub_agent tool call may arrive after its child already started
   * (out-of-order events) — associate it with the first unfinished, still
   * unassociated child of a matching type.
   */
  private associateWithExistingChild(pending: PendingCall): void {
    for (const [childId, child] of this.children) {
      if (child.finished || child.associatedToolCallId !== undefined) continue
      if (pending.subAgentType !== undefined && child.subAgentType !== pending.subAgentType) continue
      pending.associated = true
      child.associatedToolCallId = pending.toolCallId
      this.toolCallToChild.set(pending.toolCallId, childId)
      return
    }
  }

  private async ensureChild(childId: string, subAgentType: string | undefined, announceState = true): Promise<void> {
    if (this.children.has(childId)) return
    const record: ChildRecord = {
      ...(subAgentType !== undefined ? { subAgentType } : {}),
      finished: false,
    }
    this.children.set(childId, record)
    this.announced.register(this.parentSessionId, childId, subAgentType)

    const pending = this.pendingCalls.find(
      (call) => !call.associated && (subAgentType === undefined || call.subAgentType === subAgentType),
    )
    if (pending) {
      pending.associated = true
      record.associatedToolCallId = pending.toolCallId
      this.toolCallToChild.set(pending.toolCallId, childId)
    }

    const definition = await this.resolveDefinition(subAgentType)
    const title = definition?.name ?? subAgentType
    this.write(this.parentSessionId, {
      sessionUpdate: 'subagent_update',
      sessionId: childId,
      ...(title !== undefined ? { title } : {}),
      ...(definition?.description !== undefined ? { description: definition.description } : {}),
      capabilities: { cancel: {} },
      ...(announceState ? { state: { state: 'running' } } : {}),
      ...(this.cwd !== undefined ? { cwd: this.cwd } : {}),
    })
  }

  private finishChild(childId: string, result?: ToolResult): void {
    const child = this.children.get(childId)
    if (!child || child.finished) return
    child.finished = true
    this.announced.markFinished(childId)
    if (!this.capable || result === undefined) return
    this.write(this.parentSessionId, {
      sessionUpdate: 'subagent_update',
      sessionId: childId,
      state: { state: 'idle', stopReason: stopReasonFor(result) },
    })
  }
}
