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

const shared = vi.hoisted(() => ({
  providers: [] as Array<{ id: string; name: string; backend: string; models: string[] }>,
  concreteModels: {} as Record<string, string>,
  globalClient: {
    getBackend: () => 'vllm',
    getModel: () => 'global-model',
    getReasoningEffort: () => undefined,
  },
  globalClientCalls: 0,
  createClientCalls: [] as Array<[string, string, string | undefined]>,
}))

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
    getLLMClient: () => {
      shared.globalClientCalls += 1
      return shared.globalClient
    },
    getActiveProvider: () => shared.providers.find((p) => p.id === 'p-active'),
    getDefaultModelSelection: () => undefined,
    getCurrentModel: () => undefined,
    getProviders: () => shared.providers,
    resolveModel: (providerId: string, model?: string): string | undefined => {
      const provider = shared.providers.find((p) => p.id === providerId)
      if (provider === undefined) return undefined
      if (model !== undefined) return provider.models.includes(model) ? model : undefined
      return provider.models[0]
    },
    createClient: (providerId: string, model: string, reasoningEffort?: string) => {
      shared.createClientCalls.push([providerId, model, reasoningEffort])
      const provider = shared.providers.find((p) => p.id === providerId)
      if (provider === undefined) return undefined
      const concrete = shared.concreteModels[model] ?? model
      return {
        getBackend: () => provider.backend,
        getModel: () => concrete,
        getReasoningEffort: () => reasoningEffort,
      }
    },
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
    sessions = new Map<
      string,
      { id: string; mode: string; providerId: string | null; providerModel: string | null; isRunning: boolean }
    >()
    setRunningCalls: Array<[string, boolean]> = []
    setSessionProviderCalls: Array<[string, string | null, string | null, boolean | undefined, string | undefined]> = []
    setSessionProviderActiveCalls: Array<[string, boolean]> = []
    static instances: MockSessionManager[] = []
    emptyDrain = false
    constructor(_providerManager: unknown) {
      MockSessionManager.instances.push(this)
    }
    getProject(projectId: string) {
      return { id: projectId, workdir: '/tmp/test' }
    }
    getProjectWorkdir() {
      return '/tmp/test'
    }
    resolveEffectiveProviderModel(sessionId: string) {
      const session = this.sessions.get(sessionId)
      if (session !== undefined && session.providerId !== null && session.providerModel !== null) {
        return { providerId: session.providerId, model: session.providerModel }
      }
      return { providerId: null, model: null }
    }
    createSession(projectId: string, title?: string, providerId?: string | null, providerModel?: string | null) {
      const session = {
        id: `session-${Math.floor(Math.random() * 1e9).toString(36)}`,
        mode: 'builder',
        projectId,
        workdir: '/tmp/test',
        title: title ?? 'New Session',
        providerId: providerId ?? null,
        providerModel: providerModel ?? null,
        isRunning: false,
      }
      this.sessions.set(session.id, session)
      return session
    }
    getSession(sessionId: string) {
      return this.sessions.get(sessionId)
    }
    setRunning(sessionId: string, isRunning: boolean) {
      this.setRunningCalls.push([sessionId, isRunning])
      const session = this.sessions.get(sessionId)
      if (session) session.isRunning = isRunning
    }
    setMode(sessionId: string, modeId: string) {
      const session = this.sessions.get(sessionId)
      if (session) session.mode = modeId
      return session
    }
    setSessionProvider(
      sessionId: string,
      providerId: string | null,
      providerModel: string | null,
      manual?: boolean,
      reasoningEffort?: string | null,
    ) {
      this.setSessionProviderCalls.push([sessionId, providerId, providerModel, manual, reasoningEffort ?? undefined])
      const session = this.sessions.get(sessionId)
      if (session) {
        session.providerId = providerId
        session.providerModel = providerModel
      }
      return session
    }
    setSessionProviderActive(sessionId: string, isActive: boolean) {
      this.setSessionProviderActiveCalls.push([sessionId, isActive])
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
      if (this.emptyDrain) return []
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
  ;(globalThis as Record<string, unknown>).MockSessionManager = MockSessionManager
  return { SessionManager: MockSessionManager }
})

type MockManagerLike = {
  setSessionProviderCalls: Array<[string, string | null, string | null, boolean | undefined, string | undefined]>
  setSessionProviderActiveCalls: Array<[string, boolean]>
  getSession(
    sessionId: string,
  ):
    | { id: string; mode: string; providerId: string | null; providerModel: string | null; isRunning: boolean }
    | undefined
}
const mockManagers = () =>
  ((globalThis as Record<string, unknown>).MockSessionManager as unknown as { instances: MockManagerLike[] }).instances

describe('ACP server session/prompt session-scoped LLM client', () => {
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

  beforeEach(async () => {
    mockStore.reset()
    shared.providers = []
    shared.concreteModels = {}
    shared.globalClientCalls = 0
    shared.createClientCalls = []
    requestCounter = 0
    mockManagers().length = 0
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

  it('resolves the session-scoped LLM client and stats identity for a session provider/model pick', async () => {
    shared.providers = [{ id: 'p1', name: 'P1', backend: 'vllm', models: ['m1', 'm2'] }]
    shared.concreteModels = { m2: 'm2-full' }

    let turnOptions: Record<string, unknown> | undefined
    mockOrchestrator.runChatTurn.mockImplementation(async (options: unknown) => {
      turnOptions = options as Record<string, unknown>
      const sessionId = turnOptions.sessionId as string
      mockStore.append(sessionId, { type: 'message.start', data: { messageId: 'm1', role: 'assistant' } })
      mockStore.append(sessionId, { type: 'message.done', data: { messageId: 'm1' } })
    })

    const newResponse = await sendRequestAndParse('session/new', {
      projectId: 'proj-1',
      providerId: 'p1',
      model: 'm2',
    })
    expect(newResponse.error).toBeUndefined()
    const sessionId = (newResponse.result as { sessionId: string }).sessionId

    const response = await sendRequestAndParse('session/prompt', { sessionId, content: 'Hello' })
    expect(response.error).toBeUndefined()
    expect(response.result).toEqual({ stopReason: 'end_turn' })

    // The session pick must create a session-scoped client, not use the global one
    expect(shared.createClientCalls).toEqual([['p1', 'm2', undefined]])
    expect(shared.globalClientCalls).toBe(0)
    const llmClient = turnOptions?.llmClient as { getModel(): string } | undefined
    expect(llmClient?.getModel()).toBe('m2-full')

    // The resolved concrete model is written back onto the session pick
    const manager = mockManagers().at(-1)
    expect(manager?.setSessionProviderCalls).toContainEqual([sessionId, 'p1', 'm2-full', undefined, undefined])
    expect(manager?.getSession(sessionId)?.providerModel).toBe('m2-full')

    // The stats identity comes from the session provider, not the global default
    expect(turnOptions?.statsIdentity).toEqual({
      providerId: 'p1',
      providerName: 'P1',
      backend: 'vllm',
      model: 'm2-full',
    })
  })

  it('falls back to the global client when the session references a missing provider', async () => {
    shared.providers = [{ id: 'p1', name: 'P1', backend: 'vllm', models: ['m1'] }]

    let turnOptions: Record<string, unknown> | undefined
    mockOrchestrator.runChatTurn.mockImplementation(async (options: unknown) => {
      turnOptions = options as Record<string, unknown>
      const sessionId = turnOptions.sessionId as string
      mockStore.append(sessionId, { type: 'message.start', data: { messageId: 'm1', role: 'assistant' } })
      mockStore.append(sessionId, { type: 'message.done', data: { messageId: 'm1' } })
    })

    const newResponse = await sendRequestAndParse('session/new', {
      projectId: 'proj-1',
      providerId: 'p-gone',
      model: 'm9',
    })
    expect(newResponse.error).toBeUndefined()
    const sessionId = (newResponse.result as { sessionId: string }).sessionId

    const response = await sendRequestAndParse('session/prompt', { sessionId, content: 'Hello' })
    expect(response.error).toBeUndefined()
    expect(response.result).toEqual({ stopReason: 'end_turn' })

    expect(shared.createClientCalls).toEqual([])
    expect(turnOptions?.llmClient).toBe(shared.globalClient)

    // The sticky pick referencing the missing provider is cleared and re-activated
    const manager = mockManagers().at(-1)
    expect(manager?.setSessionProviderCalls).toContainEqual([sessionId, null, null, false, undefined])
    expect(manager?.setSessionProviderActiveCalls).toContainEqual([sessionId, true])

    expect(turnOptions?.statsIdentity).toEqual({
      providerId: 'provider:global-model',
      providerName: 'Unknown Provider',
      backend: 'vllm',
      model: 'global-model',
    })
  })

  it('uses the global client when the session has no provider/model pick', async () => {
    shared.providers = [{ id: 'p1', name: 'P1', backend: 'vllm', models: ['m1'] }]

    let turnOptions: Record<string, unknown> | undefined
    mockOrchestrator.runChatTurn.mockImplementation(async (options: unknown) => {
      turnOptions = options as Record<string, unknown>
      const sessionId = turnOptions.sessionId as string
      mockStore.append(sessionId, { type: 'message.start', data: { messageId: 'm1', role: 'assistant' } })
      mockStore.append(sessionId, { type: 'message.done', data: { messageId: 'm1' } })
    })

    const newResponse = await sendRequestAndParse('session/new', { projectId: 'proj-1' })
    expect(newResponse.error).toBeUndefined()
    const sessionId = (newResponse.result as { sessionId: string }).sessionId

    const response = await sendRequestAndParse('session/prompt', { sessionId, content: 'Hello' })
    expect(response.error).toBeUndefined()
    expect(response.result).toEqual({ stopReason: 'end_turn' })

    expect(shared.createClientCalls).toEqual([])
    expect(turnOptions?.llmClient).toBe(shared.globalClient)
  })
})
