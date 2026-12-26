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
    sessionUpdatedAt?: string
    renameCalls: Array<[string, string]> = []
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
      if (isRunning === undefined) return undefined
      return {
        id: sessionId,
        isRunning,
        ...(this.sessionUpdatedAt !== undefined ? { updatedAt: this.sessionUpdatedAt } : {}),
      }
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
      const drained = this.queueMessageCalls.map((args) => ({ content: args[2] }))
      this.queueMessageCalls = []
      return drained
    }
    clearMessageQueue() {}
    listSessions() {
      return []
    }
    deleteSession() {}
    renameSession(sessionId: string, title: string) {
      this.renameCalls.push([sessionId, title])
      return this.getSession(sessionId)
    }
    static instances: MockSessionManager[] = []
    constructor(_providerManager: unknown) {
      MockSessionManager.instances.push(this)
    }
  }
  ;(globalThis as Record<string, unknown>).MockSessionManager = MockSessionManager
  return { SessionManager: MockSessionManager }
})

type MockManagerLike = {
  sessionUpdatedAt?: string
  renameCalls: Array<[string, string]>
}
const mockManagers = () =>
  ((globalThis as Record<string, unknown>).MockSessionManager as unknown as { instances: MockManagerLike[] }).instances

describe('ACP server session/update surface', () => {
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

  const runTurn = async (sessionId: string, events: Array<{ type: string; data: Record<string, unknown> }>) => {
    mockOrchestrator.runChatTurn.mockImplementation(async () => {
      await emitEvents(sessionId, events)
    })
    const response = await sendRequestAndParse('session/prompt', { sessionId, content: 'Go' })
    expect(response.error).toBeUndefined()
    return response
  }

  beforeEach(async () => {
    mockStore.reset()
    requestCounter = 0
    mockManagers().length = 0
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

  describe('plan capability', () => {
    const criteria = [{ id: 'c1', description: 'Do the thing', status: { type: 'pending' }, attempts: [] }]

    it('emits plan_update with a planId when the client declares the plan capability', async () => {
      await sendRequestAndParse('initialize', { clientCapabilities: { plan: {} } })
      const sessionId = await createSession('proj-1')

      await runTurn(sessionId, [{ type: 'criteria.set', data: { criteria } }])

      const frames = turnFrames()
      expect(frames).toEqual([
        {
          sessionId,
          update: {
            sessionUpdate: 'plan_update',
            plan: {
              type: 'items',
              planId: 'plan-1',
              entries: [{ content: 'Do the thing', priority: 'medium', status: 'pending' }],
            },
          },
        },
      ])
    })

    it('keeps the legacy plan update without the plan capability', async () => {
      const sessionId = await createSession('proj-1')

      await runTurn(sessionId, [{ type: 'criteria.set', data: { criteria } }])

      const frames = turnFrames()
      expect(frames).toEqual([
        {
          sessionId,
          update: {
            sessionUpdate: 'plan',
            entries: [{ content: 'Do the thing', priority: 'medium', status: 'pending' }],
          },
        },
      ])
    })

    it('emits plan_removed for an empty criteria.set when the client declares the plan capability', async () => {
      await sendRequestAndParse('initialize', { clientCapabilities: { plan: {} } })
      const sessionId = await createSession('proj-1')

      await runTurn(sessionId, [{ type: 'criteria.set', data: { criteria: [] } }])

      const frames = turnFrames()
      expect(frames).toEqual([{ sessionId, update: { sessionUpdate: 'plan_removed', planId: 'plan-1' } }])
    })
  })

  describe('notice capability', () => {
    const contextState = (dangerZone: boolean) => ({
      currentTokens: 1200,
      maxTokens: 8000,
      compactionCount: 0,
      dangerZone,
      canCompact: false,
      dynamicContextChanged: false,
    })

    it('emits usage_update and a warning notice on the danger-zone edge when the client declares notices', async () => {
      await sendRequestAndParse('initialize', { clientCapabilities: { session: { notices: {} } } })
      const sessionId = await createSession('proj-1')

      await runTurn(sessionId, [
        { type: 'context.state', data: contextState(false) },
        { type: 'context.state', data: contextState(true) },
      ])

      const frames = turnFrames()
      expect(frames).toHaveLength(3)
      expect(frames[0]).toEqual({ sessionId, update: { sessionUpdate: 'usage_update', used: 1200, size: 8000 } })
      expect(frames[1]).toEqual({ sessionId, update: { sessionUpdate: 'usage_update', used: 1200, size: 8000 } })
      const notice = frames[2]?.update
      expect(notice?.['sessionUpdate']).toBe('notice')
      expect(notice).toMatchObject({ severity: 'warning' })
      expect(typeof notice?.['title']).toBe('string')
      expect((notice?.['title'] as string).length).toBeGreaterThan(0)
    })

    it('emits usage_update without a notice when the client did not declare notices', async () => {
      const sessionId = await createSession('proj-1')

      await runTurn(sessionId, [
        { type: 'context.state', data: contextState(false) },
        { type: 'context.state', data: contextState(true) },
      ])

      const frames = turnFrames()
      expect(frames).toEqual([
        { sessionId, update: { sessionUpdate: 'usage_update', used: 1200, size: 8000 } },
        { sessionId, update: { sessionUpdate: 'usage_update', used: 1200, size: 8000 } },
      ])
    })
  })

  describe('session_info_update', () => {
    it('emits session_info_update with the title on session.name_generated', async () => {
      const sessionId = await createSession('proj-1')

      await runTurn(sessionId, [{ type: 'session.name_generated', data: { name: 'Auto title' } }])

      const frames = turnFrames()
      expect(frames).toEqual([{ sessionId, update: { sessionUpdate: 'session_info_update', title: 'Auto title' } }])
    })

    it('emits session_info_update with updatedAt at the end of a prompt turn', async () => {
      const sessionId = await createSession('proj-1')
      const manager = mockManagers()[0]
      manager.sessionUpdatedAt = '2026-01-01T00:00:00.000Z'

      await runTurn(sessionId, [])

      const frames = turnFrames()
      expect(frames).toEqual([
        { sessionId, update: { sessionUpdate: 'session_info_update', updatedAt: '2026-01-01T00:00:00.000Z' } },
      ])
    })

    it('emits session_info_update with the new title after _session/rename', async () => {
      const sessionId = await createSession('proj-1')

      const response = await sendRequestAndParse('_session/rename', { sessionId, title: 'Renamed session' })

      expect(response.result).toEqual({ success: true, title: 'Renamed session' })
      const frames = parseLines()
        .filter((line) => line && (line as Record<string, unknown>).method === 'session/update')
        .map((line) => (line as { params: { sessionId: string; update: Record<string, unknown> } }).params)
      expect(frames).toContainEqual({
        sessionId,
        update: { sessionUpdate: 'session_info_update', title: 'Renamed session' },
      })
    })
  })
})
