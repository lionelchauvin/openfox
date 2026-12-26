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

const mockDeleteSession = vi.hoisted(() => vi.fn())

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
    deleteSession(sessionId: string) {
      mockDeleteSession(sessionId)
    }
    renameSession() {}
  }
  return { SessionManager: MockSessionManager }
})

describe('ACP server session/close', () => {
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

  it('advertises the close capability in the initialize response', async () => {
    const response = await sendRequestAndParse('initialize')
    expect(response.error).toBeUndefined()
    const capabilities = (response.result as { agentCapabilities: { sessionCapabilities: Record<string, unknown> } })
      .agentCapabilities
    expect(capabilities.sessionCapabilities.list).toEqual({})
    expect(capabilities.sessionCapabilities.close).toEqual({})
  })

  it('closes an active session, returns an empty result, and does not delete it', async () => {
    const sessionId = await createSession('proj-1')

    const response = await sendRequestAndParse('session/close', { sessionId })
    expect(response.error).toBeUndefined()
    expect(response.result).toEqual({})
    expect(mockDeleteSession).not.toHaveBeenCalled()
  })

  it('is idempotent when the session does not exist or was already closed', async () => {
    const first = await sendRequestAndParse('session/close', { sessionId: 'ghost' })
    expect(first.error).toBeUndefined()
    expect(first.result).toEqual({})

    const second = await sendRequestAndParse('session/close', { sessionId: 'ghost' })
    expect(second.error).toBeUndefined()
    expect(second.result).toEqual({})
    expect(mockDeleteSession).not.toHaveBeenCalled()
  })

  it('returns -32602 when sessionId is missing or not a string', async () => {
    const noParams = await sendRequestAndParse('session/close')
    expect(noParams.error).toBeDefined()
    expect((noParams.error as { code: number }).code).toBe(-32602)

    const numeric = await sendRequestAndParse('session/close', { sessionId: 123 })
    expect(numeric.error).toBeDefined()
    expect((numeric.error as { code: number }).code).toBe(-32602)

    const nullish = await sendRequestAndParse('session/close', { sessionId: null })
    expect(nullish.error).toBeDefined()
    expect((nullish.error as { code: number }).code).toBe(-32602)

    expect(mockDeleteSession).not.toHaveBeenCalled()
    expect(mockChatHandler.stopSessionExecution).not.toHaveBeenCalled()
  })

  it('aborts an in-flight turn, frees the active session, and does not delete it', async () => {
    const sessionId = await createSession('proj-1')

    let capturedSignal: AbortSignal | undefined
    mockOrchestrator.runChatTurn.mockImplementation(async (options: unknown) => {
      const signal = (options as { signal?: AbortSignal }).signal
      capturedSignal = signal
      if (!signal || signal.aborted) return
      await new Promise<void>((resolve) => {
        signal.addEventListener('abort', () => resolve(), { once: true })
      })
    })

    const promptId = ++requestCounter
    const promptPromise = (handler as (line: string) => Promise<void>)(
      JSON.stringify({
        jsonrpc: '2.0',
        id: promptId,
        method: 'session/prompt',
        params: { sessionId, content: 'Long task' },
      }),
    )
    await new Promise((resolve) => setTimeout(resolve, 10))

    const closeResponse = await sendRequestAndParse('session/close', { sessionId })
    expect(closeResponse.error).toBeUndefined()
    expect(closeResponse.result).toEqual({})
    expect(mockDeleteSession).not.toHaveBeenCalled()
    expect(mockChatHandler.stopSessionExecution).toHaveBeenCalledWith(sessionId, expect.anything())

    // The in-flight turn's abort signal must be aborted
    expect(capturedSignal?.aborted).toBe(true)

    await promptPromise
    const promptResponse = parseLines().find((line) => (line as Record<string, unknown>).id === promptId) as Record<
      string,
      unknown
    >
    expect(promptResponse.result).toEqual({ stopReason: 'cancelled' })

    // The session is no longer in the active-session registry — a follow-up
    // cancel must fail with "Resource not found" rather than succeeding
    const cancelResponse = await sendRequestAndParse('session/cancel', { sessionId })
    expect(cancelResponse.error).toBeDefined()
    expect((cancelResponse.error as { code: number }).code).toBe(-32002)
  })
})
