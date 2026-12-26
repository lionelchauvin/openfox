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
  return {
    sessionEvents,
    append(sessionId: string, event: { type: string; data: Record<string, unknown> }) {
      const list = (sessionEvents[sessionId] = sessionEvents[sessionId] ?? [])
      const seq = list.reduce((max: number, e) => Math.max(max, (e as StoredEventLike).seq), 0) + 1
      const stored: StoredEventLike = { seq, timestamp: Date.now(), sessionId, ...event }
      list.push(stored)
      return stored
    },
    getEvents(sessionId: string) {
      return sessionEvents[sessionId] ?? []
    },
    getEventsSinceSnapshot(sessionId: string) {
      return { snapshot: undefined, events: sessionEvents[sessionId] ?? [] }
    },
    subscribe() {
      return {
        iterator: (async function* () {})(),
        unsubscribe: () => {},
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
    sessions = new Map<string, { id: string; title?: string; isRunning: boolean }>()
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
      this.sessions.set(session.id, session)
      return session
    }
    getSession(sessionId: string) {
      return this.sessions.get(sessionId)
    }
    setRunning(sessionId: string, isRunning: boolean) {
      const session = this.sessions.get(sessionId)
      if (session) session.isRunning = isRunning
    }
    setMode(sessionId: string, _modeId: string) {
      return this.sessions.get(sessionId)
    }
    queueMessage(...args: unknown[]) {
      void args
    }
    addMessage(sessionId: string, message: { role: string; content: string }) {
      const messageId = crypto.randomUUID()
      mockStore.append(sessionId, {
        type: 'message.start',
        data: { messageId, role: message.role, content: message.content },
      })
      mockStore.append(sessionId, { type: 'message.done', data: { messageId } })
      return { id: messageId, role: message.role, content: message.content, timestamp: new Date().toISOString() }
    }
    drainAsapMessages() {
      return []
    }
    clearMessageQueue() {}
    listSessions() {
      return []
    }
    deleteSession(sessionId: string) {
      this.sessions.delete(sessionId)
    }
    renameSession(sessionId: string, title: string) {
      this.renameCalls.push([sessionId, title])
      const session = this.sessions.get(sessionId)
      if (session) session.title = title
      return session
    }
    seedSession(sessionId: string, title: string) {
      this.sessions.set(sessionId, { id: sessionId, title, isRunning: false })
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
  renameCalls: Array<[string, string]>
  seedSession(sessionId: string, title: string): void
}
const mockManagers = () =>
  ((globalThis as Record<string, unknown>).MockSessionManager as unknown as { instances: MockManagerLike[] }).instances

describe('ACP server session/set_title', () => {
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

  const infoUpdateFrames = () =>
    parseLines()
      .filter((line) => line && (line as Record<string, unknown>).method === 'session/update')
      .map((line) => (line as { params: { sessionId: string; update: Record<string, unknown> } }).params)
      .filter((frame) => frame.update.sessionUpdate === 'session_info_update')

  beforeEach(async () => {
    mockStore.reset()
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

  it('advertises the title capability in the initialize response', async () => {
    const response = await sendRequestAndParse('initialize')
    expect(response.error).toBeUndefined()
    const capabilities = (response.result as { agentCapabilities: { sessionCapabilities: Record<string, unknown> } })
      .agentCapabilities
    expect(capabilities.sessionCapabilities.title).toEqual({})
  })

  it('stores the title, returns it, and emits session_info_update', async () => {
    const sessionId = await createSession('proj-1')

    const response = await sendRequestAndParse('session/set_title', {
      sessionId,
      title: 'Investigate OAuth timeout',
    })

    expect(response.error).toBeUndefined()
    expect(response.result).toEqual({ title: 'Investigate OAuth timeout' })
    expect(mockManagers()[0].renameCalls).toEqual([[sessionId, 'Investigate OAuth timeout']])
    expect(infoUpdateFrames()).toContainEqual({
      sessionId,
      update: { sessionUpdate: 'session_info_update', title: 'Investigate OAuth timeout' },
    })
  })

  it('normalizes the title and returns the stored value', async () => {
    const sessionId = await createSession('proj-1')

    const response = await sendRequestAndParse('session/set_title', {
      sessionId,
      title: '  Fix\n\n  the   OAuth   bug  ',
    })

    expect(response.error).toBeUndefined()
    expect(response.result).toEqual({ title: 'Fix the OAuth bug' })
    expect(mockManagers()[0].renameCalls).toEqual([[sessionId, 'Fix the OAuth bug']])
  })

  it('truncates titles longer than 100 characters', async () => {
    const sessionId = await createSession('proj-1')

    const response = await sendRequestAndParse('session/set_title', {
      sessionId,
      title: 'a'.repeat(150),
    })

    expect(response.error).toBeUndefined()
    expect(response.result).toEqual({ title: 'a'.repeat(100) })
    expect(mockManagers()[0].renameCalls).toEqual([[sessionId, 'a'.repeat(100)]])
  })

  it('rejects a title that is empty after normalization with -32602', async () => {
    const sessionId = await createSession('proj-1')

    const response = await sendRequestAndParse('session/set_title', { sessionId, title: '   \n\t ' })

    expect(response.error).toBeDefined()
    expect((response.error as { code: number }).code).toBe(-32602)
    expect(mockManagers()[0].renameCalls).toHaveLength(0)
  })

  it('returns -32602 when sessionId or title is missing or not a string', async () => {
    const sessionId = await createSession('proj-1')

    const noSessionId = await sendRequestAndParse('session/set_title', { title: 'x' })
    expect((noSessionId.error as { code: number }).code).toBe(-32602)

    const noTitle = await sendRequestAndParse('session/set_title', { sessionId })
    expect((noTitle.error as { code: number }).code).toBe(-32602)

    const numericTitle = await sendRequestAndParse('session/set_title', { sessionId, title: 42 })
    expect((numericTitle.error as { code: number }).code).toBe(-32602)

    const numericSessionId = await sendRequestAndParse('session/set_title', { sessionId: 7, title: 'x' })
    expect((numericSessionId.error as { code: number }).code).toBe(-32602)

    expect(mockManagers()[0].renameCalls).toHaveLength(0)
  })

  it('returns -32002 with data.sessionId for an unknown session', async () => {
    const response = await sendRequestAndParse('session/set_title', { sessionId: 'ghost', title: 'x' })

    expect(response.error).toEqual({
      code: -32002,
      message: 'Resource not found',
      data: { sessionId: 'ghost' },
    })
    expect(mockManagers()[0].renameCalls).toHaveLength(0)
  })

  it('renames a session that is not active on this connection', async () => {
    const manager = mockManagers()[0]
    manager.seedSession('dormant-session', 'Old title')

    const response = await sendRequestAndParse('session/set_title', {
      sessionId: 'dormant-session',
      title: 'Fresh title',
    })

    expect(response.error).toBeUndefined()
    expect(response.result).toEqual({ title: 'Fresh title' })
    expect(manager.renameCalls).toEqual([['dormant-session', 'Fresh title']])
  })
})
