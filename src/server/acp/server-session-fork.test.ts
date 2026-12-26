// @vitest-environment node
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { createAcpServer } from './server.js'
import type { Config } from '../../shared/types.js'

const ids = vi.hoisted(() => ({
  source: 'source-session',
  forked: 'forked-session',
}))

const mockStore = vi.hoisted(() => {
  type StoredEventLike = {
    seq: number
    timestamp: number
    sessionId: string
    type: string
    data: Record<string, unknown>
  }
  const sessionEvents: Record<string, StoredEventLike[]> = {}
  return {
    append(sessionId: string, event: { type: string; data: Record<string, unknown> }) {
      const list = (sessionEvents[sessionId] = sessionEvents[sessionId] ?? [])
      const seq = list.reduce((max: number, e) => Math.max(max, e.seq), 0) + 1
      const stored: StoredEventLike = { seq, timestamp: Date.now(), sessionId, ...event }
      list.push(stored)
      return stored
    },
    getEvents(sessionId: string) {
      return sessionEvents[sessionId] ?? []
    },
    reset() {
      for (const key of Object.keys(sessionEvents)) {
        delete sessionEvents[key]
      }
    },
  }
})

const forkState = vi.hoisted(() => ({
  calls: [] as Array<{ originalSessionId: string; messageId: string | undefined; title: string | undefined }>,
}))

const sourceSnapshot = () => ({
  mode: 'build',
  phase: 'build',
  isRunning: false,
  messages: [
    { id: 'm1', role: 'user', content: 'Hello', timestamp: 1 },
    { id: 'm2', role: 'assistant', content: 'Hi there', timestamp: 2 },
  ],
  criteria: [],
  metadataEntries: {},
  contextState: {
    currentTokens: 10,
    maxTokens: 4096,
    compactionCount: 0,
    dangerZone: false,
    canCompact: false,
    dynamicContextChanged: false,
  },
  currentContextWindowId: 'cw-1',
  todos: [],
  snapshotSeq: 1,
  snapshotAt: Date.now(),
})

const subAgentSnapshot = () => ({
  mode: 'build',
  phase: 'build',
  isRunning: false,
  messages: [
    { id: 'm1', role: 'user', content: 'Hello', timestamp: 1 },
    {
      id: 'cm1',
      role: 'user',
      content: 'Task prompt',
      subAgentId: 'sub-1',
      subAgentType: 'explorer',
      messageKind: 'auto-prompt',
      timestamp: 2,
    },
  ],
  criteria: [],
  metadataEntries: {},
  contextState: {
    currentTokens: 0,
    maxTokens: 4096,
    compactionCount: 0,
    dangerZone: false,
    canCompact: false,
    dynamicContextChanged: false,
  },
  currentContextWindowId: 'cw-1',
  todos: [],
  snapshotSeq: 1,
  snapshotAt: Date.now(),
})

vi.mock('../events/store.js', () => ({
  initEventStore: vi.fn(),
  getEventStore: vi.fn(() => mockStore),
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
  const sourceSession = {
    id: ids.source,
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
  class MockSessionManager {
    constructor(_providerManager: unknown) {}
    getSession(sessionId: string) {
      if (sessionId === ids.source) return sourceSession
      if (sessionId === ids.forked) {
        return {
          ...sourceSession,
          id: ids.forked,
          metadata: { ...sourceSession.metadata, title: 'Fork of Persisted Session' },
        }
      }
      return null
    }
    forkSession(originalSessionId: string, messageId?: string, title?: string) {
      forkState.calls.push({ originalSessionId, messageId, title })
      const events = mockStore.getEvents(originalSessionId)
      const snapshot = [...events].reverse().find((event) => event.type === 'turn.snapshot')
      const sourceMessages = snapshot
        ? (((snapshot.data as { messages?: unknown[] }).messages ?? []) as Record<string, unknown>[])
        : []
      mockStore.append(ids.forked, {
        type: 'turn.snapshot',
        data: {
          ...(snapshot?.data as Record<string, unknown>),
          messages: sourceMessages.map((message) => ({ ...message, contextWindowId: 'fork-window' })),
          currentContextWindowId: 'fork-window',
          snapshotSeq: 0,
          snapshotAt: Date.now(),
        },
      })
      return {
        ...sourceSession,
        id: ids.forked,
        metadata: {
          ...sourceSession.metadata,
          title: title ?? `Fork of ${sourceSession.metadata?.title ?? 'Untitled'}`,
        },
      }
    }
    getProject(projectId: string) {
      return { id: projectId, workdir: '/workspace/project-one' }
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

const makeConfig = (): Config =>
  ({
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
  }) as Config

describe('ACP server session/fork', () => {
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
    forkState.calls.length = 0
    requestCounter = 0
    ;(globalThis as Record<string, unknown>).readlineHandler = undefined
    writeMock = vi.fn()
    originalWrite = process.stdout.write
    process.stdout.write = writeMock as never
    await createAcpServer(makeConfig())
    handler = (globalThis as Record<string, unknown>).readlineHandler as (line: string) => Promise<void>
    await handler(JSON.stringify({ jsonrpc: '2.0', id: 'acp-init', method: 'initialize' }))
  })

  afterEach(() => {
    process.stdout.write = originalWrite
    vi.clearAllMocks()
  })

  it('advertises the fork capability in the initialize response', async () => {
    const response = await sendRequestAndParse('initialize')
    expect(response.error).toBeUndefined()
    const result = response.result as {
      agentCapabilities: { loadSession: boolean; sessionCapabilities: Record<string, unknown> }
    }
    expect(result.agentCapabilities.loadSession).toBe(true)
    expect(result.agentCapabilities.sessionCapabilities.fork).toEqual({})
  })

  it('forks at the end copying the full history and registers the fork as active', async () => {
    mockStore.append(ids.source, { type: 'turn.snapshot', data: sourceSnapshot() })
    const sourceEventsBefore = mockStore.getEvents(ids.source).length

    const response = await sendRequestAndParse('session/fork', { sessionId: ids.source })

    expect(response.error).toBeUndefined()
    const result = response.result as { sessionId: string; modes: unknown; configOptions: unknown }
    expect(result.sessionId).toBe(ids.forked)
    expect(result.sessionId).not.toBe(ids.source)
    expect(result.modes).toBeDefined()
    expect(result.configOptions).toBeDefined()

    // forkSession is called without a messageId — fork at the end
    expect(forkState.calls).toEqual([{ originalSessionId: ids.source, messageId: undefined, title: undefined }])

    // The fork is registered as active — a session-scoped request succeeds
    const messagesResponse = await sendRequestAndParse('_session/messages', { sessionId: ids.forked })
    expect(messagesResponse.error).toBeUndefined()

    // The copied history is replayable via session/load on the new id
    const loadResponse = await sendRequestAndParse('session/load', { sessionId: ids.forked })
    expect(loadResponse.error).toBeUndefined()
    const forkUpdates = parseLines()
      .filter(
        (line) =>
          line.method === 'session/update' &&
          line.params.sessionId === ids.forked &&
          line.params.update.sessionUpdate !== 'available_commands_update',
      )
      .map((line) => line.params.update)
    expect(forkUpdates).toContainEqual({
      sessionUpdate: 'user_message_chunk',
      messageId: 'm1',
      content: { type: 'text', text: 'Hello' },
    })
    expect(forkUpdates).toContainEqual({
      sessionUpdate: 'agent_message_chunk',
      messageId: 'm2',
      content: { type: 'text', text: 'Hi there' },
    })

    // The source session is unchanged
    expect(mockStore.getEvents(ids.source)).toHaveLength(sourceEventsBefore)
  })

  it('returns -32602 when sessionId is missing or not a string', async () => {
    const noParams = await sendRequestAndParse('session/fork')
    expect(noParams.error).toEqual({ code: -32602, message: 'Invalid parameters', data: 'sessionId is required' })

    const numeric = await sendRequestAndParse('session/fork', { sessionId: 123 })
    expect(numeric.error).toEqual({ code: -32602, message: 'Invalid parameters', data: 'sessionId is required' })

    expect(parseLines().filter((f) => f.method === 'session/update')).toHaveLength(0)
  })

  it('returns -32002 when the session does not exist', async () => {
    const response = await sendRequestAndParse('session/fork', { sessionId: 'ghost' })
    expect(response.result).toBeUndefined()
    expect(response.error).toEqual({ code: -32002, message: 'Resource not found', data: { sessionId: 'ghost' } })
  })

  it('rejects sub-agent session ids with -32602', async () => {
    await sendRequestAndParse('initialize', { clientCapabilities: { subagents: {} } })
    mockStore.append(ids.source, { type: 'turn.snapshot', data: subAgentSnapshot() })
    const loadResponse = await sendRequestAndParse('session/load', { sessionId: ids.source })
    expect(loadResponse.error).toBeUndefined()

    const response = await sendRequestAndParse('session/fork', { sessionId: 'sub-1' })
    expect(response.result).toBeUndefined()
    expect(response.error).toEqual({
      code: -32602,
      message: 'Invalid parameters',
      data: 'Sub-agent sessions do not support this method',
    })
  })

  it('rejects a non-null cursorId with -32602', async () => {
    const response = await sendRequestAndParse('session/fork', {
      sessionId: ids.source,
      cursorId: 'cursor-1',
    })
    expect(response.result).toBeUndefined()
    expect(response.error).toEqual({
      code: -32602,
      message: 'Invalid parameters',
      data: 'cursorId is not supported; sessions can only be forked at the end of their history',
    })
    expect(forkState.calls).toHaveLength(0)
  })

  it('treats a null cursorId as fork-at-end', async () => {
    mockStore.append(ids.source, { type: 'turn.snapshot', data: sourceSnapshot() })

    const response = await sendRequestAndParse('session/fork', { sessionId: ids.source, cursorId: null })

    expect(response.error).toBeUndefined()
    expect(forkState.calls).toEqual([{ originalSessionId: ids.source, messageId: undefined, title: undefined }])
  })
})

describe('ACP server session/fork before initialize', () => {
  let handler: ((line: string) => Promise<void>) | undefined
  let writeMock: ReturnType<typeof vi.fn>
  let originalWrite: typeof process.stdout.write

  const parseLines = () => {
    const calls = (writeMock as ReturnType<typeof vi.fn>).mock.calls as Array<[string]>
    return calls.map((call) => JSON.parse(call[0]))
  }

  beforeEach(async () => {
    mockStore.reset()
    forkState.calls.length = 0
    ;(globalThis as Record<string, unknown>).readlineHandler = undefined
    writeMock = vi.fn()
    originalWrite = process.stdout.write
    process.stdout.write = writeMock as never
    await createAcpServer(makeConfig())
    handler = (globalThis as Record<string, unknown>).readlineHandler as (line: string) => Promise<void>
  })

  afterEach(() => {
    process.stdout.write = originalWrite
    vi.clearAllMocks()
  })

  it('rejects session/fork with -32600 before initialize', async () => {
    await handler!(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'session/fork', params: { sessionId: ids.source } }))

    const response = parseLines().at(-1) as { error?: { code: number; message: string; data?: unknown } }
    expect(response.error).toEqual({
      code: -32600,
      message: 'Invalid Request',
      data: 'Connection is not initialized',
    })
    expect(forkState.calls).toHaveLength(0)
  })
})
