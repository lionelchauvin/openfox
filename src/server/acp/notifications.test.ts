// @vitest-environment node
import { describe, it, expect, vi } from 'vitest'
import {
  toAcpSessionUpdate,
  toAcpUpdateFrame,
  AcpEventNotifier,
  toAcpSessionUpdatesForSnapshot,
} from './notifications.js'
import type { SessionSnapshot, StoredEvent } from '../events/types.js'
import type { Criterion } from '../../shared/types.js'

function event(type: string, data: Record<string, unknown>): StoredEvent {
  return { seq: 1, timestamp: 1000, sessionId: 'sess-1', type: type as never, data: data as never }
}

describe('toAcpSessionUpdate', () => {
  it('maps message.delta to agent_message_chunk with the event messageId', () => {
    const update = toAcpSessionUpdate(event('message.delta', { messageId: 'm1', content: 'Hello ' }))
    expect(update).toEqual({
      sessionUpdate: 'agent_message_chunk',
      messageId: 'm1',
      content: { type: 'text', text: 'Hello ' },
    })
  })

  it('skips sub-agent message.delta', () => {
    const update = toAcpSessionUpdate(
      event('message.delta', { messageId: 'm1', content: 'sub', subAgentType: 'verifier' }),
    )
    expect(update).toBeNull()
  })

  it('maps message.thinking to agent_thought_chunk', () => {
    const update = toAcpSessionUpdate(event('message.thinking', { messageId: 'm1', content: 'thinking' }))
    expect(update).toEqual({
      sessionUpdate: 'agent_thought_chunk',
      messageId: 'm1',
      content: { type: 'text', text: 'thinking' },
    })
  })

  it('maps tool.call to tool_call with id, kind, title and rawInput', () => {
    const update = toAcpSessionUpdate(
      event('tool.call', {
        messageId: 'm1',
        toolCall: { id: 'tc1', name: 'read_file', arguments: { path: 'src/foo.ts', offset: 1 } },
      }),
    )
    expect(update).toEqual({
      sessionUpdate: 'tool_call',
      toolCallId: 'tc1',
      title: 'read_file src/foo.ts',
      kind: 'read',
      status: 'pending',
      rawInput: { path: 'src/foo.ts', offset: 1 },
      locations: [{ path: 'src/foo.ts' }],
    })
  })

  it('maps write_file to edit kind', () => {
    const update = toAcpSessionUpdate(
      event('tool.call', { messageId: 'm1', toolCall: { id: 'tc2', name: 'write_file', arguments: { path: 'a.ts' } } }),
    )
    expect(update?.kind).toBe('edit')
  })

  it('maps run_command to execute kind with command in title', () => {
    const update = toAcpSessionUpdate(
      event('tool.call', {
        messageId: 'm1',
        toolCall: { id: 'tc3', name: 'run_command', arguments: { command: 'ls -la' } },
      }),
    )
    expect(update).toEqual({
      sessionUpdate: 'tool_call',
      toolCallId: 'tc3',
      title: 'run_command ls -la',
      kind: 'execute',
      status: 'pending',
      rawInput: { command: 'ls -la' },
    })
  })

  it('maps glob and grep to search kind', () => {
    expect(
      toAcpSessionUpdate(event('tool.call', { messageId: 'm1', toolCall: { id: 't1', name: 'glob', arguments: {} } }))
        ?.kind,
    ).toBe('search')
    expect(
      toAcpSessionUpdate(event('tool.call', { messageId: 'm1', toolCall: { id: 't2', name: 'grep', arguments: {} } }))
        ?.kind,
    ).toBe('search')
  })

  it('maps web_fetch to fetch kind', () => {
    const update = toAcpSessionUpdate(
      event('tool.call', {
        messageId: 'm1',
        toolCall: { id: 'tc4', name: 'web_fetch', arguments: { url: 'https://x' } },
      }),
    )
    expect(update?.kind).toBe('fetch')
  })

  it('falls back to other kind for unknown tools', () => {
    const update = toAcpSessionUpdate(
      event('tool.call', { messageId: 'm1', toolCall: { id: 'tc5', name: 'mystery_tool', arguments: {} } }),
    )
    expect(update?.kind).toBe('other')
    expect(update?.title).toBe('mystery_tool')
  })

  it('maps successful tool.result to tool_call_update with output content', () => {
    const update = toAcpSessionUpdate(
      event('tool.result', {
        messageId: 'm1',
        toolCallId: 'tc1',
        result: { success: true, output: 'file contents', durationMs: 12, truncated: false },
      }),
    )
    expect(update).toEqual({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'tc1',
      status: 'completed',
      content: [{ type: 'content', content: { type: 'text', text: 'file contents' } }],
      rawOutput: { success: true, output: 'file contents', durationMs: 12, truncated: false },
    })
  })

  it('maps failed tool.result to tool_call_update with error content', () => {
    const update = toAcpSessionUpdate(
      event('tool.result', {
        messageId: 'm1',
        toolCallId: 'tc1',
        result: { success: false, error: 'boom', durationMs: 3, truncated: false },
      }),
    )
    expect(update).toEqual({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'tc1',
      status: 'failed',
      content: [{ type: 'content', content: { type: 'text', text: 'boom' } }],
      rawOutput: { success: false, error: 'boom', durationMs: 3, truncated: false },
    })
  })

  const criteria: Criterion[] = [
    { id: 'c1', description: 'First criterion', status: { type: 'pending' }, attempts: [] },
    { id: 'c2', description: 'Second criterion', status: { type: 'in_progress' }, attempts: [] },
    { id: 'c3', description: 'Third criterion', status: { type: 'completed', completedAt: 'x' }, attempts: [] },
    { id: 'c4', description: 'Fourth criterion', status: { type: 'passed', verifiedAt: 'x' }, attempts: [] },
    { id: 'c5', description: 'Fifth criterion', status: { type: 'failed', reason: 'r', failedAt: 'x' }, attempts: [] },
  ]

  it('maps criteria.set to a plan with all entries and mapped statuses', () => {
    const update = toAcpSessionUpdate(event('criteria.set', { criteria }))
    expect(update).toEqual({
      sessionUpdate: 'plan',
      entries: [
        { content: 'First criterion', priority: 'medium', status: 'pending' },
        { content: 'Second criterion', priority: 'medium', status: 'in_progress' },
        { content: 'Third criterion', priority: 'medium', status: 'completed' },
        { content: 'Fourth criterion', priority: 'medium', status: 'completed' },
        { content: 'Fifth criterion', priority: 'medium', status: 'completed' },
      ],
    })
  })

  it('maps criterion.updated to a plan from the full criteria list', () => {
    const update = toAcpSessionUpdate(
      event('criterion.updated', { criterionId: 'c1', status: { type: 'in_progress' } }),
      {
        getCriteria: () => criteria,
      },
    )
    expect(update?.sessionUpdate).toBe('plan')
    expect((update as { entries: unknown[] }).entries).toHaveLength(5)
  })

  it('skips criterion.updated when the full criteria list is unavailable', () => {
    const update = toAcpSessionUpdate(
      event('criterion.updated', { criterionId: 'c1', status: { type: 'in_progress' } }),
    )
    expect(update).toBeNull()
  })

  it('maps todo.updated to a plan with todo statuses', () => {
    const update = toAcpSessionUpdate(
      event('todo.updated', {
        todos: [
          { content: 'A', status: 'pending' },
          { content: 'B', status: 'completed' },
        ],
      }),
    )
    expect(update).toEqual({
      sessionUpdate: 'plan',
      entries: [
        { content: 'A', priority: 'medium', status: 'pending' },
        { content: 'B', priority: 'medium', status: 'completed' },
      ],
    })
  })

  it('maps mode.changed to current_mode_update with data.mode', () => {
    const update = toAcpSessionUpdate(event('mode.changed', { mode: 'builder', auto: false }))
    expect(update).toEqual({ sessionUpdate: 'current_mode_update', currentModeId: 'builder' })
  })

  it('skips mode.changed when the mode is missing or not a string', () => {
    expect(toAcpSessionUpdate(event('mode.changed', { auto: false }))).toBeNull()
    expect(toAcpSessionUpdate(event('mode.changed', { mode: 42, auto: false }))).toBeNull()
  })

  it('returns null for events with no ACP representation', () => {
    expect(toAcpSessionUpdate(event('running.changed', { isRunning: true }))).toBeNull()
    expect(toAcpSessionUpdate(event('message.start', { messageId: 'm1', role: 'assistant' }))).toBeNull()
    expect(toAcpSessionUpdate(event('message.done', { messageId: 'm1' }))).toBeNull()
    expect(
      toAcpSessionUpdate(event('tool.output', { messageId: 'm1', toolCallId: 't1', stream: 'stdout', content: 'x' })),
    ).toBeNull()
  })
})

describe('toAcpSessionUpdate — usage_update', () => {
  const contextState = (overrides: Record<string, unknown> = {}) => ({
    currentTokens: 1200,
    maxTokens: 8000,
    compactionCount: 0,
    dangerZone: false,
    canCompact: false,
    dynamicContextChanged: false,
    ...overrides,
  })

  it('maps context.state to usage_update with used and size and no cost field', () => {
    const update = toAcpSessionUpdate(event('context.state', contextState()))
    expect(update).toEqual({ sessionUpdate: 'usage_update', used: 1200, size: 8000 })
  })

  it('skips usage_update for sub-agent context state', () => {
    const update = toAcpSessionUpdate(event('context.state', contextState({ subAgentId: 'child-1' })))
    expect(update).toBeNull()
  })

  it('skips usage_update when the token counts are missing', () => {
    const update = toAcpSessionUpdate(event('context.state', contextState({ currentTokens: null, maxTokens: null })))
    expect(update).toBeNull()
  })
})

describe('toAcpSessionUpdate — session_info_update', () => {
  it('maps session.name_generated to session_info_update with the title', () => {
    const update = toAcpSessionUpdate(event('session.name_generated', { name: 'My session' }))
    expect(update).toEqual({ sessionUpdate: 'session_info_update', title: 'My session' })
  })

  it('skips session_info_update when the generated name is empty', () => {
    expect(toAcpSessionUpdate(event('session.name_generated', { name: '' }))).toBeNull()
  })
})

describe('toAcpSessionUpdate — plan capability', () => {
  const criteria: Criterion[] = [
    { id: 'c1', description: 'First criterion', status: { type: 'pending' }, attempts: [] },
    { id: 'c2', description: 'Second criterion', status: { type: 'in_progress' }, attempts: [] },
  ]

  it('emits plan_update with a stable planId when the client declares the plan capability', () => {
    const update = toAcpSessionUpdate(event('criteria.set', { criteria }), { planCapable: true })
    expect(update).toEqual({
      sessionUpdate: 'plan_update',
      plan: {
        type: 'items',
        planId: 'plan-1',
        entries: [
          { content: 'First criterion', priority: 'medium', status: 'pending' },
          { content: 'Second criterion', priority: 'medium', status: 'in_progress' },
        ],
      },
    })
  })

  it('emits plan_removed for an empty criteria.set when the client declares the plan capability', () => {
    const update = toAcpSessionUpdate(event('criteria.set', { criteria: [] }), { planCapable: true })
    expect(update).toEqual({ sessionUpdate: 'plan_removed', planId: 'plan-1' })
  })

  it('maps criterion.updated to plan_update when the client declares the plan capability', () => {
    const update = toAcpSessionUpdate(
      event('criterion.updated', { criterionId: 'c1', status: { type: 'in_progress' } }),
      { getCriteria: () => criteria, planCapable: true },
    )
    expect(update).toEqual({
      sessionUpdate: 'plan_update',
      plan: {
        type: 'items',
        planId: 'plan-1',
        entries: [
          { content: 'First criterion', priority: 'medium', status: 'pending' },
          { content: 'Second criterion', priority: 'medium', status: 'in_progress' },
        ],
      },
    })
  })

  it('maps todo.updated to plan_update when the client declares the plan capability', () => {
    const update = toAcpSessionUpdate(
      event('todo.updated', {
        todos: [
          { content: 'A', status: 'pending' },
          { content: 'B', status: 'completed' },
        ],
      }),
      { planCapable: true },
    )
    expect(update).toEqual({
      sessionUpdate: 'plan_update',
      plan: {
        type: 'items',
        planId: 'plan-todos',
        entries: [
          { content: 'A', priority: 'medium', status: 'pending' },
          { content: 'B', priority: 'medium', status: 'completed' },
        ],
      },
    })
  })

  it('keeps the legacy plan update when the client does not declare the plan capability', () => {
    const update = toAcpSessionUpdate(event('criteria.set', { criteria }), { planCapable: false })
    expect(update).toEqual({
      sessionUpdate: 'plan',
      entries: [
        { content: 'First criterion', priority: 'medium', status: 'pending' },
        { content: 'Second criterion', priority: 'medium', status: 'in_progress' },
      ],
    })
  })
})

describe('context.compacted', () => {
  const compactedData = {
    closedWindowId: 'w1',
    newWindowId: 'w2',
    beforeTokens: 10000,
    afterTokens: 0,
    summary: '## Retained context\n\nThe user asked to implement X.',
  }

  it('maps to compaction_update when the client advertised the capability', () => {
    const update = toAcpSessionUpdate(event('context.compacted', compactedData), { compactionCapable: true })
    expect(update).toEqual({
      sessionUpdate: 'compaction_update',
      compactionId: 'w2',
      status: 'completed',
      summary: [{ type: 'text', text: '## Retained context\n\nThe user asked to implement X.' }],
    })
  })

  it('skips when the client did not advertise the capability', () => {
    expect(toAcpSessionUpdate(event('context.compacted', compactedData))).toBeNull()
    expect(toAcpSessionUpdate(event('context.compacted', compactedData), { compactionCapable: false })).toBeNull()
  })

  it('skips sub-agent compactions even when the client advertised the capability', () => {
    const update = toAcpSessionUpdate(
      event('context.compacted', { ...compactedData, subAgentId: 'sub-1', subAgentType: 'explorer' }),
      { compactionCapable: true },
    )
    expect(update).toBeNull()
  })

  it('skips when the new window id is missing', () => {
    const update = toAcpSessionUpdate(event('context.compacted', { ...compactedData, newWindowId: '' }), {
      compactionCapable: true,
    })
    expect(update).toBeNull()
  })
})

describe('compaction lifecycle statuses', () => {
  it('maps context.compaction_started to compaction_update in_progress', () => {
    const update = toAcpSessionUpdate(
      event('context.compaction_started', { closedWindowId: 'w1', newWindowId: 'w2' }),
      { compactionCapable: true },
    )
    expect(update).toEqual({
      sessionUpdate: 'compaction_update',
      compactionId: 'w2',
      status: 'in_progress',
    })
  })

  it('maps context.compaction_failed to compaction_update failed with the error', () => {
    const update = toAcpSessionUpdate(event('context.compaction_failed', { newWindowId: 'w2', error: 'LLM boom' }), {
      compactionCapable: true,
    })
    expect(update).toEqual({
      sessionUpdate: 'compaction_update',
      compactionId: 'w2',
      status: 'failed',
      error: 'LLM boom',
    })
  })

  it('maps context.compaction_cancelled to compaction_update cancelled', () => {
    const update = toAcpSessionUpdate(event('context.compaction_cancelled', { newWindowId: 'w2' }), {
      compactionCapable: true,
    })
    expect(update).toEqual({
      sessionUpdate: 'compaction_update',
      compactionId: 'w2',
      status: 'cancelled',
    })
  })

  it('gates the lifecycle statuses on the session.compaction capability', () => {
    const started = { closedWindowId: 'w1', newWindowId: 'w2' }
    const failed = { newWindowId: 'w2', error: 'LLM boom' }
    const cancelled = { newWindowId: 'w2' }
    expect(toAcpSessionUpdate(event('context.compaction_started', started))).toBeNull()
    expect(toAcpSessionUpdate(event('context.compaction_failed', failed))).toBeNull()
    expect(toAcpSessionUpdate(event('context.compaction_cancelled', cancelled))).toBeNull()
    expect(toAcpSessionUpdate(event('context.compaction_started', started), { compactionCapable: false })).toBeNull()
    expect(toAcpSessionUpdate(event('context.compaction_failed', failed), { compactionCapable: false })).toBeNull()
    expect(
      toAcpSessionUpdate(event('context.compaction_cancelled', cancelled), { compactionCapable: false }),
    ).toBeNull()
  })

  it('skips sub-agent compaction lifecycle events even when the client advertised the capability', () => {
    expect(
      toAcpSessionUpdate(
        event('context.compaction_started', { closedWindowId: 'w1', newWindowId: 'w2', subAgentId: 'sub-1' }),
        { compactionCapable: true },
      ),
    ).toBeNull()
    expect(
      toAcpSessionUpdate(
        event('context.compaction_failed', { newWindowId: 'w2', error: 'LLM boom', subAgentId: 'sub-1' }),
        { compactionCapable: true },
      ),
    ).toBeNull()
    expect(
      toAcpSessionUpdate(event('context.compaction_cancelled', { newWindowId: 'w2', subAgentId: 'sub-1' }), {
        compactionCapable: true,
      }),
    ).toBeNull()
  })

  it('skips lifecycle events when the new window id is missing', () => {
    expect(
      toAcpSessionUpdate(event('context.compaction_started', { closedWindowId: 'w1', newWindowId: '' }), {
        compactionCapable: true,
      }),
    ).toBeNull()
    expect(
      toAcpSessionUpdate(event('context.compaction_failed', { newWindowId: '', error: 'LLM boom' }), {
        compactionCapable: true,
      }),
    ).toBeNull()
    expect(
      toAcpSessionUpdate(event('context.compaction_cancelled', { newWindowId: '' }), { compactionCapable: true }),
    ).toBeNull()
  })
})

describe('toAcpSessionUpdatesForSnapshot', () => {
  const snapshot = {
    messages: [
      { id: 'm1', role: 'user', content: 'First', timestamp: 1000 },
      { id: 'm2', role: 'assistant', content: 'Second', timestamp: 4000 },
      { id: 'm3', role: 'user', content: 'Third', timestamp: 5000 },
    ],
    contextWindows: [
      {
        closedWindowId: 'w1',
        newWindowId: 'w2',
        beforeTokens: 100,
        afterTokens: 10,
        summary: 'Summary one',
        timestamp: 2000,
      },
      {
        closedWindowId: 'w2',
        newWindowId: 'w3',
        beforeTokens: 200,
        afterTokens: 5,
        summary: 'Sub summary',
        subAgentId: 'sub-1',
        subAgentType: 'explorer',
        timestamp: 3000,
      },
      {
        closedWindowId: 'w3',
        newWindowId: 'w4',
        beforeTokens: 300,
        afterTokens: 2,
        summary: 'Summary late',
        timestamp: 9000,
      },
    ],
  } as SessionSnapshot

  it('interleaves compaction_update by timestamp when the capability is set', () => {
    const updates = toAcpSessionUpdatesForSnapshot(snapshot, { compactionCapable: true })
    expect(updates).toEqual([
      { sessionUpdate: 'user_message_chunk', messageId: 'm1', content: { type: 'text', text: 'First' } },
      {
        sessionUpdate: 'compaction_update',
        compactionId: 'w2',
        status: 'completed',
        summary: [{ type: 'text', text: 'Summary one' }],
      },
      { sessionUpdate: 'agent_message_chunk', messageId: 'm2', content: { type: 'text', text: 'Second' } },
      { sessionUpdate: 'user_message_chunk', messageId: 'm3', content: { type: 'text', text: 'Third' } },
      {
        sessionUpdate: 'compaction_update',
        compactionId: 'w4',
        status: 'completed',
        summary: [{ type: 'text', text: 'Summary late' }],
      },
    ])
    // Sub-agent compactions are not session-level entities
    expect(updates.some((update) => 'compactionId' in update && update.compactionId === 'w3')).toBe(false)
  })

  it('emits no compaction updates when the capability is absent', () => {
    const updates = toAcpSessionUpdatesForSnapshot(snapshot)
    expect(updates).toEqual([
      { sessionUpdate: 'user_message_chunk', messageId: 'm1', content: { type: 'text', text: 'First' } },
      { sessionUpdate: 'agent_message_chunk', messageId: 'm2', content: { type: 'text', text: 'Second' } },
      { sessionUpdate: 'user_message_chunk', messageId: 'm3', content: { type: 'text', text: 'Third' } },
    ])
  })

  it('emits no compaction updates when contextWindows is missing', () => {
    const { contextWindows: _contextWindows, ...noWindows } = snapshot
    const updates = toAcpSessionUpdatesForSnapshot(noWindows, { compactionCapable: true })
    expect(updates).toHaveLength(3)
    expect(updates.some((update) => update.sessionUpdate === 'compaction_update')).toBe(false)
  })
})

describe('toAcpSessionUpdatesForSnapshot — usage_update', () => {
  const baseSnapshot = {
    messages: [{ id: 'm1', role: 'user', content: 'First', timestamp: 1000 }],
  } as SessionSnapshot

  it('emits usage_update after the replayed messages', () => {
    const snapshot = { ...baseSnapshot, contextState: { currentTokens: 1200, maxTokens: 8000 } } as SessionSnapshot
    const updates = toAcpSessionUpdatesForSnapshot(snapshot)
    expect(updates.map((update) => update.sessionUpdate)).toEqual(['user_message_chunk', 'usage_update'])
    expect(updates[1]).toEqual({ sessionUpdate: 'usage_update', used: 1200, size: 8000 })
  })

  it('skips usage_update when the snapshot has no usable context state', () => {
    const snapshot = { ...baseSnapshot, contextState: {} } as SessionSnapshot
    const updates = toAcpSessionUpdatesForSnapshot(snapshot)
    expect(updates.map((update) => update.sessionUpdate)).toEqual(['user_message_chunk'])
  })
})

describe('toAcpUpdateFrame', () => {
  it('wraps the update in a session/update notification with the session id', () => {
    const frame = toAcpUpdateFrame(event('message.delta', { messageId: 'm1', content: 'hi' }))
    expect(frame).toEqual({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 'sess-1',
        update: { sessionUpdate: 'agent_message_chunk', messageId: 'm1', content: { type: 'text', text: 'hi' } },
      },
    })
  })

  it('returns null when the event maps to no update', () => {
    expect(toAcpUpdateFrame(event('running.changed', { isRunning: false }))).toBeNull()
  })
})

describe('ask_user suppression', () => {
  it('skips an ask_user tool.call even when the form capability is present', () => {
    expect(
      toAcpSessionUpdate(
        event('tool.call', { toolCall: { id: 'a1', name: 'ask_user', arguments: { question: 'Q' } } }),
      ),
    ).toBeNull()
  })

  it('still maps other tools', () => {
    const update = toAcpSessionUpdate(
      event('tool.call', { toolCall: { id: 'r1', name: 'read_file', arguments: { path: 'p' } } }),
    )
    expect(update).not.toBeNull()
    expect(update?.toolCallId).toBe('r1')
  })

  it('never maps chat.ask_user to a tool_call', () => {
    expect(
      toAcpSessionUpdate(event('chat.ask_user', { callId: 'a1', question: 'Q', type: 'text', options: undefined })),
    ).toBeNull()
  })

  it('skips ask_user tool calls in the snapshot even when the form capability is present', () => {
    const snapshotWithAsk = {
      messages: [
        {
          id: 'm1',
          role: 'assistant',
          content: 'Plain question?',
          timestamp: 1000,
          toolCalls: [
            {
              id: 'a1',
              name: 'ask_user',
              arguments: { question: 'Q' },
              result: { success: true, output: 'synthetic', durationMs: 0, truncated: false },
            },
            {
              id: 'r1',
              name: 'read_file',
              arguments: { path: 'p' },
              result: { success: true, output: 'content', durationMs: 1, truncated: false },
            },
          ],
        },
      ],
    } as unknown as SessionSnapshot

    const updates = toAcpSessionUpdatesForSnapshot(snapshotWithAsk)
    expect(updates).toEqual([
      {
        sessionUpdate: 'tool_call',
        toolCallId: 'r1',
        title: 'read_file p',
        kind: 'read',
        status: 'pending',
        rawInput: { path: 'p' },
        locations: [{ path: 'p' }],
      },
      {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'r1',
        status: 'completed',
        content: [{ type: 'content', content: { type: 'text', text: 'content' } }],
        rawOutput: { success: true, output: 'content', durationMs: 1, truncated: false },
      },
      { sessionUpdate: 'agent_message_chunk', messageId: 'm1', content: { type: 'text', text: 'Plain question?' } },
    ])
    expect(updates.filter((update) => 'toolCallId' in update && update.toolCallId === 'a1')).toHaveLength(0)
  })

  it('suppresses the ask_user tool.call and its tool.result through the notifier', async () => {
    const write = vi.fn()
    const notifier = new AcpEventNotifier({ write })

    await notifier.handle(
      event('tool.call', { toolCall: { id: 'a1', name: 'ask_user', arguments: { question: 'Q' } } }),
    )
    await notifier.handle(event('tool.result', { toolCallId: 'a1', result: { success: true, output: 'synthetic' } }))
    await notifier.handle(event('chat.ask_user', { callId: 'a1', question: 'Q', type: 'text', options: undefined }))

    expect(write).not.toHaveBeenCalled()
  })

  it('triggers the elicitation handler without surfacing any tool_call frame when onAskUser is set', async () => {
    const write = vi.fn()
    const onAskUser = vi.fn(async () => {})
    const notifier = new AcpEventNotifier({ write, onAskUser })

    await notifier.handle(
      event('tool.call', { toolCall: { id: 'a1', name: 'ask_user', arguments: { question: 'Q' } } }),
    )
    await notifier.handle(event('chat.ask_user', { callId: 'a1', question: 'Q', type: 'text', options: undefined }))
    await notifier.handle(event('tool.result', { toolCallId: 'a1', result: { success: true, output: 'yes' } }))

    expect(onAskUser).toHaveBeenCalledTimes(1)
    expect(onAskUser).toHaveBeenCalledWith({ callId: 'a1', question: 'Q', type: 'text', options: undefined })
    expect(write).not.toHaveBeenCalled()
  })

  it('still emits tool results for other tools through the notifier', async () => {
    const write = vi.fn()
    const notifier = new AcpEventNotifier({ write })

    await notifier.handle(event('tool.call', { toolCall: { id: 'r1', name: 'read_file', arguments: { path: 'p' } } }))
    await notifier.handle(event('tool.result', { toolCallId: 'r1', result: { success: true, output: 'content' } }))
    await notifier.handle(event('message.delta', { messageId: 'm1', content: 'Plain question?' }))

    expect(write).toHaveBeenCalledTimes(3)
    const frames = (write.mock.calls as Array<[string]>).map((call) => JSON.parse(call[0]))
    expect(frames.map((frame: Record<string, unknown>) => frame.method)).toEqual([
      'session/update',
      'session/update',
      'session/update',
    ])
  })

  it('tracks ask_user ids for the same session', async () => {
    const write = vi.fn()
    const notifier = new AcpEventNotifier({ write })

    await notifier.handle(
      event('tool.call', { toolCall: { id: 'a2', name: 'ask_user', arguments: { question: 'Q' } } }),
    )
    await notifier.handle(event('tool.result', { toolCallId: 'a2', result: { success: true, output: 'synthetic' } }))
    await notifier.handle(event('tool.result', { toolCallId: 'unknown', result: { success: true, output: 'x' } }))

    // The unknown id is not an ask_user call — its result still lands
    expect(write).toHaveBeenCalledTimes(1)
  })
})

describe('AcpEventNotifier', () => {
  it('writes a JSON-RPC line per mappable event and nothing otherwise', () => {
    const write = vi.fn()
    const notifier = new AcpEventNotifier({ write })

    notifier.handle(event('message.delta', { messageId: 'm1', content: 'a' }))
    notifier.handle(
      event('tool.call', { messageId: 'm1', toolCall: { id: 't1', name: 'read_file', arguments: { path: 'p' } } }),
    )
    notifier.handle(event('running.changed', { isRunning: true }))

    expect(write).toHaveBeenCalledTimes(2)
    const [first, second] = write.mock.calls as Array<[string]>
    expect(JSON.parse(first[0])).toEqual({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 'sess-1',
        update: { sessionUpdate: 'agent_message_chunk', messageId: 'm1', content: { type: 'text', text: 'a' } },
      },
    })
    expect(JSON.parse(second[0]).params.update.toolCallId).toBe('t1')
    expect(first[0].endsWith('\n')).toBe(true)
  })

  it('emits compaction_update for context.compacted when the capability is set', () => {
    const write = vi.fn()
    const notifier = new AcpEventNotifier({
      write,
      compactionCapable: true,
    })

    notifier.handle(
      event('context.compacted', {
        closedWindowId: 'w1',
        newWindowId: 'w2',
        beforeTokens: 10000,
        afterTokens: 0,
        summary: 'Retained summary',
      }),
    )

    expect(write).toHaveBeenCalledTimes(1)
    const frame = JSON.parse((write.mock.calls as Array<[string]>)[0][0])
    expect(frame.method).toBe('session/update')
    expect(frame.params.update).toEqual({
      sessionUpdate: 'compaction_update',
      compactionId: 'w2',
      status: 'completed',
      summary: [{ type: 'text', text: 'Retained summary' }],
    })
  })

  it('stays silent for context.compacted without the capability', () => {
    const write = vi.fn()
    const notifier = new AcpEventNotifier({ write })

    notifier.handle(
      event('context.compacted', {
        closedWindowId: 'w1',
        newWindowId: 'w2',
        beforeTokens: 10000,
        afterTokens: 0,
        summary: 'Retained summary',
      }),
    )

    expect(write).not.toHaveBeenCalled()
  })
})

describe('AcpEventNotifier — usage_update and notice', () => {
  const contextStateEvent = (overrides: Record<string, unknown> = {}) =>
    event('context.state', {
      currentTokens: 1200,
      maxTokens: 8000,
      compactionCount: 0,
      dangerZone: false,
      canCompact: false,
      dynamicContextChanged: false,
      ...overrides,
    })

  const makeNotifier = (options: { planCapable?: boolean; noticesCapable?: boolean } = {}) => {
    const frames: Array<Record<string, unknown>> = []
    const notifier = new AcpEventNotifier({
      write: (line) => frames.push(JSON.parse(line) as Record<string, unknown>),
      planCapable: options.planCapable,
      noticesCapable: options.noticesCapable,
    })
    const updates = () => frames.map((frame) => (frame.params as { update: Record<string, unknown> }).update)
    return { frames, notifier, updates }
  }

  it('emits usage_update for parent context.state events', async () => {
    const { notifier, updates } = makeNotifier()
    await notifier.handle(contextStateEvent())
    expect(updates()).toEqual([{ sessionUpdate: 'usage_update', used: 1200, size: 8000 }])
  })

  it('emits a notice on the rising edge of the danger zone when the client declares notices', async () => {
    const { notifier, updates } = makeNotifier({ noticesCapable: true })
    await notifier.handle(contextStateEvent({ dangerZone: true }))
    const notice = updates().find((update) => update.sessionUpdate === 'notice')
    expect(notice).toBeDefined()
    expect(notice).toMatchObject({ severity: 'warning' })
    const title = (notice as { title?: unknown }).title
    expect(typeof title).toBe('string')
    expect((title as string).length).toBeGreaterThan(0)
  })

  it('emits the notice only once per danger-zone episode', async () => {
    const { notifier, updates } = makeNotifier({ noticesCapable: true })
    await notifier.handle(contextStateEvent({ dangerZone: true }))
    await notifier.handle(contextStateEvent({ dangerZone: true }))
    expect(updates().filter((update) => update.sessionUpdate === 'notice')).toHaveLength(1)
  })

  it('shares the danger-zone episode across notifiers when given the same state', async () => {
    const dangerZoneState = { active: false }
    const framesA: Array<Record<string, unknown>> = []
    const framesB: Array<Record<string, unknown>> = []
    const notifierA = new AcpEventNotifier({
      write: (line) => framesA.push(JSON.parse(line) as Record<string, unknown>),
      noticesCapable: true,
      dangerZoneState,
    })
    const notifierB = new AcpEventNotifier({
      write: (line) => framesB.push(JSON.parse(line) as Record<string, unknown>),
      noticesCapable: true,
      dangerZoneState,
    })

    await notifierA.handle(contextStateEvent({ dangerZone: true }))
    await notifierB.handle(contextStateEvent({ dangerZone: true }))

    const notices = [...framesA, ...framesB]
      .map((frame) => (frame.params as { update: Record<string, unknown> }).update)
      .filter((update) => update.sessionUpdate === 'notice')
    expect(notices).toHaveLength(1)
  })

  it('re-emits the notice after leaving and re-entering the danger zone', async () => {
    const { notifier, updates } = makeNotifier({ noticesCapable: true })
    await notifier.handle(contextStateEvent({ dangerZone: true }))
    await notifier.handle(contextStateEvent({ dangerZone: false }))
    await notifier.handle(contextStateEvent({ dangerZone: true }))
    expect(updates().filter((update) => update.sessionUpdate === 'notice')).toHaveLength(2)
  })

  it('stays silent for the danger zone without the notices capability but still emits usage_update', async () => {
    const { notifier, updates } = makeNotifier()
    await notifier.handle(contextStateEvent({ dangerZone: true }))
    expect(updates()).toEqual([{ sessionUpdate: 'usage_update', used: 1200, size: 8000 }])
  })

  it('ignores sub-agent context state for notices and usage', async () => {
    const { notifier, updates } = makeNotifier({ noticesCapable: true })
    await notifier.handle(contextStateEvent({ dangerZone: true, subAgentId: 'child-1' }))
    expect(updates()).toEqual([])
  })

  it('emits plan_update for criteria.set when the client declares the plan capability', async () => {
    const { notifier, updates } = makeNotifier({ planCapable: true })
    await notifier.handle(
      event('criteria.set', {
        criteria: [{ id: 'c1', description: 'Do the thing', status: { type: 'pending' }, attempts: [] }],
      }),
    )
    expect(updates()).toEqual([
      {
        sessionUpdate: 'plan_update',
        plan: {
          type: 'items',
          planId: 'plan-1',
          entries: [{ content: 'Do the thing', priority: 'medium', status: 'pending' }],
        },
      },
    ])
  })
})
