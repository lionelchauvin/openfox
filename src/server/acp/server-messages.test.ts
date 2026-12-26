// @vitest-environment node
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { createAcpServer } from './server.js'
import type { Config } from '../../shared/types.js'
import type { StoredEvent } from '../events/types.js'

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
  runChatTurn: vi.fn(() => Promise.resolve()),
}))

const managerState = vi.hoisted(() => ({ manager: null as unknown }))

vi.mock('../events/store.js', () => ({
  getEventStore: () => mockStore,
  initEventStore: () => mockStore,
}))

vi.mock('../chat/orchestrator.js', () => mockOrchestrator)

vi.mock('node:readline', () => ({
  createInterface: vi.fn(() => ({
    on: vi.fn((event: string, handler: (line: string) => void) => {
      if (event === 'line') {
        ;(globalThis as Record<string, unknown>).readlineHandler = handler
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
    queueMessageCalls: unknown[][] = []
    constructor(_providerManager: unknown) {
      managerState.manager = this
    }
    getProject(projectId: string) {
      return { id: projectId, workdir: '/tmp/test' }
    }
    getProjectWorkdir() {
      return '/tmp/test'
    }
    resolveEffectiveProviderModel() {
      return { providerId: null, model: null }
    }
    getSession(sessionId: string) {
      return { id: sessionId, isRunning: false }
    }
    setRunning() {}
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
      return session
    }
    queueMessage(...args: unknown[]) {
      this.queueMessageCalls.push(args)
    }
    addMessage(sessionId: string, message: { role: string; content: string }) {
      const init = (mockStore
        .getEvents(sessionId)
        .find((event: unknown) => (event as { type?: string }).type === 'session.initialized') ?? undefined) as
        { data: Record<string, unknown> } | undefined
      const contextWindowId = init?.data['contextWindowId'] as string | undefined
      const messageId = crypto.randomUUID()
      mockStore.append(sessionId, {
        type: 'message.start',
        data: {
          messageId,
          role: 'user',
          content: message.content,
          ...(contextWindowId !== undefined && { contextWindowId }),
        },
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

function snapshotEvents(sessionId: string): StoredEvent[] {
  const contextState = {
    currentTokens: 0,
    maxTokens: 4096,
    compactionCount: 0,
    dangerZone: false,
    canCompact: true,
    dynamicContextChanged: false,
  }
  return [
    {
      seq: 1,
      timestamp: 1000,
      sessionId,
      type: 'session.initialized',
      data: { projectId: 'proj-1', workdir: '/tmp/test', contextWindowId: 'w1' },
    },
    { seq: 119, timestamp: 5000, sessionId, type: 'context.state', data: contextState },
    {
      seq: 122,
      timestamp: 6000,
      sessionId,
      type: 'turn.snapshot',
      data: {
        mode: 'plan',
        phase: 'plan',
        isRunning: false,
        messages: [
          { id: 'b2130b4a', role: 'user', content: 'Hello, please introduce yourself.', timestamp: 2000 },
          {
            id: '345f941c',
            role: 'user',
            content: '<system-reminder>Plan mode</system-reminder>',
            timestamp: 2500,
            isSystemGenerated: true,
          },
          {
            id: 'c5c754e8',
            role: 'assistant',
            content: 'Plan mode is active. Tell me what you would like to work on.',
            timestamp: 3000,
          },
        ],
        criteria: [],
        metadataEntries: {},
        contextState,
        currentContextWindowId: 'w1',
        todos: [],
        snapshotSeq: 122,
        snapshotAt: 6000,
      },
    },
    { seq: 123, timestamp: 6100, sessionId, type: 'running.changed', data: { isRunning: false } },
  ]
}

describe('ACP server session/messages', () => {
  let handler: ((line: string) => Promise<void>) | undefined
  let writeMock: ReturnType<typeof vi.fn>
  let originalWrite: typeof process.stdout.write
  let requestCounter = 0

  const sendRequest = async (method: string, params?: unknown) => {
    const response = await (handler as (line: string) => Promise<void>)(
      JSON.stringify({ jsonrpc: '2.0', id: ++requestCounter, method, params }),
    ).then(() => {
      const calls = (writeMock as ReturnType<typeof vi.fn>).mock.calls as Array<[string]>
      const last = calls.at(-1)?.[0]
      return JSON.parse(last as string)
    })
    return response
  }

  const createSession = async (projectId: string) => {
    const response = await sendRequest('session/new', { projectId })
    expect(response.error).toBeUndefined()
    return (response.result as { sessionId: string }).sessionId
  }

  beforeEach(async () => {
    mockStore.reset()
    requestCounter = 0
    ;(globalThis as Record<string, unknown>).readlineHandler = undefined
    writeMock = vi.fn()
    originalWrite = process.stdout.write
    process.stdout.write = writeMock as never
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
    } as Config)
    handler = (globalThis as Record<string, unknown>).readlineHandler as (line: string) => Promise<void>
    await handler(JSON.stringify({ jsonrpc: '2.0', id: 'acp-init', method: 'initialize' }))
  })

  afterEach(() => {
    process.stdout.write = originalWrite
    vi.clearAllMocks()
  })

  it('returns messages from the turn.snapshot after compaction deleted raw events', async () => {
    const sessionId = await createSession('proj-1')
    mockStore.sessionEvents[sessionId] = snapshotEvents(sessionId)

    const response = await sendRequest('_session/messages', { sessionId, limit: 10 })
    expect(response.error).toBeUndefined()
    expect(response.result).toEqual({
      messages: [
        { id: 'b2130b4a', role: 'user', content: 'Hello, please introduce yourself.', timestamp: 2000 },
        {
          id: 'c5c754e8',
          role: 'assistant',
          content: 'Plan mode is active. Tell me what you would like to work on.',
          timestamp: 3000,
        },
      ],
    })
  })

  it('applies limit and offset pagination', async () => {
    const sessionId = await createSession('proj-1')
    mockStore.sessionEvents[sessionId] = snapshotEvents(sessionId)

    const response = await sendRequest('_session/messages', { sessionId, limit: 1, offset: 1 })
    expect(response.result).toEqual({
      messages: [
        {
          id: 'c5c754e8',
          role: 'assistant',
          content: 'Plan mode is active. Tell me what you would like to work on.',
          timestamp: 3000,
        },
      ],
    })
  })

  it('returns an error when the session is unknown', async () => {
    const response = await sendRequest('_session/messages', { sessionId: 'unknown' })
    expect(response.error).toEqual({ code: -32002, message: 'Resource not found', data: { sessionId: 'unknown' } })
  })
})

describe('ACP server session/prompt', () => {
  let handler: ((line: string) => Promise<void>) | undefined
  let writeMock: ReturnType<typeof vi.fn>
  let originalWrite: typeof process.stdout.write
  let requestCounter = 0

  const sendRequest = async (method: string, params?: unknown) => {
    return await (handler as (line: string) => Promise<void>)(
      JSON.stringify({ jsonrpc: '2.0', id: ++requestCounter, method, params }),
    ).then(() => {
      const calls = (writeMock as ReturnType<typeof vi.fn>).mock.calls as Array<[string]>
      const last = calls.at(-1)?.[0]
      return JSON.parse(last as string)
    })
  }

  const createSession = async (projectId: string) => {
    const response = await sendRequest('session/new', { projectId })
    expect(response.error).toBeUndefined()
    return (response.result as { sessionId: string }).sessionId
  }

  beforeEach(async () => {
    mockStore.reset()
    requestCounter = 0
    ;(globalThis as Record<string, unknown>).readlineHandler = undefined
    writeMock = vi.fn()
    originalWrite = process.stdout.write
    process.stdout.write = writeMock as never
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
    } as Config)
    handler = (globalThis as Record<string, unknown>).readlineHandler as (line: string) => Promise<void>
    await handler(JSON.stringify({ jsonrpc: '2.0', id: 'acp-init', method: 'initialize' }))
  })

  afterEach(() => {
    process.stdout.write = originalWrite
    vi.clearAllMocks()
  })

  it('responds end_turn when the turn completes', async () => {
    const sessionId = await createSession('proj-1')
    mockStore.sessionEvents[sessionId] = snapshotEvents(sessionId)

    const response = await sendRequest('session/prompt', {
      sessionId,
      content: 'Hello, please introduce yourself and tell me what you can do.',
    })
    expect(response.error).toBeUndefined()
    expect(response.result).toEqual({ stopReason: 'end_turn' })
  })

  it('queues the message and persists it to the event store', async () => {
    const sessionId = await createSession('proj-1')
    mockStore.sessionEvents[sessionId] = snapshotEvents(sessionId)

    const response = await sendRequest('session/prompt', { sessionId, content: 'Hello' })

    expect(response.result).toEqual({ stopReason: 'end_turn' })
    const storedUserMessages = (mockStore.getEvents(sessionId) as StoredEvent[]).filter(
      (event) => event.type === 'message.start' && (event.data as { role?: string }).role === 'user',
    )
    expect(storedUserMessages.at(-1)).toMatchObject({ type: 'message.start', data: { role: 'user', content: 'Hello' } })
    expect((managerState.manager as unknown as { queueMessageCalls: unknown[][] }).queueMessageCalls).toEqual([])
    expect((mockOrchestrator as { runChatTurn: ReturnType<typeof vi.fn> }).runChatTurn).toHaveBeenCalledTimes(1)
  })

  it('responds end_turn when there is no assistant message', async () => {
    const sessionId = await createSession('proj-1')
    mockStore.sessionEvents[sessionId] = [
      { seq: 1, timestamp: 1000, sessionId, type: 'session.initialized', data: {} },
      {
        seq: 2,
        timestamp: 2000,
        sessionId,
        type: 'message.start',
        data: { messageId: 'u1', role: 'user', content: 'Hello' },
      },
    ]

    const response = await sendRequest('session/prompt', { sessionId, content: 'Hello again' })
    expect(response.result).toEqual({ stopReason: 'end_turn' })
  })
})
