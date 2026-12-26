// @vitest-environment node
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { createAcpServer } from './server.js'
import type { Config } from '../../shared/types.js'

const mockState = vi.hoisted(() => {
  type StoredEventLike = {
    seq: number
    timestamp: number
    sessionId: string
    type: string
    data: Record<string, unknown>
  }
  const sessionEvents: Record<string, StoredEventLike[]> = {}
  const subscribers: Record<string, Set<(event: StoredEventLike) => void>> = {}
  const providerManager = {
    getLLMClient: vi.fn(() => ({
      getBackend: () => 'vllm',
      getModel: () => 'test-model',
    })),
    getActiveProviderId: vi.fn(() => 'test'),
    getActiveProvider: vi.fn(() => ({ name: 'Test Provider' })),
    getDefaultModelSelection: vi.fn(() => undefined as string | undefined),
    getCurrentModel: vi.fn(() => undefined),
    resolveModel: vi.fn((_providerId: string) => 'auto'),
    getProviders: vi.fn(() => []),
  }
  const sessionManagerState: {
    createSessionCalls: Array<{ projectId: string; title: string; providerId: string | null; model: string | null }>
  } = { createSessionCalls: [] }
  return { sessionEvents, subscribers, providerManager, sessionManagerState }
})

vi.mock('../events/store.js', () => ({
  getEventStore: () => mockState,
  initEventStore: () => mockState,
}))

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
  createProviderManager: vi.fn(() => mockState.providerManager),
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
      mockState.sessionManagerState.createSessionCalls.push({
        projectId,
        title: session.title,
        providerId: session.providerId,
        model: session.providerModel,
      })
      return session
    }
    constructor(_providerManager: unknown) {}
    listSessions() {
      return []
    }
    deleteSession() {}
    renameSession() {}
  }
  return { SessionManager: MockSessionManager }
})

describe('ACP session/new default provider inheritance', () => {
  let handler: ((line: string) => Promise<void>) | undefined
  let writeMock: ReturnType<typeof vi.fn>
  let originalWrite: typeof process.stdout.write
  let requestCounter = 0

  const sendRequest = (method: string, params?: unknown) =>
    (handler as (line: string) => Promise<void>)(
      JSON.stringify({ jsonrpc: '2.0', id: ++requestCounter, method, params }),
    )

  const sendRequestAndParse = async (method: string, params?: unknown) => {
    await sendRequest(method, params)
    const calls = (writeMock as ReturnType<typeof vi.fn>).mock.calls as Array<[string]>
    return calls.map((call) => JSON.parse(call[0])).at(-1) as Record<string, unknown>
  }

  beforeEach(async () => {
    mockState.sessionManagerState.createSessionCalls.length = 0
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

  it('inherits provider and model from the default model selection when omitted', async () => {
    mockState.providerManager.getDefaultModelSelection.mockReturnValue('default-provider/default-model')

    const response = await sendRequestAndParse('session/new', { projectId: 'proj-1' })
    expect(response.error).toBeUndefined()
    expect(response.result).toMatchObject({ sessionId: expect.any(String) })

    const call = mockState.sessionManagerState.createSessionCalls.at(-1)
    expect(call).toEqual({
      projectId: 'proj-1',
      title: 'New Session',
      providerId: 'default-provider',
      model: 'default-model',
    })
  })

  it('prefers explicit provider and model over the default', async () => {
    mockState.providerManager.getDefaultModelSelection.mockReturnValue('default-provider/default-model')

    const response = await sendRequestAndParse('session/new', {
      projectId: 'proj-1',
      providerId: 'explicit-provider',
      model: 'explicit-model',
    })
    expect(response.error).toBeUndefined()

    const call = mockState.sessionManagerState.createSessionCalls.at(-1)
    expect(call).toEqual({
      projectId: 'proj-1',
      title: 'New Session',
      providerId: 'explicit-provider',
      model: 'explicit-model',
    })
  })

  it('resolves the model against the explicit provider when only providerId is given', async () => {
    mockState.providerManager.getDefaultModelSelection.mockReturnValue('default-provider/default-model')
    mockState.providerManager.resolveModel.mockReturnValue('resolved-model')

    const response = await sendRequestAndParse('session/new', { projectId: 'proj-1', providerId: 'explicit-provider' })
    expect(response.error).toBeUndefined()

    expect(mockState.providerManager.resolveModel).toHaveBeenCalledWith('explicit-provider')
    const call = mockState.sessionManagerState.createSessionCalls.at(-1)
    expect(call).toEqual({
      projectId: 'proj-1',
      title: 'New Session',
      providerId: 'explicit-provider',
      model: 'resolved-model',
    })
  })

  it('keeps the explicit model with the default provider when only model is given', async () => {
    mockState.providerManager.getDefaultModelSelection.mockReturnValue('default-provider/default-model')

    const response = await sendRequestAndParse('session/new', { projectId: 'proj-1', model: 'explicit-model' })
    expect(response.error).toBeUndefined()

    expect(mockState.providerManager.resolveModel).not.toHaveBeenCalled()
    const call = mockState.sessionManagerState.createSessionCalls.at(-1)
    expect(call).toEqual({
      projectId: 'proj-1',
      title: 'New Session',
      providerId: 'default-provider',
      model: 'explicit-model',
    })
  })

  it('creates the session with null provider and model when no default is set', async () => {
    mockState.providerManager.getDefaultModelSelection.mockReturnValue(undefined)

    const response = await sendRequestAndParse('session/new', { projectId: 'proj-1' })
    expect(response.error).toBeUndefined()

    const call = mockState.sessionManagerState.createSessionCalls.at(-1)
    expect(call).toEqual({
      projectId: 'proj-1',
      title: 'New Session',
      providerId: null,
      model: null,
    })
  })
})
