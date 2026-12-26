import type { SessionManager } from '../session/manager.js'
import type { ServerMessage } from '../../shared/protocol.js'
import type { LLMClientWithModel } from '../llm/client.js'
import type { StatsIdentity } from '../../shared/types.js'
import type { ClientFsDelegate } from '../tools/types.js'
import { createContextStateMessage } from '../ws/protocol.js'
import { getEventStore } from '../events/index.js'

export const MAX_SESSION_TITLE_LENGTH = 100

// Normalizes a user-provided session title: trims, collapses whitespace runs
// to single spaces, and truncates to the maximum length (normalization rules
// per agentclientprotocol.com/protocol/v2/session-titles). Shared by the REST
// rename endpoint and the ACP session/set_title + _session/rename methods so
// both paths store the same normalized title.
export function normalizeSessionTitle(title: string): string {
  return title.trim().replace(/\s+/g, ' ').slice(0, MAX_SESSION_TITLE_LENGTH)
}

export function getSessionMessageCount(sessionId: string): number {
  const eventStore = getEventStore()
  const events = eventStore.getEvents(sessionId)

  let count = 0
  for (const event of events) {
    if (event.type === 'message.start') {
      const data = event.data as { role: string; isSystemGenerated?: boolean }
      // System-generated messages (task reminders, auto prompts) are not
      // "real" user input — they must not count as the first user message so
      // auto session naming keys off the actual prompt.
      if (data.role === 'user' && !data.isSystemGenerated) {
        count++
      }
    }
  }

  return count
}

export function finalizeTurnCompletion(
  sessionId: string,
  sessionManager: SessionManager,
  broadcastForSession: (sessionId: string, msg: ServerMessage) => void,
): void {
  sessionManager.setRunning(sessionId, false)
  const contextState = sessionManager.getContextState(sessionId)
  broadcastForSession(sessionId, createContextStateMessage(contextState))
}

export interface RunChatTurnParams {
  sessionManager: SessionManager
  sessionId: string
  llmClient: LLMClientWithModel
  /** Re-resolve the session's LLM client per retry attempt (provider switch mid-turn). */
  getSessionLLMClient?: () => LLMClientWithModel
  statsIdentity?: StatsIdentity
  signal: AbortSignal
  onMessage: (msg: ServerMessage) => void
  /** When true, ask_user resolves a synthetic "ask in plain text" result instead
   *  of blocking (the client cannot answer a modal question). */
  askUserPlainText?: boolean
  /** ACP client filesystem delegate — routes file tools through the client's
   *  unsaved editor state when the client advertises the fs capability. */
  clientFs?: ClientFsDelegate
}

export function buildRunChatTurnParams(params: RunChatTurnParams): {
  sessionManager: SessionManager
  sessionId: string
  llmClient: LLMClientWithModel
  getSessionLLMClient?: () => LLMClientWithModel
  statsIdentity?: StatsIdentity
  signal: AbortSignal
  onMessage: (msg: ServerMessage) => void
  askUserPlainText?: boolean
  clientFs?: ClientFsDelegate
} {
  return {
    sessionManager: params.sessionManager,
    sessionId: params.sessionId,
    llmClient: params.llmClient,
    ...(params.getSessionLLMClient ? { getSessionLLMClient: params.getSessionLLMClient } : {}),
    signal: params.signal,
    onMessage: params.onMessage,
    ...(params.statsIdentity ? { statsIdentity: params.statsIdentity } : {}),
    ...(params.askUserPlainText ? { askUserPlainText: true } : {}),
    ...(params.clientFs ? { clientFs: params.clientFs } : {}),
  }
}
