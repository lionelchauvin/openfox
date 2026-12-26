import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { createAcpServer } from './server.js'

vi.mock('node:readline', () => {
  let lineListeners: Array<(line: string) => void> = []

  return {
    createInterface: (_options: any) => {
      return {
        on: (event: string, listener: (line: string) => void) => {
          if (event === 'line') {
            lineListeners.push(listener)
            ;(globalThis as Record<string, unknown>).readlineHandler = listener
          }
        },
        emitLine: (line: string) => {
          lineListeners.forEach((listener) => listener(line))
        },
      } as any
    },
    resetLines: () => {
      lineListeners = []
    },
  }
})

vi.mock('../provider-manager.js', () => {
  const mockProviderManager = {
    getLLMClient: () => ({
      getBackend: () => 'vllm',
      getModel: () => 'test-model',
    }),
    getActiveProviderId: () => 'test',
    getActiveProvider: () => ({ name: 'Test Provider' }),
    getDefaultModelSelection: () => ({ providerId: 'provider-1', model: 'model-1' }),
    getCurrentModel: () => undefined,
    getProviders: () => [],
  }
  return {
    createProviderManager: vi.fn(() => mockProviderManager),
    parseDefaultModelSelection: (selection: any) => selection,
  }
})

vi.mock('../session/manager.js', () => {
  class MockSessionManager {
    constructor(_providerManager: any) {}

    listSessions() {
      return []
    }
    getSession(sessionId: string) {
      if (sessionId !== 'persisted-session') return null
      return {
        id: 'persisted-session',
        projectId: 'project-1',
        workdir: '/workspace/project-one',
        mode: 'build',
        phase: 'build',
        isRunning: false,
        createdAt: '2026-01-01T00:00:00Z',
        updatedAt: '2026-01-02T00:00:00Z',
        messages: [],
        criteria: [],
        contextWindows: [],
        executionState: null,
        metadata: { title: 'Persisted Session', totalTokensUsed: 100, totalToolCalls: 1, iterationCount: 2 },
        metadataEntries: {},
      }
    }
    createSession() {
      return { id: 'new-session', metadata: { title: 'New Session' }, projectId: 'project-1' }
    }
    deleteSession() {}
    renameSession() {}
    setRunning() {}
    setMode() {}
    setPhase() {}
    queueMessage() {}
    drainAsapMessages() {
      return []
    }
    clearMessageQueue() {}
    getProject() {
      return { id: 'project-1', workdir: '/test/workdir', mcpOverrides: {} }
    }
    getProjectWorkdir() {
      return '/workspace/project-one'
    }
    resolveEffectiveProviderModel() {
      return { providerId: null, model: null }
    }
  }
  return {
    SessionManager: MockSessionManager,
  }
})

vi.mock('../mcp/index.js', () => {
  class MockMcpManager {
    getAllServers() {
      return {}
    }
  }
  return {
    McpManager: MockMcpManager,
  }
})

vi.mock('../tools/mcp-config.js', () => ({
  setMcpManagerForTools: vi.fn(),
}))

vi.mock('../db/index.js', () => ({
  initDatabase: vi.fn(() => ({})),
}))

const storedEvents = vi.hoisted(() => {
  const defaults = [
    {
      seq: 1,
      timestamp: 1700000001000,
      sessionId: 'persisted-session',
      type: 'message.start',
      data: { messageId: 'm1', role: 'user', content: 'Hello there' },
    },
    {
      seq: 2,
      timestamp: 1700000002000,
      sessionId: 'persisted-session',
      type: 'message.start',
      data: { messageId: 'm2', role: 'assistant' },
    },
    {
      seq: 3,
      timestamp: 1700000003000,
      sessionId: 'persisted-session',
      type: 'message.start',
      data: {
        messageId: 'm3',
        role: 'user',
        content: 'Sub agent msg',
        subAgentId: 'sub-1',
        subAgentType: 'explorer',
      },
    },
    {
      seq: 4,
      timestamp: 1700000004000,
      sessionId: 'persisted-session',
      type: 'message.start',
      data: { messageId: 'm4', role: 'user', content: 'Auto prompt', isSystemGenerated: true },
    },
    {
      seq: 5,
      timestamp: 1700000005000,
      sessionId: 'persisted-session',
      type: 'message.delta',
      data: { messageId: 'm2', content: 'Hi, I can help.' },
    },
    {
      seq: 6,
      timestamp: 1700000006000,
      sessionId: 'persisted-session',
      type: 'tool.call',
      data: {
        messageId: 'm2',
        toolCall: { id: 'tc1', name: 'read_file', arguments: { path: 'a.txt' } },
      },
    },
    {
      seq: 7,
      timestamp: 1700000007000,
      sessionId: 'persisted-session',
      type: 'tool.result',
      data: {
        messageId: 'm2',
        toolCallId: 'tc1',
        result: { success: true, output: 'file content', durationMs: 5 },
      },
    },
    {
      seq: 8,
      timestamp: 1700000008000,
      sessionId: 'persisted-session',
      type: 'chat.done',
      data: { messageId: 'm2', reason: 'complete' },
    },
  ] as any[]
  return { defaults, events: defaults }
})

vi.mock('../events/store.js', () => ({
  initEventStore: vi.fn(),
  getEventStore: vi.fn(() => ({
    getEvents: () => storedEvents.events,
  })),
}))

vi.mock('../events/session.js', () => ({
  emitUserMessage: vi.fn(),
  getSessionState: vi.fn(() => ({})),
}))

describe('ACP Server - session/load', () => {
  let frames: any[] = []
  let originalStdoutWrite: any

  beforeEach(async () => {
    storedEvents.events = storedEvents.defaults
    originalStdoutWrite = process.stdout.write.bind(process.stdout)

    process.stdout.write = function (chunk: string | Uint8Array, _encoding?: any): boolean {
      if (typeof chunk === 'string') {
        try {
          const parsed = JSON.parse(chunk)
          if (parsed.jsonrpc === '2.0') {
            frames.push(parsed)
          }
        } catch {
          // Ignore non-JSON chunks
        }
      }
      return true
    }

    frames = []
    const { resetLines } = (await import('node:readline')) as any
    resetLines()

    await createAcpServer({
      llm: {
        baseUrl: 'http://localhost:8000/v1',
        model: 'test-model',
        timeout: 300000,
        idleTimeout: 300000,
        backend: 'vllm',
      },
      context: {
        maxTokens: 4096,
        compactionThreshold: 2048,
        compactionTarget: 2048,
      },
      agent: {
        maxIterations: 100,
        maxConsecutiveFailures: 3,
        toolTimeout: 30000,
      },
      server: {
        port: 10369,
        host: '127.0.0.1',
      },
      database: {
        path: ':memory:',
      },
      workdir: '/tmp/test',
      clientWorkspace: '/tmp/test',
    })

    const handler = (globalThis as Record<string, unknown>).readlineHandler as (line: string) => Promise<void>
    await handler(JSON.stringify({ jsonrpc: '2.0', id: 'acp-init', method: 'initialize' }))
  })

  afterEach(() => {
    process.stdout.write = originalStdoutWrite
    vi.clearAllMocks()
    vi.clearAllTimers()
  })

  it('should replay history as session/update notifications before responding', async () => {
    const readline = await import('node:readline')

    readline.createInterface({} as any).emitLine(
      JSON.stringify({
        jsonrpc: '2.0' as const,
        id: 1,
        method: 'session/load' as const,
        params: { sessionId: 'persisted-session' },
      }),
    )

    await new Promise((resolve) => setTimeout(resolve, 100))

    const updates = frames
      .filter((f) => f.method === 'session/update')
      .map((f) => f.params.update)
      .filter((u) => u.sessionUpdate !== 'available_commands_update')
    const result = frames.find((f) => f.id === 1)

    expect(result).toBeDefined()
    expect(result?.result).toBeDefined()
    expect(result?.result.sessionId).toBe('persisted-session')
    expect(result?.result.id).toBeUndefined()
    expect(result?.result.cwd).toBe('/tmp/test/project-one')
    expect(result?.result.title).toBe('Persisted Session')
    expect(result?.result.updatedAt).toBe('2026-01-02T00:00:00Z')
    expect(result?.result._meta).toEqual({
      phase: 'build',
      isRunning: false,
      mode: 'build',
      projectId: 'project-1',
    })

    // All notifications must be emitted before the response
    const responseIndex = frames.findIndex((f) => f.id === 1)
    const updateIndexes = frames.map((f, i) => (f.method === 'session/update' ? i : -1)).filter((i) => i >= 0)
    for (const i of updateIndexes) {
      expect(i).toBeLessThan(responseIndex)
    }

    expect(updates).toEqual([
      { sessionUpdate: 'user_message_chunk', messageId: 'm1', content: { type: 'text', text: 'Hello there' } },
      { sessionUpdate: 'agent_message_chunk', messageId: 'm2', content: { type: 'text', text: 'Hi, I can help.' } },
      {
        sessionUpdate: 'tool_call',
        toolCallId: 'tc1',
        title: 'read_file a.txt',
        kind: 'read',
        status: 'pending',
        rawInput: { path: 'a.txt' },
        locations: [{ path: 'a.txt' }],
      },
      {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'tc1',
        status: 'completed',
        content: [{ type: 'content', content: { type: 'text', text: 'file content' } }],
        rawOutput: { success: true, output: 'file content', durationMs: 5 },
      },
    ])

    // Sub-agent and system-generated user messages must be skipped
    expect(updates.some((u) => u.sessionUpdate === 'user_message_chunk' && u.messageId !== 'm1')).toBe(false)
  })

  it('should replay snapshot history as session/update notifications when raw events are pruned', async () => {
    storedEvents.events = [
      {
        seq: 1,
        timestamp: 1700000000000,
        sessionId: 'persisted-session',
        type: 'session.initialized',
        data: {},
      },
      {
        seq: 9,
        timestamp: 1700000010000,
        sessionId: 'persisted-session',
        type: 'turn.snapshot',
        data: {
          messages: [
            { id: 's1', role: 'user', content: 'Snapshot user msg', timestamp: 1700000001000 },
            {
              id: 's2',
              role: 'assistant',
              content: 'Snapshot assistant msg',
              thinkingContent: 'Snapshot thinking',
              timestamp: 1700000002000,
              toolCalls: [
                {
                  id: 'stc1',
                  name: 'read_file',
                  arguments: { path: 'b.txt' },
                  result: { success: true, output: 'snap content', durationMs: 3 },
                },
              ],
            },
            { id: 's3', role: 'user', content: 'Snap auto prompt', isSystemGenerated: true, timestamp: 1700000003000 },
            {
              id: 's4',
              role: 'user',
              content: 'Snap sub agent',
              subAgentId: 'sub-9',
              subAgentType: 'explorer',
              timestamp: 1700000004000,
            },
            { id: 's5', role: 'user', content: '', timestamp: 1700000005000 },
          ],
        },
      },
      {
        seq: 10,
        timestamp: 1700000011000,
        sessionId: 'persisted-session',
        type: 'message.start',
        data: { messageId: 'm9', role: 'user', content: 'Follow-up after snapshot' },
      },
    ]

    const readline = await import('node:readline')

    readline.createInterface({} as any).emitLine(
      JSON.stringify({
        jsonrpc: '2.0' as const,
        id: 4,
        method: 'session/load' as const,
        params: { sessionId: 'persisted-session' },
      }),
    )

    await new Promise((resolve) => setTimeout(resolve, 100))

    const response = frames.find((f) => f.id === 4)
    expect(response).toBeDefined()
    expect(response?.result).toBeDefined()

    const updates = frames
      .filter((f) => f.method === 'session/update')
      .map((f) => f.params.update)
      .filter((u) => u.sessionUpdate !== 'available_commands_update')

    expect(updates).toEqual([
      { sessionUpdate: 'user_message_chunk', messageId: 's1', content: { type: 'text', text: 'Snapshot user msg' } },
      { sessionUpdate: 'agent_thought_chunk', messageId: 's2', content: { type: 'text', text: 'Snapshot thinking' } },
      {
        sessionUpdate: 'tool_call',
        toolCallId: 'stc1',
        title: 'read_file b.txt',
        kind: 'read',
        status: 'pending',
        rawInput: { path: 'b.txt' },
        locations: [{ path: 'b.txt' }],
      },
      {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'stc1',
        status: 'completed',
        content: [{ type: 'content', content: { type: 'text', text: 'snap content' } }],
        rawOutput: { success: true, output: 'snap content', durationMs: 3 },
      },
      {
        sessionUpdate: 'agent_message_chunk',
        messageId: 's2',
        content: { type: 'text', text: 'Snapshot assistant msg' },
      },
      {
        sessionUpdate: 'user_message_chunk',
        messageId: 'm9',
        content: { type: 'text', text: 'Follow-up after snapshot' },
      },
    ])

    // Snapshot updates must be emitted before the response
    const responseIndex = frames.findIndex((f) => f.id === 4)
    const updateIndexes = frames.map((f, i) => (f.method === 'session/update' ? i : -1)).filter((i) => i >= 0)
    for (const i of updateIndexes) {
      expect(i).toBeLessThan(responseIndex)
    }

    // System-generated, sub-agent and empty-content snapshot messages are skipped
    expect(updates.some((u) => 'messageId' in u && ['s3', 's4', 's5'].includes(u.messageId))).toBe(false)
  })

  it('should replay only the last snapshot when stale snapshots and raw events coexist', async () => {
    // Crash state: a stale snapshot, raw events from the next turn, then the
    // cumulative snapshot taken after that turn
    storedEvents.events = [
      {
        seq: 1,
        timestamp: 1700000000000,
        sessionId: 'persisted-session',
        type: 'session.initialized',
        data: {},
      },
      {
        seq: 2,
        timestamp: 1700000005000,
        sessionId: 'persisted-session',
        type: 'turn.snapshot',
        data: {
          messages: [{ id: 'u1', role: 'user', content: 'First', timestamp: 1700000001000 }],
        },
      },
      {
        seq: 3,
        timestamp: 1700000006000,
        sessionId: 'persisted-session',
        type: 'message.start',
        data: { messageId: 'u2', role: 'user', content: 'Second' },
      },
      {
        seq: 4,
        timestamp: 1700000007000,
        sessionId: 'persisted-session',
        type: 'turn.snapshot',
        data: {
          messages: [
            { id: 'u1', role: 'user', content: 'First', timestamp: 1700000001000 },
            { id: 'u2', role: 'user', content: 'Second', timestamp: 1700000006000 },
          ],
        },
      },
      {
        seq: 5,
        timestamp: 1700000008000,
        sessionId: 'persisted-session',
        type: 'message.start',
        data: { messageId: 'u3', role: 'user', content: 'Third' },
      },
    ]

    const readline = await import('node:readline')

    readline.createInterface({} as any).emitLine(
      JSON.stringify({
        jsonrpc: '2.0' as const,
        id: 5,
        method: 'session/load' as const,
        params: { sessionId: 'persisted-session' },
      }),
    )

    await new Promise((resolve) => setTimeout(resolve, 100))

    const response = frames.find((f) => f.id === 5)
    expect(response).toBeDefined()
    expect(response?.result).toBeDefined()

    const updates = frames
      .filter((f) => f.method === 'session/update')
      .map((f) => f.params.update)
      .filter((u) => u.sessionUpdate !== 'available_commands_update')

    // History appears exactly once: u1+u2 from the last snapshot, u3 from the
    // post-snapshot raw event — the stale snapshot and pre-snapshot raw event
    // are not re-streamed
    expect(updates).toEqual([
      { sessionUpdate: 'user_message_chunk', messageId: 'u1', content: { type: 'text', text: 'First' } },
      { sessionUpdate: 'user_message_chunk', messageId: 'u2', content: { type: 'text', text: 'Second' } },
      { sessionUpdate: 'user_message_chunk', messageId: 'u3', content: { type: 'text', text: 'Third' } },
    ])
  })

  it('does not replay ask_user as tool_call frames when the client advertised form elicitation', async () => {
    storedEvents.events = [
      {
        seq: 1,
        timestamp: 1700000001000,
        sessionId: 'persisted-session',
        type: 'message.start',
        data: { messageId: 'm1', role: 'user', content: 'Hello there' },
      },
      {
        seq: 2,
        timestamp: 1700000002000,
        sessionId: 'persisted-session',
        type: 'tool.call',
        data: { toolCall: { id: 'ask-1', name: 'ask_user', arguments: { question: 'Approve?' } } },
      },
      {
        seq: 3,
        timestamp: 1700000003000,
        sessionId: 'persisted-session',
        type: 'chat.ask_user',
        data: { callId: 'ask-1', question: 'Approve?', type: 'confirm', options: undefined },
      },
      {
        seq: 4,
        timestamp: 1700000004000,
        sessionId: 'persisted-session',
        type: 'tool.result',
        data: { toolCallId: 'ask-1', result: { success: true, output: 'yes', durationMs: 0 } },
      },
      {
        seq: 5,
        timestamp: 1700000005000,
        sessionId: 'persisted-session',
        type: 'message.start',
        data: { messageId: 'm2', role: 'user', content: 'Follow-up' },
      },
    ]

    const readline = await import('node:readline')

    readline.createInterface({} as any).emitLine(
      JSON.stringify({
        jsonrpc: '2.0' as const,
        id: 50,
        method: 'initialize',
        params: { clientCapabilities: { elicitation: { form: {} } } },
      }),
    )
    await new Promise((resolve) => setTimeout(resolve, 50))

    readline.createInterface({} as any).emitLine(
      JSON.stringify({
        jsonrpc: '2.0' as const,
        id: 51,
        method: 'session/load',
        params: { sessionId: 'persisted-session' },
      }),
    )
    await new Promise((resolve) => setTimeout(resolve, 100))

    const response = frames.find((f) => f.id === 51)
    expect(response?.result).toBeDefined()

    const updates = frames
      .filter((f) => f.method === 'session/update')
      .filter((f) => f.params.sessionId === 'persisted-session')
      .map((f) => f.params.update)
      .filter((u) => u.sessionUpdate !== 'available_commands_update')

    // ask_user is never a tool_call — the question was an elicitation. Only
    // the regular messages are replayed
    expect(updates).toEqual([
      { sessionUpdate: 'user_message_chunk', messageId: 'm1', content: { type: 'text', text: 'Hello there' } },
      { sessionUpdate: 'user_message_chunk', messageId: 'm2', content: { type: 'text', text: 'Follow-up' } },
    ])
  })

  it('replays context.compacted as a compaction_update when the client advertised the capability', async () => {
    storedEvents.events = [
      {
        seq: 1,
        timestamp: 1700000001000,
        sessionId: 'persisted-session',
        type: 'message.start',
        data: { messageId: 'm1', role: 'user', content: 'Hello there' },
      },
      {
        seq: 2,
        timestamp: 1700000005000,
        sessionId: 'persisted-session',
        type: 'context.compacted',
        data: {
          closedWindowId: 'w1',
          newWindowId: 'w2',
          beforeTokens: 10000,
          afterTokens: 0,
          summary: '## Retained context\n\nEarlier conversation summary.',
        },
      },
      {
        seq: 3,
        timestamp: 1700000006000,
        sessionId: 'persisted-session',
        type: 'message.start',
        data: { messageId: 'm3', role: 'user', content: 'Follow-up after compaction' },
      },
    ]

    const readline = await import('node:readline')

    readline.createInterface({} as any).emitLine(
      JSON.stringify({
        jsonrpc: '2.0' as const,
        id: 10,
        method: 'initialize',
        params: { clientCapabilities: { session: { compaction: {} } } },
      }),
    )
    await new Promise((resolve) => setTimeout(resolve, 50))

    readline.createInterface({} as any).emitLine(
      JSON.stringify({
        jsonrpc: '2.0' as const,
        id: 11,
        method: 'session/load' as const,
        params: { sessionId: 'persisted-session' },
      }),
    )
    await new Promise((resolve) => setTimeout(resolve, 100))

    const response = frames.find((f) => f.id === 11)
    expect(response).toBeDefined()
    expect(response?.result).toBeDefined()

    const updates = frames
      .filter((f) => f.method === 'session/update')
      .filter((f) => f.params.sessionId === 'persisted-session')
      .map((f) => f.params.update)
      .filter((u) => u.sessionUpdate !== 'available_commands_update')

    // Pre-compaction history is still replayed; the compaction entity is
    // replayed in event order using the same semantics as live delivery
    expect(updates).toEqual([
      { sessionUpdate: 'user_message_chunk', messageId: 'm1', content: { type: 'text', text: 'Hello there' } },
      {
        sessionUpdate: 'compaction_update',
        compactionId: 'w2',
        status: 'completed',
        summary: [{ type: 'text', text: '## Retained context\n\nEarlier conversation summary.' }],
      },
      {
        sessionUpdate: 'user_message_chunk',
        messageId: 'm3',
        content: { type: 'text', text: 'Follow-up after compaction' },
      },
    ])
  })

  it('replays terminal compaction statuses but never the transient in_progress', async () => {
    storedEvents.events = [
      {
        seq: 1,
        timestamp: 1700000001000,
        sessionId: 'persisted-session',
        type: 'message.start',
        data: { messageId: 'm1', role: 'user', content: 'Hello there' },
      },
      {
        seq: 2,
        timestamp: 1700000002000,
        sessionId: 'persisted-session',
        type: 'context.compaction_started',
        data: { closedWindowId: 'w1', newWindowId: 'w2' },
      },
      {
        seq: 3,
        timestamp: 1700000003000,
        sessionId: 'persisted-session',
        type: 'context.compaction_failed',
        data: { newWindowId: 'w2', error: 'LLM boom' },
      },
      {
        seq: 4,
        timestamp: 1700000004000,
        sessionId: 'persisted-session',
        type: 'context.compaction_started',
        data: { closedWindowId: 'w2', newWindowId: 'w3' },
      },
      {
        seq: 5,
        timestamp: 1700000005000,
        sessionId: 'persisted-session',
        type: 'context.compaction_cancelled',
        data: { newWindowId: 'w3' },
      },
      {
        seq: 6,
        timestamp: 1700000006000,
        sessionId: 'persisted-session',
        type: 'message.start',
        data: { messageId: 'm3', role: 'user', content: 'Follow-up after compaction' },
      },
    ]

    const readline = await import('node:readline')

    readline.createInterface({} as any).emitLine(
      JSON.stringify({
        jsonrpc: '2.0' as const,
        id: 30,
        method: 'initialize',
        params: { clientCapabilities: { session: { compaction: {} } } },
      }),
    )
    await new Promise((resolve) => setTimeout(resolve, 50))

    readline.createInterface({} as any).emitLine(
      JSON.stringify({
        jsonrpc: '2.0' as const,
        id: 31,
        method: 'session/load' as const,
        params: { sessionId: 'persisted-session' },
      }),
    )
    await new Promise((resolve) => setTimeout(resolve, 100))

    const response = frames.find((f) => f.id === 31)
    expect(response).toBeDefined()
    expect(response?.result).toBeDefined()

    const updates = frames
      .filter((f) => f.method === 'session/update')
      .filter((f) => f.params.sessionId === 'persisted-session')
      .map((f) => f.params.update)
      .filter((u) => u.sessionUpdate !== 'available_commands_update')

    // in_progress is transient live-only state — a reload must never see a
    // dangling compaction; terminal statuses replay as-is.
    expect(updates).toEqual([
      { sessionUpdate: 'user_message_chunk', messageId: 'm1', content: { type: 'text', text: 'Hello there' } },
      {
        sessionUpdate: 'compaction_update',
        compactionId: 'w2',
        status: 'failed',
        error: 'LLM boom',
      },
      {
        sessionUpdate: 'compaction_update',
        compactionId: 'w3',
        status: 'cancelled',
      },
      {
        sessionUpdate: 'user_message_chunk',
        messageId: 'm3',
        content: { type: 'text', text: 'Follow-up after compaction' },
      },
    ])
  })

  it('does not replay compaction updates when the client did not advertise the capability', async () => {
    storedEvents.events = [
      {
        seq: 1,
        timestamp: 1700000001000,
        sessionId: 'persisted-session',
        type: 'message.start',
        data: { messageId: 'm1', role: 'user', content: 'Hello there' },
      },
      {
        seq: 2,
        timestamp: 1700000005000,
        sessionId: 'persisted-session',
        type: 'context.compacted',
        data: {
          closedWindowId: 'w1',
          newWindowId: 'w2',
          beforeTokens: 10000,
          afterTokens: 0,
          summary: '## Retained context\n\nEarlier conversation summary.',
        },
      },
      {
        seq: 3,
        timestamp: 1700000006000,
        sessionId: 'persisted-session',
        type: 'message.start',
        data: { messageId: 'm3', role: 'user', content: 'Follow-up after compaction' },
      },
    ]

    const readline = await import('node:readline')

    readline.createInterface({} as any).emitLine(
      JSON.stringify({
        jsonrpc: '2.0' as const,
        id: 20,
        method: 'initialize',
        params: {},
      }),
    )
    await new Promise((resolve) => setTimeout(resolve, 50))

    readline.createInterface({} as any).emitLine(
      JSON.stringify({
        jsonrpc: '2.0' as const,
        id: 21,
        method: 'session/load' as const,
        params: { sessionId: 'persisted-session' },
      }),
    )
    await new Promise((resolve) => setTimeout(resolve, 100))

    const response = frames.find((f) => f.id === 21)
    expect(response).toBeDefined()
    expect(response?.result).toBeDefined()

    const updates = frames
      .filter((f) => f.method === 'session/update')
      .filter((f) => f.params.sessionId === 'persisted-session')
      .map((f) => f.params.update)
      .filter((u) => u.sessionUpdate !== 'available_commands_update')

    expect(updates).toEqual([
      { sessionUpdate: 'user_message_chunk', messageId: 'm1', content: { type: 'text', text: 'Hello there' } },
      {
        sessionUpdate: 'user_message_chunk',
        messageId: 'm3',
        content: { type: 'text', text: 'Follow-up after compaction' },
      },
    ])
    expect(updates.some((u) => u.sessionUpdate === 'compaction_update')).toBe(false)
  })

  it('replays snapshot contextWindows as compaction_update when the client advertised the capability', async () => {
    storedEvents.events = [
      {
        seq: 1,
        timestamp: 1700000001000,
        sessionId: 'persisted-session',
        type: 'message.start',
        data: { messageId: 'm1', role: 'user', content: 'Before compaction' },
      },
      {
        seq: 2,
        timestamp: 1700000003000,
        sessionId: 'persisted-session',
        type: 'turn.snapshot',
        data: {
          mode: 'build',
          phase: 'build',
          isRunning: false,
          messages: [
            { id: 'm1', role: 'user', content: 'Before compaction', timestamp: 1700000001000 },
            { id: 'm3', role: 'user', content: 'After compaction', timestamp: 1700000002500 },
          ],
          criteria: [],
          metadataEntries: {},
          contextState: {},
          currentContextWindowId: 'w2',
          todos: [],
          snapshotSeq: 2,
          snapshotAt: 1700000003000,
          contextWindows: [
            {
              closedWindowId: 'w1',
              newWindowId: 'w2',
              beforeTokens: 10000,
              afterTokens: 0,
              summary: 'Snapshot summary',
              timestamp: 1700000002000,
            },
            {
              closedWindowId: 'ws1',
              newWindowId: 'ws2',
              beforeTokens: 5000,
              afterTokens: 0,
              summary: 'Sub summary',
              subAgentId: 'sub-1',
              subAgentType: 'explorer',
              timestamp: 1700000002200,
            },
          ],
        },
      },
      {
        seq: 3,
        timestamp: 1700000004000,
        sessionId: 'persisted-session',
        type: 'message.start',
        data: { messageId: 'm4', role: 'user', content: 'After snapshot' },
      },
    ]

    const readline = await import('node:readline')

    readline.createInterface({} as any).emitLine(
      JSON.stringify({
        jsonrpc: '2.0' as const,
        id: 30,
        method: 'initialize',
        params: { clientCapabilities: { session: { compaction: {} } } },
      }),
    )
    await new Promise((resolve) => setTimeout(resolve, 50))

    readline.createInterface({} as any).emitLine(
      JSON.stringify({
        jsonrpc: '2.0' as const,
        id: 31,
        method: 'session/load' as const,
        params: { sessionId: 'persisted-session' },
      }),
    )
    await new Promise((resolve) => setTimeout(resolve, 100))

    const response = frames.find((f) => f.id === 31)
    expect(response).toBeDefined()
    expect(response?.result).toBeDefined()

    const updates = frames
      .filter((f) => f.method === 'session/update')
      .filter((f) => f.params.sessionId === 'persisted-session')
      .map((f) => f.params.update)
      .filter((u) => u.sessionUpdate !== 'available_commands_update')

    // The snapshot is the only surviving source of pre-snapshot history after
    // cleanup — its contextWindows must be replayed interleaved by timestamp,
    // with sub-agent compactions skipped
    expect(updates).toEqual([
      { sessionUpdate: 'user_message_chunk', messageId: 'm1', content: { type: 'text', text: 'Before compaction' } },
      {
        sessionUpdate: 'compaction_update',
        compactionId: 'w2',
        status: 'completed',
        summary: [{ type: 'text', text: 'Snapshot summary' }],
      },
      { sessionUpdate: 'user_message_chunk', messageId: 'm3', content: { type: 'text', text: 'After compaction' } },
      { sessionUpdate: 'user_message_chunk', messageId: 'm4', content: { type: 'text', text: 'After snapshot' } },
    ])
    expect(updates.some((u) => u.sessionUpdate === 'compaction_update' && u.compactionId === 'ws2')).toBe(false)
  })

  it('does not replay snapshot compaction updates when the client did not advertise the capability', async () => {
    storedEvents.events = [
      {
        seq: 1,
        timestamp: 1700000001000,
        sessionId: 'persisted-session',
        type: 'message.start',
        data: { messageId: 'm1', role: 'user', content: 'Before compaction' },
      },
      {
        seq: 2,
        timestamp: 1700000003000,
        sessionId: 'persisted-session',
        type: 'turn.snapshot',
        data: {
          mode: 'build',
          phase: 'build',
          isRunning: false,
          messages: [
            { id: 'm1', role: 'user', content: 'Before compaction', timestamp: 1700000001000 },
            { id: 'm3', role: 'user', content: 'After compaction', timestamp: 1700000002500 },
          ],
          criteria: [],
          metadataEntries: {},
          contextState: {},
          currentContextWindowId: 'w2',
          todos: [],
          snapshotSeq: 2,
          snapshotAt: 1700000003000,
          contextWindows: [
            {
              closedWindowId: 'w1',
              newWindowId: 'w2',
              beforeTokens: 10000,
              afterTokens: 0,
              summary: 'Snapshot summary',
              timestamp: 1700000002000,
            },
          ],
        },
      },
    ]

    const readline = await import('node:readline')

    readline.createInterface({} as any).emitLine(
      JSON.stringify({
        jsonrpc: '2.0' as const,
        id: 40,
        method: 'initialize',
        params: {},
      }),
    )
    await new Promise((resolve) => setTimeout(resolve, 50))

    readline.createInterface({} as any).emitLine(
      JSON.stringify({
        jsonrpc: '2.0' as const,
        id: 41,
        method: 'session/load' as const,
        params: { sessionId: 'persisted-session' },
      }),
    )
    await new Promise((resolve) => setTimeout(resolve, 100))

    const response = frames.find((f) => f.id === 41)
    expect(response).toBeDefined()
    expect(response?.result).toBeDefined()

    const updates = frames
      .filter((f) => f.method === 'session/update')
      .filter((f) => f.params.sessionId === 'persisted-session')
      .map((f) => f.params.update)
      .filter((u) => u.sessionUpdate !== 'available_commands_update')

    expect(updates).toEqual([
      { sessionUpdate: 'user_message_chunk', messageId: 'm1', content: { type: 'text', text: 'Before compaction' } },
      { sessionUpdate: 'user_message_chunk', messageId: 'm3', content: { type: 'text', text: 'After compaction' } },
    ])
    expect(updates.some((u) => u.sessionUpdate === 'compaction_update')).toBe(false)
  })

  it('should return an error when the session does not exist', async () => {
    const readline = await import('node:readline')

    readline.createInterface({} as any).emitLine(
      JSON.stringify({
        jsonrpc: '2.0' as const,
        id: 2,
        method: 'session/load' as const,
        params: { sessionId: 'missing-session' },
      }),
    )

    await new Promise((resolve) => setTimeout(resolve, 100))

    const response = frames.find((f) => f.id === 2)
    expect(response).toBeDefined()
    expect(response?.result).toBeUndefined()
    expect(response?.error).toEqual({
      code: -32002,
      message: 'Resource not found',
      data: { sessionId: 'missing-session' },
    })
    expect(frames.filter((f) => f.method === 'session/update')).toHaveLength(0)
  })

  it('should return an error when sessionId is missing', async () => {
    const readline = await import('node:readline')

    readline.createInterface({} as any).emitLine(
      JSON.stringify({
        jsonrpc: '2.0' as const,
        id: 3,
        method: 'session/load' as const,
      }),
    )

    await new Promise((resolve) => setTimeout(resolve, 100))

    const response = frames.find((f) => f.id === 3)
    expect(response).toBeDefined()
    expect(response?.result).toBeUndefined()
    expect(response?.error).toEqual({ code: -32602, message: 'Invalid parameters', data: 'sessionId is required' })
  })

  it('re-surfaces pending path confirmations as session/request_permission', async () => {
    const { registerPathConfirmation } = await import('../tools/path-security.js')
    void registerPathConfirmation(
      'call-load-perm',
      ['/etc/secret.env'],
      'persisted-session',
      'read_file',
      '/workspace/project-one',
      'sensitive_file',
    )

    const readline = await import('node:readline')
    readline.createInterface({} as any).emitLine(
      JSON.stringify({
        jsonrpc: '2.0' as const,
        id: 4,
        method: 'session/load' as const,
        params: { sessionId: 'persisted-session' },
      }),
    )

    await new Promise((resolve) => setTimeout(resolve, 100))

    const permission = frames.find((f) => f.method === 'session/request_permission')
    expect(permission).toBeDefined()
    expect(permission?.params).toEqual({
      sessionId: 'persisted-session',
      toolCall: {
        toolCallId: 'call-load-perm',
        title: 'read_file: sensitive file access: /etc/secret.env',
        kind: 'read',
      },
      options: [
        { optionId: 'allow_once', kind: 'allow_once', name: 'Allow once' },
        { optionId: 'allow_always', kind: 'allow_always', name: 'Always allow' },
        { optionId: 'reject_once', kind: 'reject_once', name: 'Reject' },
      ],
    })

    // Settle the re-surfaced request so no pending state leaks into later tests
    readline.createInterface({} as any).emitLine(
      JSON.stringify({
        jsonrpc: '2.0' as const,
        id: permission.id,
        result: { outcome: { outcome: 'selected', optionId: 'reject_once' } },
      }),
    )
    await new Promise((resolve) => setTimeout(resolve, 50))
  })
})
