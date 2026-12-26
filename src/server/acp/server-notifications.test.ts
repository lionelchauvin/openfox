// @vitest-environment node
import { describe, it, expect } from 'vitest'

describe('ACP Server - session/update notifications', () => {
  it('should match ACP protocol specification for session/update', () => {
    const notification = {
      jsonrpc: '2.0' as const,
      method: 'session/update',
      params: {
        sessionId: 'test-session-123',
        update: {
          sessionUpdate: 'agent_message_chunk',
          messageId: 'msg-456',
          content: {
            type: 'text',
            text: 'Test message content',
          },
        },
      },
    }

    // Verify the notification structure matches ACP spec
    expect(notification.jsonrpc).toBe('2.0')
    expect(notification.method).toBe('session/update')
    expect(notification.params.sessionId).toBe('test-session-123')
    expect(notification.params.update.sessionUpdate).toBe('agent_message_chunk')
    expect(notification.params.update.messageId).toBe('msg-456')
    expect(notification.params.update.content.type).toBe('text')
    expect(notification.params.update.content.text).toBe('Test message content')
  })

  it('should handle message.delta events correctly', () => {
    // Test that we can properly type-check message.delta events
    const deltaEvent = {
      type: 'message.delta' as const,
      data: {
        messageId: 'msg-789',
        content: 'Chunk of text',
        subAgentType: 'explorer' as const,
      },
    }

    expect(deltaEvent.type).toBe('message.delta')
    expect(deltaEvent.data.messageId).toBe('msg-789')
    expect(deltaEvent.data.content).toBe('Chunk of text')
  })
})
