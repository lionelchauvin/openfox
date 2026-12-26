// @vitest-environment node
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { createAcpServer } from './server.js'
import type { Config } from '../../shared/types.js'

const PERSISTED_SESSION_ID = 'persisted-session'

const mockSession = {
  id: PERSISTED_SESSION_ID,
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

vi.mock('../events/store.js', () => ({
  initEventStore: vi.fn(),
  getEventStore: vi.fn(() => ({
    getEvents: () => [],
  })),
}))

vi.mock('../provider-manager.js', () => ({
  createProviderManager: vi.fn(() => ({
    getLLMClient: vi.fn(() => ({ getBackend: () => 'vllm', getModel: () => 'test-model' })),
    getActiveProviderId: vi.fn(() => 'test'),
    getActiveProvider: vi.fn(() => ({ name: 'Test Provider' })),
    getDefaultModelSelection: vi.fn(() => undefined),
    getCurrentModel: vi.fn(() => undefined),
    getProviders: vi.fn(() => []),
  })),
  parseDefaultModelSelection: (selection?: string): { providerId?: string; model?: string } => {
    if (!selection) return { providerId: undefined, model: undefined }
    const slashIndex = selection.indexOf('/')
    if (slashIndex === -1) return { providerId: selection, model: undefined }
    return { providerId: selection.substring(0, slashIndex), model: selection.substring(slashIndex + 1) }
  },
}))

vi.mock('../session/manager.js', () => {
  class MockSessionManager {
    constructor(_providerManager: unknown) {}
    getSession(sessionId: string) {
      if (sessionId === PERSISTED_SESSION_ID) return mockSession
      return null
    }
    createSession() {
      return { id: 'new-session', metadata: { title: 'New Session' }, projectId: 'project-1' }
    }
    getProject(projectId: string) {
      return { id: projectId, workdir: '/tmp/test' }
    }
    getProjectWorkdir() {
      return '/workspace/project-one'
    }
    resolveEffectiveProviderModel() {
      return { providerId: null, model: null }
    }
    queueMessage() {}
    drainAsapMessages() {
      return []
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

vi.mock('../mcp/index.js', () => {
  class MockMcpManager {
    getAllServers() {
      return {}
    }
  }
  return { McpManager: MockMcpManager }
})

vi.mock('../tools/mcp-config.js', () => ({
  setMcpManagerForTools: vi.fn(),
}))

vi.mock('../db/index.js', () => ({
  initDatabase: vi.fn(() => ({})),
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

describe('ACP server session/resume', () => {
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
      context: { maxTokens: 4096, compactionThreshold: 2048, compactionTarget: 2048 },
      agent: { maxIterations: 100, maxConsecutiveFailures: 3, toolTimeout: 30000 },
      server: { port: 10369, host: '127.0.0.1' },
      database: { path: ':memory:' },
      workdir: '/tmp/test',
      clientWorkspace: '/tmp/test',
      mcp: { servers: [] },
      workspace: { enabled: false },
      features: { enableMcpServers: false, enableMcpTools: false },
    } as Config)
    handler = (globalThis as Record<string, unknown>).readlineHandler as (line: string) => Promise<void>
    await handler(JSON.stringify({ jsonrpc: '2.0', id: 'acp-init', method: 'initialize' }))
  })

  afterEach(() => {
    process.stdout.write = originalWrite
    vi.clearAllMocks()
  })

  it('advertises the resume capability in the initialize response', async () => {
    const response = await sendRequestAndParse('initialize')
    expect(response.error).toBeUndefined()
    const capabilities = (response.result as { agentCapabilities: { sessionCapabilities: Record<string, unknown> } })
      .agentCapabilities
    expect(capabilities.sessionCapabilities.resume).toEqual({})
  })

  it('resumes an existing session without replaying history', async () => {
    const response = await sendRequestAndParse('session/resume', {
      sessionId: PERSISTED_SESSION_ID,
      cwd: '/tmp/test/project-one',
      mcpServers: [],
    })

    expect(response.error).toBeUndefined()
    expect(response.result).toBeDefined()

    const result = response.result as {
      sessionId: string
      cwd: string
      title: string
      updatedAt: string
      _meta: Record<string, unknown>
    }
    expect(result.sessionId).toBe(PERSISTED_SESSION_ID)
    expect(result.cwd).toBe('/tmp/test/project-one')
    expect(result.title).toBe('Persisted Session')
    expect(result.updatedAt).toBe('2026-01-02T00:00:00Z')
    expect(result._meta).toEqual({ phase: 'build', isRunning: false, mode: 'build', projectId: 'project-1' })

    // Resume must NOT replay conversation history — only the command
    // advertisement (available_commands_update) is emitted
    const sessionUpdates = parseLines()
      .filter((f) => f.method === 'session/update')
      .map((f) => f.params.update.sessionUpdate)
    expect(sessionUpdates).toEqual(['available_commands_update'])
  })

  it('registers the resumed session so it can be prompted', async () => {
    await sendRequestAndParse('session/resume', { sessionId: PERSISTED_SESSION_ID })

    // A _session/messages call (active-session gated) must succeed for the
    // resumed session, proving it was registered in the active-sessions map.
    const response = await sendRequestAndParse('_session/messages', { sessionId: PERSISTED_SESSION_ID })
    expect(response.error).toBeUndefined()
    expect((response.result as { messages: unknown[] }).messages).toEqual([])
  })

  it('returns -32002 when the session does not exist', async () => {
    const response = await sendRequestAndParse('session/resume', { sessionId: 'ghost' })
    expect(response.result).toBeUndefined()
    expect(response.error).toEqual({ code: -32002, message: 'Resource not found', data: { sessionId: 'ghost' } })
    expect(parseLines().filter((f) => f.method === 'session/update')).toHaveLength(0)
  })

  it('returns -32602 when sessionId is missing or not a string', async () => {
    const noParams = await sendRequestAndParse('session/resume')
    expect(noParams.error).toEqual({ code: -32602, message: 'Invalid parameters', data: 'sessionId is required' })

    const numeric = await sendRequestAndParse('session/resume', { sessionId: 123 })
    expect(numeric.error).toEqual({ code: -32602, message: 'Invalid parameters', data: 'sessionId is required' })

    expect(parseLines().filter((f) => f.method === 'session/update')).toHaveLength(0)
  })
})
