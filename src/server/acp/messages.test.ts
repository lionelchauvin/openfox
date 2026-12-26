import { describe, it, expect } from 'vitest'
import { toAcpMessages, findLastAssistantMessage } from './messages.js'
import type { StoredEvent } from '../events/types.js'

describe('toAcpMessages', () => {
  it('reconstructs user and assistant messages from raw events', () => {
    const events: StoredEvent[] = [
      { seq: 1, timestamp: 1000, sessionId: 's1', type: 'session.initialized', data: {} },
      {
        seq: 2,
        timestamp: 2000,
        sessionId: 's1',
        type: 'message.start',
        data: { messageId: 'u1', role: 'user', content: 'Hello' },
      },
      {
        seq: 3,
        timestamp: 3000,
        sessionId: 's1',
        type: 'message.start',
        data: { messageId: 'a1', role: 'assistant', content: '' },
      },
      {
        seq: 4,
        timestamp: 3100,
        sessionId: 's1',
        type: 'message.delta',
        data: { messageId: 'a1', content: 'Hi there' },
      },
      { seq: 5, timestamp: 3200, sessionId: 's1', type: 'message.done', data: { messageId: 'a1' } },
    ]
    expect(toAcpMessages(events)).toEqual([
      { id: 'u1', role: 'user', content: 'Hello', timestamp: 2000 },
      { id: 'a1', role: 'assistant', content: 'Hi there', timestamp: 3000 },
    ])
  })

  it('reconstructs messages from the latest turn.snapshot after compaction', () => {
    const events: StoredEvent[] = [
      {
        seq: 2,
        timestamp: 2000,
        sessionId: 's1',
        type: 'message.start',
        data: { messageId: 'u1', role: 'user', content: 'Hello' },
      },
      { seq: 119, timestamp: 5000, sessionId: 's1', type: 'context.state', data: {} },
      {
        seq: 122,
        timestamp: 6000,
        sessionId: 's1',
        type: 'turn.snapshot',
        data: {
          mode: 'builder',
          phase: 'build',
          isRunning: false,
          messages: [
            { id: 'u1', role: 'user', content: 'Hello', timestamp: 2000 },
            {
              id: 'u2',
              role: 'user',
              content: '<system-reminder>Plan mode</system-reminder>',
              timestamp: 2500,
              isSystemGenerated: true,
            },
            { id: 'a1', role: 'assistant', content: 'Plan mode is active.', timestamp: 3000 },
          ],
          criteria: [],
          metadataEntries: {},
          contextState: {},
          currentContextWindowId: 'w1',
          todos: [],
          snapshotSeq: 122,
          snapshotAt: 6000,
        },
      },
      { seq: 123, timestamp: 6100, sessionId: 's1', type: 'running.changed', data: { isRunning: false } },
    ]
    expect(toAcpMessages(events)).toEqual([
      { id: 'u1', role: 'user', content: 'Hello', timestamp: 2000 },
      { id: 'a1', role: 'assistant', content: 'Plan mode is active.', timestamp: 3000 },
    ])
  })

  it('includes messages added after the snapshot', () => {
    const events: StoredEvent[] = [
      {
        seq: 122,
        timestamp: 6000,
        sessionId: 's1',
        type: 'turn.snapshot',
        data: {
          mode: 'builder',
          phase: 'build',
          isRunning: false,
          messages: [{ id: 'u1', role: 'user', content: 'Hello', timestamp: 2000 }],
          criteria: [],
          metadataEntries: {},
          contextState: {},
          currentContextWindowId: 'w1',
          todos: [],
          snapshotSeq: 122,
          snapshotAt: 6000,
        },
      },
      {
        seq: 124,
        timestamp: 7000,
        sessionId: 's1',
        type: 'message.start',
        data: { messageId: 'u3', role: 'user', content: 'Next question' },
      },
      {
        seq: 125,
        timestamp: 8000,
        sessionId: 's1',
        type: 'message.start',
        data: { messageId: 'a3', role: 'assistant', content: '' },
      },
      {
        seq: 126,
        timestamp: 8100,
        sessionId: 's1',
        type: 'message.delta',
        data: { messageId: 'a3', content: 'Here is the answer' },
      },
      { seq: 127, timestamp: 8200, sessionId: 's1', type: 'message.done', data: { messageId: 'a3' } },
    ]
    expect(toAcpMessages(events)).toEqual([
      { id: 'u1', role: 'user', content: 'Hello', timestamp: 2000 },
      { id: 'u3', role: 'user', content: 'Next question', timestamp: 7000 },
      { id: 'a3', role: 'assistant', content: 'Here is the answer', timestamp: 8000 },
    ])
  })

  it('skips system-role and system-generated messages', () => {
    const events: StoredEvent[] = [
      {
        seq: 1,
        timestamp: 1000,
        sessionId: 's1',
        type: 'message.start',
        data: { messageId: 'sys1', role: 'system', content: 'sys' },
      },
      {
        seq: 2,
        timestamp: 2000,
        sessionId: 's1',
        type: 'message.start',
        data: { messageId: 'u1', role: 'user', content: 'Hello', isSystemGenerated: true },
      },
      {
        seq: 3,
        timestamp: 3000,
        sessionId: 's1',
        type: 'message.start',
        data: { messageId: 'u2', role: 'user', content: 'Hello again' },
      },
    ]
    expect(toAcpMessages(events)).toEqual([{ id: 'u2', role: 'user', content: 'Hello again', timestamp: 3000 }])
  })

  it('returns an empty list when there are no message events', () => {
    expect(toAcpMessages([])).toEqual([])
  })

  it('applies offset and limit after filtering', () => {
    const events: StoredEvent[] = Array.from({ length: 5 }, (_, i) => ({
      seq: i + 1,
      timestamp: 1000 + i,
      sessionId: 's1',
      type: 'message.start',
      data: { messageId: `m${i}`, role: i % 2 === 0 ? 'user' : 'assistant', content: `msg ${i}` },
    }))
    expect(toAcpMessages(events, 2, 1)).toEqual([
      { id: 'm1', role: 'assistant', content: 'msg 1', timestamp: 1001 },
      { id: 'm2', role: 'user', content: 'msg 2', timestamp: 1002 },
    ])
    expect(toAcpMessages(events, 100, 0)).toHaveLength(5)
  })
})

describe('findLastAssistantMessage', () => {
  it('returns the content of the last assistant message after the snapshot', () => {
    const events: StoredEvent[] = [
      {
        seq: 122,
        timestamp: 6000,
        sessionId: 's1',
        type: 'turn.snapshot',
        data: {
          mode: 'builder',
          phase: 'build',
          isRunning: false,
          messages: [
            { id: 'u1', role: 'user', content: 'Hello', timestamp: 2000 },
            { id: 'a1', role: 'assistant', content: 'Plan mode is active.', timestamp: 3000 },
          ],
          criteria: [],
          metadataEntries: {},
          contextState: {},
          currentContextWindowId: 'w1',
          todos: [],
          snapshotSeq: 122,
          snapshotAt: 6000,
        },
      },
      {
        seq: 124,
        timestamp: 7000,
        sessionId: 's1',
        type: 'message.start',
        data: { messageId: 'u3', role: 'user', content: 'Follow up' },
      },
      {
        seq: 125,
        timestamp: 8000,
        sessionId: 's1',
        type: 'message.start',
        data: { messageId: 'a3', role: 'assistant', content: '' },
      },
      {
        seq: 126,
        timestamp: 8100,
        sessionId: 's1',
        type: 'message.delta',
        data: { messageId: 'a3', content: 'Final answer' },
      },
      { seq: 127, timestamp: 8200, sessionId: 's1', type: 'message.done', data: { messageId: 'a3' } },
    ]
    expect(findLastAssistantMessage(events)).toBe('Final answer')
  })

  it('returns the snapshot assistant message when nothing follows the snapshot', () => {
    const events: StoredEvent[] = [
      {
        seq: 122,
        timestamp: 6000,
        sessionId: 's1',
        type: 'turn.snapshot',
        data: {
          mode: 'builder',
          phase: 'build',
          isRunning: false,
          messages: [
            { id: 'u1', role: 'user', content: 'Hello', timestamp: 2000 },
            { id: 'a1', role: 'assistant', content: 'Plan mode is active.', timestamp: 3000 },
          ],
          criteria: [],
          metadataEntries: {},
          contextState: {},
          currentContextWindowId: 'w1',
          todos: [],
          snapshotSeq: 122,
          snapshotAt: 6000,
        },
      },
    ]
    expect(findLastAssistantMessage(events)).toBe('Plan mode is active.')
  })

  it('returns null when there is no assistant message', () => {
    const events: StoredEvent[] = [
      {
        seq: 1,
        timestamp: 1000,
        sessionId: 's1',
        type: 'message.start',
        data: { messageId: 'u1', role: 'user', content: 'Hello' },
      },
    ]
    expect(findLastAssistantMessage(events)).toBeNull()
  })
})
