// @vitest-environment node
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { createAcpServer } from './server.js'
import type { Config } from '../../shared/types.js'

const mockStore = vi.hoisted(() => {
  type StoredEventLike = {
    seq: number
    timestamp: number
    sessionId: string
    type: string
    data: Record<string, unknown>
  }
  const sessionEvents: Record<string, unknown[]> = {}
  const subscribers: Record<string, Set<(event: StoredEventLike) => void>> = {}
  return {
    sessionEvents,
    append(sessionId: string, event: { type: string; data: Record<string, unknown> }) {
      const list = (sessionEvents[sessionId] = sessionEvents[sessionId] ?? [])
      const seq = list.reduce((max: number, e) => Math.max(max, (e as StoredEventLike).seq), 0) + 1
      const stored: StoredEventLike = { seq, timestamp: Date.now(), sessionId, ...event }
      list.push(stored)
      const sessionSubs = subscribers[sessionId]
      if (sessionSubs) {
        for (const callback of Array.from(sessionSubs)) {
          callback(stored)
        }
      }
      return stored
    },
    getEvents(sessionId: string) {
      return sessionEvents[sessionId] ?? []
    },
    getEventsSinceSnapshot(sessionId: string) {
      return { snapshot: undefined, events: sessionEvents[sessionId] ?? [] }
    },
    subscribe(sessionId: string) {
      const queue: StoredEventLike[] = []
      let resolveNext: ((value: IteratorResult<StoredEventLike>) => void) | null = null
      let closed = false
      const set = (subscribers[sessionId] = subscribers[sessionId] ?? new Set())
      const callback = (event: StoredEventLike) => {
        if (closed) return
        if (resolveNext) {
          const resolve = resolveNext
          resolveNext = null
          resolve({ value: event, done: false })
        } else {
          queue.push(event)
        }
      }
      set.add(callback)
      const unsubscribe = () => {
        closed = true
        set.delete(callback)
        if (resolveNext) {
          const resolve = resolveNext
          resolveNext = null
          resolve({ value: undefined, done: true })
        }
      }
      return {
        iterator: {
          [Symbol.asyncIterator]() {
            return this
          },
          next() {
            if (closed) return Promise.resolve({ value: undefined, done: true })
            const queued = queue.shift()
            if (queued) return Promise.resolve({ value: queued, done: false })
            return new Promise<IteratorResult<StoredEventLike>>((resolve) => {
              resolveNext = resolve
            })
          },
          return() {
            unsubscribe()
            return Promise.resolve({ value: undefined, done: true })
          },
        },
        unsubscribe,
      }
    },
    subscribeAll() {
      return {
        iterator: (async function* () {})(),
        unsubscribe: () => {},
      }
    },
    reset() {
      for (const key of Object.keys(sessionEvents)) {
        delete sessionEvents[key]
      }
      for (const key of Object.keys(subscribers)) {
        subscribers[key].clear()
        delete subscribers[key]
      }
    },
  }
})

const mockOrchestrator = vi.hoisted(() => ({
  runChatTurn: vi.fn(async (_options: unknown) => {}),
}))

const mockChatHandler = vi.hoisted(() => ({
  stopSessionExecution: vi.fn(),
}))

vi.mock('../events/store.js', () => ({
  getEventStore: () => mockStore,
  initEventStore: () => mockStore,
}))

vi.mock('../chat/orchestrator.js', () => mockOrchestrator)

vi.mock('../session/chat-handler.js', () => mockChatHandler)

vi.mock('../utils/session-utils.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../utils/session-utils.js')>()
  return {
    ...actual,
    buildRunChatTurnParams: (params: unknown) => params,
  }
})

vi.mock('../agents/registry.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../agents/registry.js')>()
  return {
    ...actual,
    loadAllAgentsDefault: async () => [
      {
        metadata: {
          id: 'explorer',
          name: 'Explorer',
          description: 'Explore codebase, understand structure, and find relevant code',
          subagent: true,
          allowedTools: [],
        },
        prompt: '',
      },
    ],
  }
})

vi.mock('node:readline', () => ({
  createInterface: vi.fn(() => ({
    on: vi.fn((event: string, handler: (line: string) => void) => {
      if (event === 'line') {
        ;(globalThis as Record<string, unknown>).readlineHandler = handler
      }
      if (event === 'close') {
        ;(globalThis as Record<string, unknown>).readlineCloseHandler = handler
      }
    }),
    close: vi.fn(),
  })),
}))

vi.mock('../db/index.js', () => ({
  initDatabase: vi.fn(() => {
    const db = {
      prepare: () => db,
      get: () => undefined,
      all: () => [],
      run: () => db,
      exec: () => db,
    }
    return db
  }),
}))

vi.mock('../provider-manager.js', () => ({
  createProviderManager: vi.fn(() => ({
    getLLMClient: vi.fn(() => ({
      getBackend: () => 'vllm',
      getModel: () => 'test-model',
    })),
    getActiveProviderId: vi.fn(() => 'test'),
    getActiveProvider: vi.fn(() => ({ name: 'Test Provider' })),
    getDefaultModelSelection: vi.fn(() => undefined),
    getCurrentModel: vi.fn(() => undefined),
    getProviders: vi.fn(() => []),
  })),
  parseDefaultModelSelection: (selection?: string): { providerId: string | undefined; model: string | undefined } => {
    if (!selection) return { providerId: undefined, model: undefined }
    const slashIndex = selection.indexOf('/')
    if (slashIndex === -1) return { providerId: selection, model: undefined }
    return {
      providerId: selection.substring(0, slashIndex),
      model: selection.substring(slashIndex + 1),
    }
  },
}))

vi.mock('../session/manager.js', () => {
  class MockSessionManager {
    sessions = new Map<string, boolean>()
    getProject(projectId: string) {
      return { id: projectId, workdir: '/tmp/test' }
    }
    getProjectWorkdir() {
      return '/tmp/test'
    }
    resolveEffectiveProviderModel() {
      return { providerId: null, model: null }
    }
    createSession(projectId: string, title?: string, providerId?: string | null, providerModel?: string | null) {
      const session = {
        id: `session-${Math.floor(Math.random() * 1e9).toString(36)}`,
        projectId,
        workdir: '/tmp/test',
        title: title ?? 'New Session',
        providerId: providerId ?? null,
        providerModel: providerModel ?? null,
        isRunning: false,
      }
      this.sessions.set(session.id, false)
      return session
    }
    getSession(sessionId: string) {
      const isRunning = this.sessions.get(sessionId)
      return isRunning === undefined ? undefined : { id: sessionId, isRunning, workdir: '/tmp/test' }
    }
    setRunning(sessionId: string, isRunning: boolean) {
      this.sessions.set(sessionId, isRunning)
    }
    setMode(sessionId: string, _modeId: string) {
      return this.getSession(sessionId)
    }
    queueMessageCalls: unknown[][] = []
    queueMessage(...args: unknown[]) {
      this.queueMessageCalls.push(args)
    }
    addMessage(sessionId: string, message: { role: string; content: string }) {
      const messageId = crypto.randomUUID()
      mockStore.append(sessionId, {
        type: 'message.start',
        data: { messageId, role: 'user', content: message.content },
      })
      mockStore.append(sessionId, { type: 'message.done', data: { messageId } })
      return { id: messageId, role: message.role, content: message.content, timestamp: new Date().toISOString() }
    }
    drainAsapMessages() {
      const drained = this.queueMessageCalls.map((args) => ({ content: args[2], attachments: args[3] }))
      this.queueMessageCalls = []
      return drained
    }
    clearMessageQueue() {}
    listSessions() {
      return []
    }
    deleteSession() {}
    renameSession() {}
  }
  return { SessionManager: MockSessionManager }
})

const SUBAGENT_DESCRIPTION = 'Explore codebase, understand structure, and find relevant code'

describe('ACP server sub-agent protocol', () => {
  let handler: ((line: string) => Promise<void>) | undefined
  let writeMock: ReturnType<typeof vi.fn>
  let originalWrite: typeof process.stdout.write
  let requestCounter = 0

  const parseLines = () => {
    const calls = (writeMock as ReturnType<typeof vi.fn>).mock.calls as Array<[string]>
    return calls.map((call) => JSON.parse(call[0]))
  }

  const sendRequest = (method: string, params?: unknown) =>
    (handler as (line: string) => Promise<void>)(
      JSON.stringify({ jsonrpc: '2.0', id: ++requestCounter, method, params }),
    )

  const sendRequestAndParse = async (method: string, params?: unknown) => {
    await sendRequest(method, params)
    return parseLines().at(-1) as Record<string, unknown>
  }

  const createSession = async (projectId: string) => {
    const response = await sendRequestAndParse('session/new', { projectId })
    expect(response.error).toBeUndefined()
    return (response.result as { sessionId: string }).sessionId
  }

  const waitForLine = (
    predicate: (line: Record<string, unknown>) => boolean,
    timeoutMs = 2000,
  ): Promise<Record<string, unknown>> =>
    new Promise((resolve, reject) => {
      const start = Date.now()
      const check = () => {
        const found = parseLines().find((line) => line && predicate(line as Record<string, unknown>))
        if (found) {
          resolve(found as Record<string, unknown>)
          return
        }
        if (Date.now() - start > timeoutMs) {
          reject(new Error('Timed out waiting for a written frame'))
          return
        }
        setImmediate(check)
      }
      setImmediate(check)
    })

  const startServer = (configOverride: Partial<Config> = {}) =>
    createAcpServer({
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
      mcp: {
        servers: [],
      },
      workspace: {
        enabled: false,
      },
      features: {
        enableMcpServers: false,
        enableMcpTools: false,
      },
      ...configOverride,
    } as Config)

  // The turn frames for a full sub-agent execution: the parent issues a
  // call_sub_agent tool call, the child announces itself, streams its own
  // thinking/message/tool activity, and the parent tool call completes.
  const subAgentTurnEvents = () => [
    {
      type: 'tool.call',
      data: {
        messageId: 'pm1',
        toolCall: {
          id: 'csa1',
          name: 'call_sub_agent',
          arguments: { subAgentType: 'explorer', prompt: 'Task prompt' },
        },
      },
    },
    {
      type: 'message.start',
      data: {
        messageId: 'cm1',
        role: 'user',
        content: 'Task prompt',
        subAgentId: 'sub-1',
        subAgentType: 'explorer',
        messageKind: 'auto-prompt',
      },
    },
    {
      type: 'message.start',
      data: { messageId: 'cm2', role: 'assistant', subAgentId: 'sub-1', subAgentType: 'explorer' },
    },
    { type: 'message.thinking', data: { messageId: 'cm2', content: 'child thinks' } },
    { type: 'message.delta', data: { messageId: 'cm2', content: 'child says hi' } },
    {
      type: 'tool.call',
      data: { messageId: 'cm2', toolCall: { id: 'ctc1', name: 'read_file', arguments: { path: 'x.txt' } } },
    },
    {
      type: 'tool.result',
      data: { messageId: 'cm2', toolCallId: 'ctc1', result: { success: true, output: 'file content' } },
    },
    {
      type: 'tool.result',
      data: { messageId: 'pm1', toolCallId: 'csa1', result: { success: true, output: 'subagent done' } },
    },
  ]

  const subAgentSnapshot = () => ({
    mode: 'build',
    phase: 'build',
    isRunning: false,
    messages: [
      { id: 'm1', role: 'user', content: 'Hello', timestamp: 1 },
      {
        id: 'm2',
        role: 'assistant',
        content: '',
        toolCalls: [
          {
            id: 'csa1',
            name: 'call_sub_agent',
            arguments: { subAgentType: 'explorer', prompt: 'Task prompt' },
            result: { success: true, output: 'subagent done', durationMs: 10, truncated: false },
          },
        ],
        timestamp: 2,
      },
      {
        id: 'cm1',
        role: 'user',
        content: 'Task prompt',
        subAgentId: 'sub-1',
        subAgentType: 'explorer',
        messageKind: 'auto-prompt',
        timestamp: 3,
      },
      {
        id: 'cm2',
        role: 'assistant',
        content: 'child says hi',
        thinkingContent: 'child thinks',
        subAgentId: 'sub-1',
        subAgentType: 'explorer',
        toolCalls: [
          {
            id: 'ctc1',
            name: 'read_file',
            arguments: { path: 'x.txt' },
            result: { success: true, output: 'file content', durationMs: 5, truncated: false },
          },
        ],
        timestamp: 4,
      },
      {
        id: 'gm1',
        role: 'user',
        content: 'Nested task',
        subAgentId: 'sub-2',
        subAgentType: 'explorer',
        messageKind: 'auto-prompt',
        timestamp: 5,
      },
      {
        id: 'gm2',
        role: 'assistant',
        content: 'grandchild done',
        subAgentId: 'sub-2',
        subAgentType: 'explorer',
        timestamp: 6,
      },
    ],
    criteria: [],
    metadataEntries: {},
    contextState: {
      currentTokens: 100,
      maxTokens: 4096,
      compactionCount: 0,
      dangerZone: false,
      canCompact: true,
      dynamicContextChanged: false,
    },
    currentContextWindowId: 'cw-1',
    todos: [],
    snapshotSeq: 99,
    snapshotAt: Date.now(),
  })

  const emitEvents = async (sessionId: string, events: Array<{ type: string; data: Record<string, unknown> }>) => {
    for (const event of events) {
      mockStore.append(sessionId, event)
      await new Promise<void>((resolve) => setImmediate(resolve))
    }
  }

  const turnFrames = () => {
    const lines = parseLines()
    const responseIndex = lines.findIndex((line) => (line as Record<string, unknown>).id === requestCounter)
    return lines
      .slice(0, responseIndex === -1 ? undefined : responseIndex)
      .filter((line) => line && (line as Record<string, unknown>).method === 'session/update')
      .map((line) => (line as { params: { sessionId: string; update: Record<string, unknown> } }).params)
      .filter((frame) => frame.update.sessionUpdate !== 'available_commands_update')
  }

  beforeEach(async () => {
    mockStore.reset()
    requestCounter = 0
    mockManagersReset()
    ;(globalThis as Record<string, unknown>).readlineHandler = undefined
    ;(globalThis as Record<string, unknown>).readlineCloseHandler = undefined
    writeMock = vi.fn()
    originalWrite = process.stdout.write
    process.stdout.write = writeMock as never
    await startServer()
    handler = (globalThis as Record<string, unknown>).readlineHandler as (line: string) => Promise<void>
    await handler(JSON.stringify({ jsonrpc: '2.0', id: 'acp-init', method: 'initialize' }))
  })

  afterEach(() => {
    process.stdout.write = originalWrite
    vi.clearAllMocks()
  })

  const mockManagersReset = () => {}

  it('announces the child before any frame carrying its sessionId and routes its stream', async () => {
    await sendRequestAndParse('initialize', { clientCapabilities: { subagents: {} } })
    const sessionId = await createSession('proj-1')

    mockOrchestrator.runChatTurn.mockImplementation(async () => {
      await emitEvents(sessionId, subAgentTurnEvents())
    })

    const response = await sendRequestAndParse('session/prompt', { sessionId, content: 'Go' })
    expect(response.error).toBeUndefined()
    expect(response.result).toEqual({ stopReason: 'end_turn' })

    const frames = turnFrames()
    expect(frames).toEqual([
      {
        sessionId,
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'csa1',
          title: 'call_sub_agent',
          kind: 'other',
          status: 'pending',
          rawInput: { subAgentType: 'explorer', prompt: 'Task prompt' },
        },
      },
      {
        sessionId,
        update: {
          sessionUpdate: 'subagent_update',
          sessionId: 'sub-1',
          title: 'Explorer',
          description: SUBAGENT_DESCRIPTION,
          capabilities: { cancel: {} },
          state: { state: 'running' },
          cwd: '/tmp/test',
        },
      },
      {
        sessionId: 'sub-1',
        update: {
          sessionUpdate: 'session_message',
          sessionId: 'sub-1',
          messageId: 'cm1',
          senderSessionId: sessionId,
          recipientSessionId: 'sub-1',
        },
      },
      {
        sessionId: 'sub-1',
        update: {
          sessionUpdate: 'session_message_chunk',
          messageId: 'cm1',
          content: { type: 'text', text: 'Task prompt' },
        },
      },
      {
        sessionId: 'sub-1',
        update: {
          sessionUpdate: 'agent_thought_chunk',
          messageId: 'cm2',
          content: { type: 'text', text: 'child thinks' },
        },
      },
      {
        sessionId: 'sub-1',
        update: {
          sessionUpdate: 'agent_message_chunk',
          messageId: 'cm2',
          content: { type: 'text', text: 'child says hi' },
        },
      },
      {
        sessionId: 'sub-1',
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'ctc1',
          title: 'read_file x.txt',
          kind: 'read',
          status: 'pending',
          rawInput: { path: 'x.txt' },
          locations: [{ path: 'x.txt' }],
        },
      },
      {
        sessionId: 'sub-1',
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'ctc1',
          status: 'completed',
          content: [{ type: 'content', content: { type: 'text', text: 'file content' } }],
          rawOutput: { success: true, output: 'file content' },
        },
      },
      {
        sessionId,
        update: {
          sessionUpdate: 'subagent_update',
          sessionId: 'sub-1',
          state: { state: 'idle', stopReason: 'end_turn' },
        },
      },
      {
        sessionId,
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'csa1',
          status: 'completed',
          content: [{ type: 'content', content: { type: 'text', text: 'subagent done' } }],
          rawOutput: { success: true, output: 'subagent done' },
        },
      },
    ])

    const announcements = frames.filter(
      (frame) =>
        frame.update.sessionUpdate === 'subagent_update' &&
        (frame.update.state as { state?: string } | undefined)?.state === 'running',
    )
    expect(announcements).toHaveLength(1)
    const firstChildIndex = frames.findIndex((frame) => frame.sessionId === 'sub-1')
    const announcementIndex = frames.findIndex(
      (frame) => frame.update.sessionUpdate === 'subagent_update' && frame.sessionId === sessionId,
    )
    expect(announcementIndex).toBeLessThan(firstChildIndex)
  })

  it('drops sub-agent-internal events when the capability is absent', async () => {
    const sessionId = await createSession('proj-1')

    mockOrchestrator.runChatTurn.mockImplementation(async () => {
      await emitEvents(sessionId, subAgentTurnEvents())
    })

    const response = await sendRequestAndParse('session/prompt', { sessionId, content: 'Go' })
    expect(response.result).toEqual({ stopReason: 'end_turn' })

    const frames = turnFrames()
    expect(frames).toEqual([
      {
        sessionId,
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'csa1',
          title: 'call_sub_agent',
          kind: 'other',
          status: 'pending',
          rawInput: { subAgentType: 'explorer', prompt: 'Task prompt' },
        },
      },
      {
        sessionId,
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'csa1',
          status: 'completed',
          content: [{ type: 'content', content: { type: 'text', text: 'subagent done' } }],
          rawOutput: { success: true, output: 'subagent done' },
        },
      },
    ])
    expect(frames.some((frame) => frame.sessionId === 'sub-1')).toBe(false)
    expect(frames.some((frame) => frame.update.sessionUpdate === 'subagent_update')).toBe(false)
  })

  it('reports idle + error when the sub-agent tool call fails', async () => {
    await sendRequestAndParse('initialize', { clientCapabilities: { subagents: {} } })
    const sessionId = await createSession('proj-1')

    mockOrchestrator.runChatTurn.mockImplementation(async () => {
      await emitEvents(sessionId, [
        {
          type: 'tool.call',
          data: {
            messageId: 'pm1',
            toolCall: { id: 'csa1', name: 'call_sub_agent', arguments: { subAgentType: 'explorer' } },
          },
        },
        {
          type: 'message.start',
          data: {
            messageId: 'cm1',
            role: 'user',
            content: 'Task prompt',
            subAgentId: 'sub-1',
            subAgentType: 'explorer',
            messageKind: 'auto-prompt',
          },
        },
        {
          type: 'tool.result',
          data: { messageId: 'pm1', toolCallId: 'csa1', result: { success: false, error: 'boom' } },
        },
      ])
    })

    const response = await sendRequestAndParse('session/prompt', { sessionId, content: 'Go' })
    expect(response.result).toEqual({ stopReason: 'end_turn' })

    const frames = turnFrames()
    expect(
      frames.find(
        (frame) =>
          frame.update.sessionUpdate === 'subagent_update' &&
          frame.update.sessionId === 'sub-1' &&
          (frame.update.state as { state?: string } | undefined)?.state === 'idle',
      ),
    ).toEqual({
      sessionId,
      update: {
        sessionUpdate: 'subagent_update',
        sessionId: 'sub-1',
        state: { state: 'idle', stopReason: 'error' },
      },
    })
  })

  it('reports idle + unknown for a child left running at turn end', async () => {
    await sendRequestAndParse('initialize', { clientCapabilities: { subagents: {} } })
    const sessionId = await createSession('proj-1')

    mockOrchestrator.runChatTurn.mockImplementation(async () => {
      await emitEvents(sessionId, [
        {
          type: 'tool.call',
          data: {
            messageId: 'pm1',
            toolCall: { id: 'csa1', name: 'call_sub_agent', arguments: { subAgentType: 'explorer' } },
          },
        },
        {
          type: 'message.start',
          data: {
            messageId: 'cm1',
            role: 'user',
            content: 'Task prompt',
            subAgentId: 'sub-1',
            subAgentType: 'explorer',
            messageKind: 'auto-prompt',
          },
        },
      ])
    })

    const response = await sendRequestAndParse('session/prompt', { sessionId, content: 'Go' })
    expect(response.result).toEqual({ stopReason: 'end_turn' })

    const frames = turnFrames()
    const finalState = frames
      .filter((frame) => frame.update.sessionUpdate === 'subagent_update' && frame.update.sessionId === 'sub-1')
      .at(-1)
    expect(finalState).toEqual({
      sessionId,
      update: {
        sessionUpdate: 'subagent_update',
        sessionId: 'sub-1',
        state: { state: 'idle', stopReason: 'unknown' },
      },
    })
  })

  it('cancels only the sub-agent — the parent turn continues to completion', async () => {
    await sendRequestAndParse('initialize', { clientCapabilities: { subagents: {} } })
    const sessionId = await createSession('proj-1')

    let releaseTurn: (() => void) | undefined
    mockOrchestrator.runChatTurn.mockImplementation(async (options: unknown) => {
      mockStore.append(sessionId, {
        type: 'message.start',
        data: {
          messageId: 'cm1',
          role: 'user',
          content: 'Task prompt',
          subAgentId: 'sub-1',
          subAgentType: 'explorer',
          messageKind: 'auto-prompt',
        },
      })
      await new Promise<void>((resolve) => {
        releaseTurn = resolve
        const signal = (options as { signal?: AbortSignal }).signal
        if (!signal || signal.aborted) {
          resolve()
          return
        }
        signal.addEventListener('abort', () => resolve(), { once: true })
      })
      mockStore.append(sessionId, {
        type: 'tool.result',
        data: { messageId: 'pm1', toolCallId: 'csa1', result: { success: true, output: 'subagent done' } },
      })
    })

    const promptId = ++requestCounter
    const promptPromise = (handler as (line: string) => Promise<void>)(
      JSON.stringify({
        jsonrpc: '2.0',
        id: promptId,
        method: 'session/prompt',
        params: { sessionId, content: 'Go' },
      }),
    )

    await waitForLine(
      (line) =>
        line.method === 'session/update' &&
        (line as { params: { update: Record<string, unknown> } }).params.update.sessionUpdate === 'subagent_update',
    )

    const cancelResponse = await sendRequestAndParse('session/cancel', { sessionId: 'sub-1' })
    expect(cancelResponse.error).toBeUndefined()
    expect(cancelResponse.result).toEqual({ success: true })

    await waitForLine(
      (line) =>
        line.method === 'session/update' &&
        (line as { params: { update: Record<string, unknown> } }).params.update.sessionUpdate === 'subagent_update' &&
        (
          (line as { params: { update: Record<string, unknown> } }).params.update.state as
            { state?: string } | undefined
        )?.state === 'idle',
    )

    releaseTurn?.()
    await promptPromise

    const promptResponse = parseLines().find((line) => (line as Record<string, unknown>).id === promptId) as Record<
      string,
      unknown
    >
    expect(promptResponse.result).toEqual({ stopReason: 'end_turn' })

    const childStateFrames = parseLines()
      .filter(
        (line) =>
          line &&
          line.method === 'session/update' &&
          (line as { params: { update: Record<string, unknown> } }).params.update.sessionUpdate === 'subagent_update' &&
          (line as { params: { update: Record<string, unknown> } }).params.update.sessionId === 'sub-1' &&
          (
            (line as { params: { update: Record<string, unknown> } }).params.update.state as
              { state?: string } | undefined
          )?.state === 'idle',
      )
      .map((line) => (line as { params: { update: Record<string, unknown> } }).params.update.state as { state: string })
    // Exactly one terminal state for the child — the cancellation; the parent
    // tool result must not settle it a second time
    expect(childStateFrames).toEqual([{ state: 'idle', stopReason: 'cancelled' }])
  })

  it('rejects session-scoped methods with -32602 on child session ids', async () => {
    await sendRequestAndParse('initialize', { clientCapabilities: { subagents: {} } })
    const sessionId = await createSession('proj-1')

    mockOrchestrator.runChatTurn.mockImplementation(async () => {
      mockStore.append(sessionId, {
        type: 'message.start',
        data: {
          messageId: 'cm1',
          role: 'user',
          content: 'Task prompt',
          subAgentId: 'sub-1',
          subAgentType: 'explorer',
          messageKind: 'auto-prompt',
        },
      })
    })
    await sendRequestAndParse('session/prompt', { sessionId, content: 'Go' })

    const expectedError = {
      code: -32602,
      message: 'Invalid parameters',
      data: 'Sub-agent sessions do not support this method',
    }

    const methods: Array<[string, Record<string, unknown>]> = [
      ['session/prompt', { sessionId: 'sub-1', content: 'more work' }],
      ['session/load', { sessionId: 'sub-1' }],
      ['session/resume', { sessionId: 'sub-1' }],
      ['session/set_mode', { sessionId: 'sub-1', modeId: 'builder' }],
      ['session/set_config_option', { sessionId: 'sub-1', configId: 'mode', value: 'builder' }],
      ['session/set_title', { sessionId: 'sub-1', title: 'Renamed' }],
      ['_session/rename', { sessionId: 'sub-1', title: 'Renamed' }],
      ['session/close', { sessionId: 'sub-1' }],
      ['session/delete', { sessionId: 'sub-1' }],
    ]
    for (const [method, params] of methods) {
      const response = await sendRequestAndParse(method, params)
      expect(response.error, method).toEqual(expectedError)
      expect(response.result, method).toBeUndefined()
    }
  })

  it('session/list never returns child sessions', async () => {
    await sendRequestAndParse('initialize', { clientCapabilities: { subagents: {} } })
    const sessionId = await createSession('proj-1')

    mockOrchestrator.runChatTurn.mockImplementation(async () => {
      mockStore.append(sessionId, {
        type: 'message.start',
        data: {
          messageId: 'cm1',
          role: 'user',
          content: 'Task prompt',
          subAgentId: 'sub-1',
          subAgentType: 'explorer',
          messageKind: 'auto-prompt',
        },
      })
    })
    await sendRequestAndParse('session/prompt', { sessionId, content: 'Go' })

    const response = await sendRequestAndParse('session/list')
    const sessions = (response.result as { sessions: Array<{ sessionId: string }> }).sessions
    expect(sessions.some((session) => session.sessionId === 'sub-1')).toBe(false)
  })

  it('replays child history under child session ids on session/load', async () => {
    await sendRequestAndParse('initialize', { clientCapabilities: { subagents: {} } })
    const sessionId = await createSession('proj-1')

    mockStore.append(sessionId, { type: 'turn.snapshot', data: subAgentSnapshot() })
    mockStore.append(sessionId, {
      type: 'message.start',
      data: {
        messageId: 'nm1',
        role: 'user',
        content: 'Fresh task',
        subAgentId: 'sub-3',
        subAgentType: 'explorer',
        messageKind: 'auto-prompt',
      },
    })
    mockStore.append(sessionId, {
      type: 'message.delta',
      data: { messageId: 'nm1', content: 'fresh child text', subAgentType: 'explorer' },
    })

    const response = await sendRequestAndParse('session/load', { sessionId })
    expect(response.error).toBeUndefined()

    const frames = turnFrames()
    const updateName = (frame: Record<string, unknown>) => (frame.update as { sessionUpdate: string }).sessionUpdate

    const announcementOrder = frames
      .filter(
        (frame) =>
          updateName(frame) === 'subagent_update' && (frame.update as Record<string, unknown>).state === undefined,
      )
      .map((frame) => (frame.update as { sessionId: string }).sessionId)
    expect(announcementOrder).toEqual(['sub-1', 'sub-2'])

    const firstAnnouncement = frames.find((frame) => updateName(frame) === 'subagent_update')
    expect(firstAnnouncement?.update).toMatchObject({
      sessionId: 'sub-1',
      title: 'Explorer',
      description: SUBAGENT_DESCRIPTION,
      capabilities: { cancel: {} },
    })

    const childMessageFrames = frames.filter(
      (frame) => frame.sessionId === 'sub-1' && updateName(frame) === 'session_message',
    )
    expect(childMessageFrames).toHaveLength(1)
    expect(childMessageFrames[0]?.update).toMatchObject({
      messageId: 'cm1',
      senderSessionId: sessionId,
      content: [{ type: 'text', text: 'Task prompt' }],
    })

    const childUpdates = frames.filter((frame) => frame.sessionId === 'sub-1').map((frame) => updateName(frame))
    expect(childUpdates).toEqual([
      'session_message',
      'agent_thought_chunk',
      'tool_call',
      'tool_call_update',
      'agent_message_chunk',
    ])

    const grandchildUpdates = frames.filter((frame) => frame.sessionId === 'sub-2').map((frame) => updateName(frame))
    expect(grandchildUpdates).toEqual(['session_message', 'agent_message_chunk'])

    const userChunk = frames.find((frame) => updateName(frame) === 'user_message_chunk')
    expect((userChunk?.update as { content: { text: string } }).content.text).toBe('Hello')
    const parentToolCall = frames.find((frame) => frame.sessionId === sessionId && updateName(frame) === 'tool_call')
    expect((parentToolCall?.update as { toolCallId: string }).toolCallId).toBe('csa1')

    const terminal = frames.find(
      (frame) =>
        updateName(frame) === 'subagent_update' &&
        (frame.update as { state?: { state?: string } }).state?.state === 'idle',
    )
    expect((terminal?.update as { state: { stopReason?: string } }).state.stopReason).toBe('end_turn')

    const liveFrames = frames.filter((frame) => frame.sessionId === 'sub-3').map((frame) => updateName(frame))
    expect(liveFrames).toEqual(['session_message', 'session_message_chunk', 'agent_message_chunk'])
  })

  it('keeps session/load parent-only when the capability is absent', async () => {
    await sendRequestAndParse('initialize', { clientCapabilities: {} })
    const sessionId = await createSession('proj-1')

    mockStore.append(sessionId, { type: 'turn.snapshot', data: subAgentSnapshot() })
    mockStore.append(sessionId, {
      type: 'message.start',
      data: { messageId: 'nm1', role: 'assistant', subAgentId: 'sub-3', subAgentType: 'explorer' },
    })
    mockStore.append(sessionId, {
      type: 'message.delta',
      data: { messageId: 'nm1', content: 'fresh child text', subAgentType: 'explorer' },
    })

    const response = await sendRequestAndParse('session/load', { sessionId })
    expect(response.error).toBeUndefined()

    const frames = turnFrames()
    expect(frames.length).toBeGreaterThan(0)
    expect(frames.every((frame) => frame.sessionId === sessionId)).toBe(true)
    expect(frames.some((frame) => (frame.update as Record<string, unknown>).sessionUpdate === 'subagent_update')).toBe(
      false,
    )

    const parentUpdates = frames.map((frame) => (frame.update as { sessionUpdate: string }).sessionUpdate)
    expect(parentUpdates).toContain('user_message_chunk')
    expect(parentUpdates).toContain('tool_call')
  })
})
