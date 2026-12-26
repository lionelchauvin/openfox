// @vitest-environment node
import { describe, it, expect, vi } from 'vitest'
import { AnnouncedSubAgents, SubAgentTracker } from './subagents.js'
import type { AcpSubAgentUpdate } from './subagents.js'
import type { AcpSessionUpdate } from './notifications.js'
import type { SessionSnapshot, SnapshotMessage, StoredEvent, TurnEvent, CompactionRecord } from '../events/types.js'
import type { ToolCall, ToolResult } from '../../shared/types.js'

function makeSnapshot(messages: SnapshotMessage[], contextWindows?: CompactionRecord[]): SessionSnapshot {
  return {
    mode: 'builder',
    phase: 'build',
    isRunning: false,
    messages,
    criteria: [],
    metadataEntries: {},
    contextState: {} as SessionSnapshot['contextState'],
    currentContextWindowId: 'cw1',
    todos: [],
    snapshotSeq: 1,
    snapshotAt: 1,
    ...(contextWindows !== undefined ? { contextWindows } : {}),
  }
}

const PARENT = 'parent-session'

function makeEvent<T extends TurnEvent>(type: T['type'], data: T['data']): StoredEvent<T> {
  return { seq: 1, timestamp: 1, sessionId: PARENT, type, data }
}

function messageStart(data: {
  messageId: string
  subAgentId?: string
  subAgentType?: string
  messageKind?: 'auto-prompt' | 'context-reset'
  content?: string
}): StoredEvent {
  return makeEvent('message.start', {
    messageId: data.messageId,
    role: data.content !== undefined ? 'user' : 'assistant',
    ...(data.content !== undefined ? { content: data.content } : {}),
    ...(data.subAgentId !== undefined ? { subAgentId: data.subAgentId } : {}),
    ...(data.subAgentType !== undefined ? { subAgentType: data.subAgentType } : {}),
    ...(data.messageKind !== undefined ? { messageKind: data.messageKind } : {}),
  })
}

function messageDelta(messageId: string, content: string): StoredEvent {
  return makeEvent('message.delta', { messageId, content })
}

function messageThinking(messageId: string, content: string): StoredEvent {
  return makeEvent('message.thinking', { messageId, content })
}

function toolCall(messageId: string, toolCall: ToolCall): StoredEvent {
  return makeEvent('tool.call', { messageId, toolCall })
}

function toolResult(messageId: string, toolCallId: string, result: ToolResult): StoredEvent {
  return makeEvent('tool.result', { messageId, toolCallId, result })
}

function successResult(output = 'done'): ToolResult {
  return { success: true, output, durationMs: 5, truncated: false }
}

interface Frame {
  sessionId: string
  update: AcpSessionUpdate
}

function isSubAgentUpdate(update: AcpSessionUpdate): update is AcpSubAgentUpdate {
  return update.sessionUpdate === 'subagent_update'
}

function setupTracker(options?: { capable?: boolean; cwd?: string; compactionCapable?: boolean }) {
  const frames: Frame[] = []
  const announced = new AnnouncedSubAgents()
  const tracker = new SubAgentTracker({
    capable: options?.capable ?? true,
    parentSessionId: PARENT,
    ...(options?.cwd !== undefined ? { cwd: options.cwd } : {}),
    ...(options?.compactionCapable !== undefined ? { compactionCapable: options.compactionCapable } : {}),
    announced,
    write: (sessionId, update) => frames.push({ sessionId, update }),
    getAgentDef: async (subAgentType) => ({ name: `${subAgentType} Agent`, description: `Does ${subAgentType}` }),
  })
  return { tracker, frames, announced }
}

describe('SubAgentTracker — capability gating', () => {
  it('drops all child-internal events when the client did not advertise subagents', async () => {
    const { tracker, frames } = setupTracker({ capable: false })

    expect(
      await tracker.handle(messageStart({ messageId: 'm1', subAgentId: 'child1', subAgentType: 'explorer' })),
    ).toBe(true)
    expect(await tracker.handle(messageDelta('m1', 'hello'))).toBe(true)
    expect(await tracker.handle(messageThinking('m1', 'hmm'))).toBe(true)
    expect(await tracker.handle(toolCall('m1', { id: 'tc1', name: 'read_file', arguments: { path: 'a.ts' } }))).toBe(
      true,
    )
    expect(await tracker.handle(toolResult('m1', 'tc1', successResult()))).toBe(true)
    expect(frames).toEqual([])
  })

  it('passes parent-level events through when the client did not advertise subagents', async () => {
    const { tracker, frames } = setupTracker({ capable: false })

    expect(await tracker.handle(messageStart({ messageId: 'm1' }))).toBe(false)
    expect(await tracker.handle(messageDelta('m1', 'parent text'))).toBe(false)
    expect(await tracker.handle(toolCall('m1', { id: 'tc1', name: 'read_file', arguments: {} }))).toBe(false)
    expect(await tracker.handle(toolResult('m1', 'tc1', successResult()))).toBe(false)
    expect(frames).toEqual([])
  })

  it('tracks child message ids even without the capability so late events are dropped', async () => {
    const { tracker, frames } = setupTracker({ capable: false })

    await tracker.handle(messageStart({ messageId: 'm1', subAgentId: 'child1', subAgentType: 'explorer' }))
    expect(await tracker.handle(messageDelta('m1', 'late child text'))).toBe(true)
    expect(frames).toEqual([])
  })
})

describe('SubAgentTracker — announcement', () => {
  it('emits the subagent_update announcement on the parent session when a child starts', async () => {
    const { tracker, frames, announced } = setupTracker({ cwd: '/tmp/test' })

    await tracker.handle(messageStart({ messageId: 'm1', subAgentId: 'child1', subAgentType: 'explorer' }))

    expect(frames).toEqual([
      {
        sessionId: PARENT,
        update: {
          sessionUpdate: 'subagent_update',
          sessionId: 'child1',
          title: 'explorer Agent',
          description: 'Does explorer',
          capabilities: { cancel: {} },
          state: { state: 'running' },
          cwd: '/tmp/test',
        },
      },
    ])
    expect(announced.isAnnounced('child1')).toBe(true)
    expect(announced.getRecord('child1')).toEqual({
      parentSessionId: PARENT,
      subAgentType: 'explorer',
      finished: false,
    })
  })

  it('announces each child exactly once', async () => {
    const { tracker, frames } = setupTracker()

    await tracker.handle(messageStart({ messageId: 'm1', subAgentId: 'child1', subAgentType: 'explorer' }))
    await tracker.handle(messageStart({ messageId: 'm2', subAgentId: 'child1', subAgentType: 'explorer' }))
    await tracker.handle(messageDelta('m1', 'more text'))

    expect(frames.filter((frame) => frame.update.sessionUpdate === 'subagent_update')).toHaveLength(1)
  })

  it('falls back to the sub-agent type as title when the agent definition is missing', async () => {
    const frames: Frame[] = []
    const tracker = new SubAgentTracker({
      capable: true,
      parentSessionId: PARENT,
      announced: new AnnouncedSubAgents(),
      write: (sessionId, update) => frames.push({ sessionId, update }),
      getAgentDef: async () => undefined,
    })

    await tracker.handle(messageStart({ messageId: 'm1', subAgentId: 'child1', subAgentType: 'explorer' }))

    expect(frames[0]).toEqual({
      sessionId: PARENT,
      update: {
        sessionUpdate: 'subagent_update',
        sessionId: 'child1',
        title: 'explorer',
        capabilities: { cancel: {} },
        state: { state: 'running' },
      },
    })
  })

  it('emits the auto-prompt as a session_message followed by a session_message_chunk on the child session', async () => {
    const { tracker, frames } = setupTracker()

    await tracker.handle(
      messageStart({
        messageId: 'm-prompt',
        subAgentId: 'child1',
        subAgentType: 'explorer',
        messageKind: 'auto-prompt',
        content: 'Do the thing',
      }),
    )

    expect(frames).toEqual([
      {
        sessionId: PARENT,
        update: expect.objectContaining({ sessionUpdate: 'subagent_update', sessionId: 'child1' }),
      },
      {
        sessionId: 'child1',
        update: {
          sessionUpdate: 'session_message',
          sessionId: 'child1',
          messageId: 'm-prompt',
          senderSessionId: PARENT,
          recipientSessionId: 'child1',
        },
      },
      {
        sessionId: 'child1',
        update: {
          sessionUpdate: 'session_message_chunk',
          messageId: 'm-prompt',
          content: { type: 'text', text: 'Do the thing' },
        },
      },
    ])
  })

  it('does not emit a session_message for non auto-prompt child messages', async () => {
    const { tracker, frames } = setupTracker()

    await tracker.handle(
      messageStart({
        messageId: 'm0',
        subAgentId: 'child1',
        subAgentType: 'explorer',
        messageKind: 'context-reset',
        content: 'Fresh Context',
      }),
    )
    await tracker.handle(messageStart({ messageId: 'm1', subAgentId: 'child1', subAgentType: 'explorer' }))

    expect(frames.filter((frame) => frame.update.sessionUpdate === 'session_message')).toHaveLength(0)
  })

  it('resolves each agent definition at most once per type', async () => {
    const frames: Frame[] = []
    const getAgentDef = vi.fn(async (subAgentType: string) => ({
      name: `${subAgentType} Agent`,
      description: `Does ${subAgentType}`,
    }))
    const tracker = new SubAgentTracker({
      capable: true,
      parentSessionId: PARENT,
      announced: new AnnouncedSubAgents(),
      write: (sessionId, update) => frames.push({ sessionId, update }),
      getAgentDef,
    })

    await tracker.handle(messageStart({ messageId: 'm1', subAgentId: 'child1', subAgentType: 'explorer' }))
    await tracker.handle(messageStart({ messageId: 'm2', subAgentId: 'child2', subAgentType: 'explorer' }))
    await tracker.handle(messageStart({ messageId: 'm3', subAgentId: 'child3', subAgentType: 'reviewer' }))

    expect(getAgentDef).toHaveBeenCalledTimes(2)
    expect(getAgentDef).toHaveBeenCalledWith('explorer')
    expect(getAgentDef).toHaveBeenCalledWith('reviewer')
  })

  it('dedupes concurrent definition lookups for the same type', async () => {
    const frames: Frame[] = []
    const getAgentDef = vi.fn(async (subAgentType: string) => ({
      name: `${subAgentType} Agent`,
      description: `Does ${subAgentType}`,
    }))
    const tracker = new SubAgentTracker({
      capable: true,
      parentSessionId: PARENT,
      announced: new AnnouncedSubAgents(),
      write: (sessionId, update) => frames.push({ sessionId, update }),
      getAgentDef,
    })

    await Promise.all([
      tracker.handle(messageStart({ messageId: 'm1', subAgentId: 'child1', subAgentType: 'explorer' })),
      tracker.handle(messageStart({ messageId: 'm2', subAgentId: 'child2', subAgentType: 'explorer' })),
    ])

    expect(getAgentDef).toHaveBeenCalledTimes(1)
  })
})

describe('SubAgentTracker — routing', () => {
  it('routes child message deltas and thinking to the child session', async () => {
    const { tracker, frames } = setupTracker()

    await tracker.handle(messageStart({ messageId: 'm1', subAgentId: 'child1', subAgentType: 'explorer' }))
    expect(await tracker.handle(messageThinking('m1', 'let me look'))).toBe(true)
    expect(await tracker.handle(messageDelta('m1', 'found it'))).toBe(true)

    expect(frames.slice(1)).toEqual([
      {
        sessionId: 'child1',
        update: {
          sessionUpdate: 'agent_thought_chunk',
          messageId: 'm1',
          content: { type: 'text', text: 'let me look' },
        },
      },
      {
        sessionId: 'child1',
        update: {
          sessionUpdate: 'agent_message_chunk',
          messageId: 'm1',
          content: { type: 'text', text: 'found it' },
        },
      },
    ])
  })

  it('routes child tool calls and results to the child session', async () => {
    const { tracker, frames } = setupTracker()

    await tracker.handle(messageStart({ messageId: 'm1', subAgentId: 'child1', subAgentType: 'explorer' }))
    expect(await tracker.handle(toolCall('m1', { id: 'tc1', name: 'read_file', arguments: { path: 'a.ts' } }))).toBe(
      true,
    )
    expect(await tracker.handle(toolResult('m1', 'tc1', successResult('file body')))).toBe(true)

    expect(frames.slice(1)).toEqual([
      {
        sessionId: 'child1',
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'tc1',
          title: 'read_file a.ts',
          kind: 'read',
          status: 'pending',
          rawInput: { path: 'a.ts' },
          locations: [{ path: 'a.ts' }],
        },
      },
      {
        sessionId: 'child1',
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'tc1',
          status: 'completed',
          content: [{ type: 'content', content: { type: 'text', text: 'file body' } }],
          rawOutput: successResult('file body'),
        },
      },
    ])
  })

  it('passes parent-level events through untouched', async () => {
    const { tracker, frames } = setupTracker()

    expect(await tracker.handle(messageStart({ messageId: 'pm' }))).toBe(false)
    expect(await tracker.handle(messageDelta('pm', 'parent text'))).toBe(false)
    expect(await tracker.handle(toolCall('pm', { id: 'ptc1', name: 'read_file', arguments: { path: 'b.ts' } }))).toBe(
      false,
    )
    expect(await tracker.handle(toolResult('pm', 'ptc1', successResult()))).toBe(false)
    expect(frames).toEqual([])
  })

  it('drops child events that arrive after the child finished', async () => {
    const { tracker, frames } = setupTracker()

    await tracker.handle(messageStart({ messageId: 'm1', subAgentId: 'child1', subAgentType: 'explorer' }))
    await tracker.handle(
      toolCall('pm', { id: 'call1', name: 'call_sub_agent', arguments: { subAgentType: 'explorer', prompt: 'go' } }),
    )
    await tracker.handle(toolResult('pm', 'call1', successResult()))

    expect(await tracker.handle(messageDelta('m1', 'late text'))).toBe(true)
    expect(frames.filter((frame) => frame.sessionId === 'child1')).toHaveLength(0)
  })

  it('suppresses child ask_user tool calls and results', async () => {
    const { tracker, frames } = setupTracker()

    await tracker.handle(messageStart({ messageId: 'm1', subAgentId: 'child1', subAgentType: 'explorer' }))
    expect(await tracker.handle(toolCall('m1', { id: 'ask1', name: 'ask_user', arguments: { question: 'ok?' } }))).toBe(
      true,
    )
    expect(await tracker.handle(toolResult('m1', 'ask1', successResult('yes')))).toBe(true)

    expect(
      frames.filter(
        (frame) => frame.update.sessionUpdate === 'tool_call' || frame.update.sessionUpdate === 'tool_call_update',
      ),
    ).toHaveLength(0)
  })
})

describe('SubAgentTracker — usage_update routing', () => {
  const contextStateEvent = (subAgentId: string | undefined, currentTokens: number, maxTokens: number): StoredEvent =>
    makeEvent('context.state', {
      currentTokens,
      maxTokens,
      compactionCount: 0,
      dangerZone: false,
      canCompact: false,
      dynamicContextChanged: false,
      ...(subAgentId !== undefined ? { subAgentId } : {}),
    })

  it('routes context.state to the child session when the child is known', async () => {
    const { tracker, frames } = setupTracker()
    await tracker.handle(messageStart({ messageId: 'm1', subAgentId: 'child1', subAgentType: 'explorer' }))
    frames.length = 0

    expect(await tracker.handle(contextStateEvent('child1', 500, 4096))).toBe(true)
    expect(frames).toEqual([{ sessionId: 'child1', update: { sessionUpdate: 'usage_update', used: 500, size: 4096 } }])
  })

  it('drops context.state for an unknown child session', async () => {
    const { tracker, frames } = setupTracker()
    expect(await tracker.handle(contextStateEvent('ghost', 500, 4096))).toBe(true)
    expect(frames).toEqual([])
  })

  it('drops context.state for a finished child session', async () => {
    const { tracker, frames } = setupTracker()
    await tracker.handle(messageStart({ messageId: 'm1', subAgentId: 'child1', subAgentType: 'explorer' }))
    tracker.cancelChild('child1')
    frames.length = 0

    expect(await tracker.handle(contextStateEvent('child1', 500, 4096))).toBe(true)
    expect(frames).toEqual([])
  })

  it('drops context.state when the client did not advertise subagents', async () => {
    const { tracker, frames } = setupTracker({ capable: false })
    await tracker.handle(messageStart({ messageId: 'm1', subAgentId: 'child1', subAgentType: 'explorer' }))
    frames.length = 0

    expect(await tracker.handle(contextStateEvent('child1', 500, 4096))).toBe(true)
    expect(frames).toEqual([])
  })

  it('passes parent-level context.state through', async () => {
    const { tracker, frames } = setupTracker()
    expect(await tracker.handle(contextStateEvent(undefined, 500, 4096))).toBe(false)
    expect(frames).toEqual([])
  })
})

describe('SubAgentTracker — call_sub_agent association and completion', () => {
  it('associates the child with the parent call_sub_agent and emits idle end_turn on success', async () => {
    const { tracker, frames } = setupTracker()

    expect(
      await tracker.handle(
        toolCall('pm', { id: 'call1', name: 'call_sub_agent', arguments: { subAgentType: 'explorer', prompt: 'go' } }),
      ),
    ).toBe(false)
    await tracker.handle(messageStart({ messageId: 'm1', subAgentId: 'child1', subAgentType: 'explorer' }))
    expect(await tracker.handle(toolResult('pm', 'call1', successResult('child output')))).toBe(false)

    const idleFrames = frames.filter(
      (frame) =>
        frame.update.sessionUpdate === 'subagent_update' &&
        'state' in frame.update &&
        frame.update.state?.state === 'idle',
    )
    expect(idleFrames).toEqual([
      {
        sessionId: PARENT,
        update: {
          sessionUpdate: 'subagent_update',
          sessionId: 'child1',
          state: { state: 'idle', stopReason: 'end_turn' },
        },
      },
    ])
  })

  it('maps a failed child result to stopReason error', async () => {
    const { tracker, frames } = setupTracker()

    await tracker.handle(
      toolCall('pm', { id: 'call1', name: 'call_sub_agent', arguments: { subAgentType: 'explorer', prompt: 'go' } }),
    )
    await tracker.handle(messageStart({ messageId: 'm1', subAgentId: 'child1', subAgentType: 'explorer' }))
    await tracker.handle(toolResult('pm', 'call1', { success: false, error: 'boom', durationMs: 1, truncated: false }))

    const idle = frames.find(
      (frame) => frame.update.sessionUpdate === 'subagent_update' && frame.update.state?.state === 'idle',
    )
    expect(idle && isSubAgentUpdate(idle.update) ? idle.update.state : undefined).toEqual({
      state: 'idle',
      stopReason: 'error',
    })
  })

  it('maps an aborted child result to stopReason cancelled', async () => {
    const { tracker, frames } = setupTracker()

    await tracker.handle(
      toolCall('pm', { id: 'call1', name: 'call_sub_agent', arguments: { subAgentType: 'explorer', prompt: 'go' } }),
    )
    await tracker.handle(messageStart({ messageId: 'm1', subAgentId: 'child1', subAgentType: 'explorer' }))
    await tracker.handle(
      toolResult('pm', 'call1', { success: false, error: 'Aborted', durationMs: 1, truncated: false }),
    )

    const idle = frames.find(
      (frame) => frame.update.sessionUpdate === 'subagent_update' && frame.update.state?.state === 'idle',
    )
    expect(idle && isSubAgentUpdate(idle.update) ? idle.update.state : undefined).toEqual({
      state: 'idle',
      stopReason: 'cancelled',
    })
  })

  it('associates concurrent same-type calls FIFO', async () => {
    const { tracker, frames } = setupTracker()

    await tracker.handle(
      toolCall('pm', { id: 'call1', name: 'call_sub_agent', arguments: { subAgentType: 'explorer', prompt: 'first' } }),
    )
    await tracker.handle(
      toolCall('pm', {
        id: 'call2',
        name: 'call_sub_agent',
        arguments: { subAgentType: 'explorer', prompt: 'second' },
      }),
    )
    await tracker.handle(messageStart({ messageId: 'm1', subAgentId: 'childA', subAgentType: 'explorer' }))
    await tracker.handle(messageStart({ messageId: 'm2', subAgentId: 'childB', subAgentType: 'explorer' }))
    await tracker.handle(toolResult('pm', 'call1', successResult()))
    await tracker.handle(toolResult('pm', 'call2', successResult()))

    const idleFrames = frames.filter(
      (frame) => frame.update.sessionUpdate === 'subagent_update' && frame.update.state?.state === 'idle',
    )
    expect(idleFrames.map((frame) => (isSubAgentUpdate(frame.update) ? frame.update.sessionId : undefined))).toEqual([
      'childA',
      'childB',
    ])
  })

  it('does not track nested call_sub_agent calls made by a child', async () => {
    const { tracker, frames } = setupTracker()

    await tracker.handle(messageStart({ messageId: 'm1', subAgentId: 'child1', subAgentType: 'explorer' }))
    expect(
      await tracker.handle(
        toolCall('m1', { id: 'nested', name: 'call_sub_agent', arguments: { subAgentType: 'verifier', prompt: 'go' } }),
      ),
    ).toBe(true)
    await tracker.handle(toolResult('m1', 'nested', successResult()))

    expect(frames.filter((frame) => frame.update.sessionUpdate === 'subagent_update')).toHaveLength(1)
    expect(frames.filter((frame) => frame.update.sessionUpdate === 'tool_call')).toEqual([
      expect.objectContaining({
        sessionId: 'child1',
        update: expect.objectContaining({ toolCallId: 'nested' }),
      }),
    ])
  })
})

describe('SubAgentTracker — sweep and cancellation', () => {
  it('sweep emits idle unknown for unfinished children only once', async () => {
    const { tracker, frames } = setupTracker()

    await tracker.handle(messageStart({ messageId: 'm1', subAgentId: 'child1', subAgentType: 'explorer' }))
    tracker.sweep()
    tracker.sweep()

    const idleFrames = frames.filter(
      (frame) => frame.update.sessionUpdate === 'subagent_update' && frame.update.state?.state === 'idle',
    )
    expect(idleFrames).toEqual([
      {
        sessionId: PARENT,
        update: {
          sessionUpdate: 'subagent_update',
          sessionId: 'child1',
          state: { state: 'idle', stopReason: 'unknown' },
        },
      },
    ])
  })

  it('sweep emits nothing when the client did not advertise subagents', async () => {
    const { tracker, frames } = setupTracker({ capable: false })

    await tracker.handle(messageStart({ messageId: 'm1', subAgentId: 'child1', subAgentType: 'explorer' }))
    tracker.sweep()

    expect(frames).toEqual([])
  })

  it('cancelChild emits idle cancelled and is idempotent', async () => {
    const { tracker, frames } = setupTracker()

    await tracker.handle(messageStart({ messageId: 'm1', subAgentId: 'child1', subAgentType: 'explorer' }))

    expect(tracker.cancelChild('child1')).toBe(true)
    expect(tracker.cancelChild('child1')).toBe(false)

    const idleFrames = frames.filter(
      (frame) => frame.update.sessionUpdate === 'subagent_update' && frame.update.state?.state === 'idle',
    )
    expect(idleFrames).toEqual([
      {
        sessionId: PARENT,
        update: {
          sessionUpdate: 'subagent_update',
          sessionId: 'child1',
          state: { state: 'idle', stopReason: 'cancelled' },
        },
      },
    ])
  })

  it('cancelChild drops subsequent child events', async () => {
    const { tracker, frames } = setupTracker()

    await tracker.handle(messageStart({ messageId: 'm1', subAgentId: 'child1', subAgentType: 'explorer' }))
    tracker.cancelChild('child1')

    expect(await tracker.handle(messageDelta('m1', 'late text'))).toBe(true)
    expect(frames.filter((frame) => frame.sessionId === 'child1')).toHaveLength(0)
  })

  it('cancelChild returns false for unknown children', async () => {
    const { tracker } = setupTracker()
    expect(tracker.cancelChild('nope')).toBe(false)
  })
})

describe('SubAgentTracker — replaySnapshot', () => {
  const snapshot = makeSnapshot([
    {
      id: 'pm1',
      role: 'assistant',
      content: 'Let me check',
      timestamp: 1,
      toolCalls: [
        {
          id: 'call1',
          name: 'call_sub_agent',
          arguments: { subAgentType: 'explorer', prompt: 'go' },
          result: successResult('child output'),
        },
      ],
    },
    {
      id: 'cm0',
      role: 'user',
      content: 'Fresh Context - explorer Sub-Agent',
      timestamp: 2,
      subAgentId: 'child1',
      subAgentType: 'explorer',
      isSystemGenerated: true,
      messageKind: 'context-reset',
    },
    {
      id: 'cm1',
      role: 'user',
      content: 'Do the thing',
      timestamp: 3,
      subAgentId: 'child1',
      subAgentType: 'explorer',
      isSystemGenerated: true,
      messageKind: 'auto-prompt',
    },
    {
      id: 'cm2',
      role: 'assistant',
      content: 'Found it',
      thinkingContent: 'Hmm',
      timestamp: 4,
      subAgentId: 'child1',
      subAgentType: 'explorer',
    },
  ])

  it('announces children without state and replays history under child session ids', async () => {
    const { tracker, frames } = setupTracker({ cwd: '/tmp/test' })

    await tracker.replaySnapshot(snapshot)

    expect(frames).toEqual([
      {
        sessionId: PARENT,
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'call1',
          title: 'call_sub_agent',
          kind: 'other',
          status: 'pending',
          rawInput: { subAgentType: 'explorer', prompt: 'go' },
        },
      },
      {
        sessionId: PARENT,
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'call1',
          status: 'completed',
          content: [{ type: 'content', content: { type: 'text', text: 'child output' } }],
          rawOutput: successResult('child output'),
        },
      },
      {
        sessionId: PARENT,
        update: {
          sessionUpdate: 'agent_message_chunk',
          messageId: 'pm1',
          content: { type: 'text', text: 'Let me check' },
        },
      },
      {
        sessionId: PARENT,
        update: {
          sessionUpdate: 'subagent_update',
          sessionId: 'child1',
          title: 'explorer Agent',
          description: 'Does explorer',
          capabilities: { cancel: {} },
          cwd: '/tmp/test',
        },
      },
      {
        sessionId: 'child1',
        update: {
          sessionUpdate: 'session_message',
          sessionId: 'child1',
          messageId: 'cm1',
          senderSessionId: PARENT,
          recipientSessionId: 'child1',
          content: [{ type: 'text', text: 'Do the thing' }],
        },
      },
      {
        sessionId: 'child1',
        update: {
          sessionUpdate: 'agent_thought_chunk',
          messageId: 'cm2',
          content: { type: 'text', text: 'Hmm' },
        },
      },
      {
        sessionId: 'child1',
        update: {
          sessionUpdate: 'agent_message_chunk',
          messageId: 'cm2',
          content: { type: 'text', text: 'Found it' },
        },
      },
      {
        sessionId: PARENT,
        update: {
          sessionUpdate: 'subagent_update',
          sessionId: 'child1',
          state: { state: 'idle', stopReason: 'end_turn' },
        },
      },
    ])
  })

  it('omits the terminal state when the call_sub_agent result is not determinable', async () => {
    const { tracker, frames } = setupTracker()

    const historyOnly = makeSnapshot([
      {
        id: 'pm1',
        role: 'assistant',
        content: '',
        timestamp: 1,
        toolCalls: [
          {
            id: 'call1',
            name: 'call_sub_agent',
            arguments: { subAgentType: 'explorer', prompt: 'go' },
          },
        ],
      },
      {
        id: 'cm1',
        role: 'user',
        content: 'Do the thing',
        timestamp: 2,
        subAgentId: 'child1',
        subAgentType: 'explorer',
        isSystemGenerated: true,
        messageKind: 'auto-prompt',
      },
    ])

    await tracker.replaySnapshot(historyOnly)

    expect(
      frames.filter((frame) => frame.update.sessionUpdate === 'subagent_update' && frame.update.state !== undefined),
    ).toHaveLength(0)
    expect(frames.some((frame) => frame.update.sessionUpdate === 'subagent_update')).toBe(true)
  })

  it('emits nothing when the client did not advertise subagents', async () => {
    const { tracker, frames } = setupTracker({ capable: false })

    await tracker.replaySnapshot(snapshot)

    expect(frames).toEqual([])
  })

  it('emits the parent usage_update as the last frame of the replay', async () => {
    const { tracker, frames } = setupTracker()
    const withContext = {
      ...makeSnapshot([{ id: 'a1', role: 'assistant', content: 'Done', timestamp: 1 }]),
      contextState: { currentTokens: 1200, maxTokens: 8000 } as SessionSnapshot['contextState'],
    }

    await tracker.replaySnapshot(withContext)

    expect(frames.at(-1)).toEqual({
      sessionId: PARENT,
      update: { sessionUpdate: 'usage_update', used: 1200, size: 8000 },
    })
  })

  it('skips the replay usage_update when the snapshot has no usable context state', async () => {
    const { tracker, frames } = setupTracker()

    await tracker.replaySnapshot(makeSnapshot([{ id: 'a1', role: 'assistant', content: 'Done', timestamp: 1 }]))

    expect(frames.some((frame) => frame.update.sessionUpdate === 'usage_update')).toBe(false)
  })
})

describe('SubAgentTracker — replaySnapshot parity with parent-only replay', () => {
  it('replays parent user messages as user_message_chunk', async () => {
    const { tracker, frames } = setupTracker()

    await tracker.replaySnapshot(
      makeSnapshot([
        { id: 'u1', role: 'user', content: 'Hello', timestamp: 1 },
        { id: 'u2', role: 'user', content: 'System note', timestamp: 2, isSystemGenerated: true },
        { id: 'u3', role: 'user', content: '', timestamp: 3 },
        { id: 'a1', role: 'assistant', content: 'Hi', timestamp: 4 },
      ]),
    )

    expect(frames).toEqual([
      {
        sessionId: PARENT,
        update: {
          sessionUpdate: 'user_message_chunk',
          messageId: 'u1',
          content: { type: 'text', text: 'Hello' },
        },
      },
      {
        sessionId: PARENT,
        update: {
          sessionUpdate: 'agent_message_chunk',
          messageId: 'a1',
          content: { type: 'text', text: 'Hi' },
        },
      },
    ])
  })

  it('replays compactions interleaved by timestamp when compactionCapable', async () => {
    const { tracker, frames } = setupTracker({ compactionCapable: true })

    await tracker.replaySnapshot(
      makeSnapshot(
        [
          { id: 'a1', role: 'assistant', content: 'before', timestamp: 10 },
          { id: 'a2', role: 'assistant', content: 'after', timestamp: 30 },
        ],
        [
          {
            closedWindowId: 'cw0',
            newWindowId: 'cw1',
            beforeTokens: 100,
            afterTokens: 50,
            summary: 'compacted',
            timestamp: 20,
          },
          {
            closedWindowId: 'cw1',
            newWindowId: 'cw2',
            beforeTokens: 200,
            afterTokens: 60,
            summary: 'child compacted',
            timestamp: 25,
            subAgentId: 'child1',
          },
        ],
      ),
    )

    expect(frames).toEqual([
      {
        sessionId: PARENT,
        update: {
          sessionUpdate: 'agent_message_chunk',
          messageId: 'a1',
          content: { type: 'text', text: 'before' },
        },
      },
      {
        sessionId: PARENT,
        update: {
          sessionUpdate: 'compaction_update',
          compactionId: 'cw1',
          status: 'completed',
          summary: [{ type: 'text', text: 'compacted' }],
        },
      },
      {
        sessionId: PARENT,
        update: {
          sessionUpdate: 'agent_message_chunk',
          messageId: 'a2',
          content: { type: 'text', text: 'after' },
        },
      },
    ])
  })

  it('does not replay compactions without the compaction capability', async () => {
    const { tracker, frames } = setupTracker()

    await tracker.replaySnapshot(
      makeSnapshot(
        [{ id: 'a1', role: 'assistant', content: 'before', timestamp: 10 }],
        [
          {
            closedWindowId: 'cw0',
            newWindowId: 'cw1',
            beforeTokens: 100,
            afterTokens: 50,
            summary: 'compacted',
            timestamp: 20,
          },
        ],
      ),
    )

    expect(frames.filter((frame) => frame.update.sessionUpdate === 'compaction_update')).toHaveLength(0)
  })
})
