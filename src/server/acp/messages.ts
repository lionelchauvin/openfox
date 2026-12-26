import type { StoredEvent } from '../events/types.js'
import { buildMessagesFromStoredEvents } from '../events/fold-messages.js'

export interface AcpMessage {
  id: string
  role: 'user' | 'assistant'
  content: string
  timestamp: number
}

export function toAcpMessages(events: StoredEvent[], limit = 100, offset = 0): AcpMessage[] {
  const { messages } = buildMessagesFromStoredEvents(events)
  return messages
    .filter((message) => message.role === 'user' || message.role === 'assistant')
    .filter((message) => !message.isSystemGenerated)
    .map((message) => ({
      id: message.id,
      role: message.role as 'user' | 'assistant',
      content: message.content,
      timestamp: typeof message.timestamp === 'number' ? message.timestamp : Date.parse(message.timestamp),
    }))
    .slice(offset, offset + limit)
}

export function findLastAssistantMessage(events: StoredEvent[]): string | null {
  const messages = toAcpMessages(events)
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]
    if (message && message.role === 'assistant') {
      return message.content
    }
  }
  return null
}
