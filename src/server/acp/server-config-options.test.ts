// @vitest-environment node
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { createAcpServer } from './server.js'
import { injectContextDriftRemindersForSessions } from '../chat/dynamic-context.js'
import type { Config, Provider, Session } from '../../shared/types.js'

const shared = vi.hoisted(() => {
  const makeProvider = (id: string, name: string, models: string[]): Provider => ({
    id,
    name,
    url: `http://localhost:8000/${id}`,
    backend: 'vllm',
    models: models.map((model) => ({ id: model, contextWindow: 8192, source: 'user' })),
    isActive: false,
    createdAt: '2026-01-01T00:00:00.000Z',
  })
  const makeSession = (id: string, mode: string, providerId: string | null, providerModel: string | null): Session => ({
    id,
    projectId: 'project-1',
    workdir: '/workspace/project-one',
    mode: mode as Session['mode'],
    phase: 'build' as Session['phase'],
    isRunning: false,
    providerId,
    providerModel,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-02T00:00:00.000Z',
    messages: [],
    criteria: [],
    contextWindows: [],
    executionState: null,
    metadata: { title: 'Session', totalTokensUsed: 0, totalToolCalls: 0, iterationCount: 0 },
    metadataEntries: {},
  })
  return {
    providers: [makeProvider('p1', 'Provider One', ['m1', 'm2']), makeProvider('p2', 'Provider Two', ['m3'])],
    effectiveModel: { providerId: 'p1', model: 'm2' } as { providerId: string | null; model: string | null },
    activeModel: undefined as string | undefined,
    agents: [
      {
        metadata: { id: 'planner', name: 'Planner', description: 'Plans tasks', subagent: false, allowedTools: [] },
        prompt: 'planner prompt',
      },
      {
        metadata: { id: 'builder', name: 'Builder', description: '', subagent: false, allowedTools: [] },
        prompt: 'builder prompt',
      },
      {
        metadata: { id: 'explorer', name: 'Explorer', description: 'Explores code', subagent: true, allowedTools: [] },
        prompt: 'explorer prompt',
      },
    ],
    setModeCalls: [] as Array<[string, string]>,
    setSessionProviderCalls: [] as unknown[][],
    setSessionProviderActiveCalls: [] as Array<[string, boolean]>,
    createSession: () => makeSession('new-session', 'builder', null, null),
    existingSession: makeSession('existing-session', 'builder', 'p2', 'm3'),
    reset() {
      shared.setModeCalls.length = 0
      shared.setSessionProviderCalls.length = 0
      shared.setSessionProviderActiveCalls.length = 0
      shared.effectiveModel = { providerId: 'p1', model: 'm2' }
      shared.activeModel = undefined
      shared.existingSession = makeSession('existing-session', 'builder', 'p2', 'm3')
      shared.providers.length = 2
      shared.providers[0] = makeProvider('p1', 'Provider One', ['m1', 'm2'])
      shared.providers[1] = makeProvider('p2', 'Provider Two', ['m3'])
    },
  }
})

vi.mock('../agents/registry.js', () => ({
  loadAllAgentsDefault: vi.fn(async () => shared.agents),
  getTopLevelAgents: (agents: Array<{ metadata: { subagent: boolean } }>) =>
    agents.filter((agent) => !agent.metadata.subagent),
}))

vi.mock('../events/store.js', () => ({
  initEventStore: vi.fn(),
  getEventStore: vi.fn(() => ({ getEvents: () => [] })),
}))

vi.mock('../provider-manager.js', () => ({
  createProviderManager: vi.fn(() => ({
    getLLMClient: vi.fn(() => ({ getBackend: () => 'vllm', getModel: () => 'test-model' })),
    getActiveProviderId: vi.fn(() => 'test'),
    getActiveProvider: vi.fn(() => ({ name: 'Test Provider' })),
    getDefaultModelSelection: vi.fn(() => undefined),
    getCurrentModel: vi.fn(() => shared.activeModel),
    getProviders: vi.fn(() => shared.providers),
    resolveModel: vi.fn((_providerId: string, model?: string) => model),
    createClient: vi.fn(),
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
    sessions = new Map<string, Session>()
    constructor(_providerManager: unknown) {
      this.sessions.set('existing-session', shared.existingSession)
    }
    getSession(sessionId: string) {
      return this.sessions.get(sessionId) ?? null
    }
    createSession(projectId: string, title?: string, providerId?: string | null, providerModel?: string | null) {
      const session = shared.createSession()
      session.projectId = projectId
      session.providerId = providerId ?? null
      session.providerModel = providerModel ?? null
      session.metadata.title = title ?? 'New Session'
      this.sessions.set(session.id, session)
      return session
    }
    setMode(sessionId: string, toMode: string) {
      shared.setModeCalls.push([sessionId, toMode])
      const session = this.sessions.get(sessionId)
      if (session) session.mode = toMode as Session['mode']
      return session
    }
    setSessionProvider(
      sessionId: string,
      providerId: string | null,
      providerModel: string | null,
      providerManual?: boolean,
      reasoningEffort?: string | null,
    ) {
      shared.setSessionProviderCalls.push([sessionId, providerId, providerModel, providerManual, reasoningEffort])
      const session = this.sessions.get(sessionId)
      if (session) {
        session.providerId = providerId
        session.providerModel = providerModel
      }
      return session
    }
    setSessionProviderActive(sessionId: string, active: boolean) {
      shared.setSessionProviderActiveCalls.push([sessionId, active])
    }
    resolveEffectiveProviderModel(sessionId: string) {
      const session = this.sessions.get(sessionId)
      if (session?.providerId && session.providerModel) {
        return { providerId: session.providerId, model: session.providerModel }
      }
      return shared.effectiveModel
    }
    getProject(projectId: string) {
      return { id: projectId, workdir: '/workspace/project-one' }
    }
    getProjectWorkdir(sessionId: string) {
      const session = this.sessions.get(sessionId)
      return session?.workdir ?? ''
    }
    queueMessage() {}
    addMessage() {}
    drainAsapMessages() {
      return []
    }
    clearMessageQueue() {}
    setRunning() {}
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
vi.mock('../chat/dynamic-context.js', () => ({
  injectContextDriftRemindersForSessions: vi.fn(async () => {}),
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

describe('ACP server session config options', () => {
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

  const updates = () => parseLines().filter((frame) => frame.method === 'session/update')

  beforeEach(async () => {
    shared.reset()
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

  it('returns configOptions (mode + model) in the session/new result', async () => {
    shared.effectiveModel = { providerId: 'p1', model: 'm2' }
    const response = await sendRequestAndParse('session/new', { projectId: 'project-1' })
    expect(response.error).toBeUndefined()

    const result = response.result as { configOptions: Array<Record<string, unknown>> }
    expect(result.configOptions).toHaveLength(2)

    expect(result.configOptions[0]).toEqual({
      type: 'select',
      category: 'mode',
      id: 'mode',
      name: 'Mode',
      currentValue: 'builder',
      options: [
        { value: 'planner', name: 'Planner', description: 'Plans tasks' },
        { value: 'builder', name: 'Builder', description: '' },
      ],
    })
    expect(result.configOptions[1]).toEqual({
      type: 'select',
      category: 'model',
      id: 'model',
      name: 'Model',
      currentValue: 'm2',
      options: [
        {
          group: 'p1',
          name: 'Provider One',
          options: [
            { value: 'm1', name: 'm1' },
            { value: 'm2', name: 'm2' },
          ],
        },
        { group: 'p2', name: 'Provider Two', options: [{ value: 'm3', name: 'm3' }] },
      ],
    })
  })

  it('falls back to the first available model when no effective model is set', async () => {
    shared.effectiveModel = { providerId: null, model: null }
    const response = await sendRequestAndParse('session/new', { projectId: 'project-1' })
    expect(response.error).toBeUndefined()

    const result = response.result as { configOptions: Array<Record<string, unknown>> }
    expect(result.configOptions[1]).toMatchObject({ id: 'model', currentValue: 'm1' })
  })

  it('falls back to the runtime active model when no effective model is set', async () => {
    shared.effectiveModel = { providerId: null, model: null }
    shared.activeModel = 'm3'
    const response = await sendRequestAndParse('session/new', { projectId: 'project-1' })
    expect(response.error).toBeUndefined()

    const result = response.result as { configOptions: Array<Record<string, unknown>> }
    expect(result.configOptions[1]).toMatchObject({ id: 'model', currentValue: 'm3' })
  })

  it('omits the model option when no provider exposes models', async () => {
    shared.providers.length = 1
    shared.providers[0] = {
      id: 'empty',
      name: 'Empty',
      url: 'http://localhost:8000/empty',
      backend: 'vllm',
      models: [],
      isActive: false,
      createdAt: '2026-01-01T00:00:00.000Z',
    }
    const response = await sendRequestAndParse('session/new', { projectId: 'project-1' })
    expect(response.error).toBeUndefined()

    const result = response.result as { configOptions: Array<Record<string, unknown>> }
    expect(result.configOptions.map((option) => option.id)).toEqual(['mode'])
  })

  it('returns configOptions in the session/load result', async () => {
    const response = await sendRequestAndParse('session/load', { sessionId: 'existing-session' })
    expect(response.error).toBeUndefined()

    const result = response.result as { configOptions: Array<Record<string, unknown>> }
    expect(result.configOptions).toHaveLength(2)
    expect(result.configOptions[0]).toMatchObject({ id: 'mode', currentValue: 'builder' })
    expect(result.configOptions[1]).toMatchObject({ id: 'model', currentValue: 'm3' })
  })

  it('returns configOptions in the session/resume result', async () => {
    const response = await sendRequestAndParse('session/resume', { sessionId: 'existing-session' })
    expect(response.error).toBeUndefined()

    const result = response.result as { configOptions: Array<Record<string, unknown>> }
    expect(result.configOptions).toHaveLength(2)
    expect(result.configOptions[1]).toMatchObject({ id: 'model', currentValue: 'm3' })
  })

  it('applies a model pick via set_config_option and returns the refreshed configOptions', async () => {
    const newResult = await sendRequestAndParse('session/new', { projectId: 'project-1' })
    const sessionId = (newResult.result as { sessionId: string }).sessionId

    const response = await sendRequestAndParse('session/set_config_option', {
      sessionId,
      configId: 'model',
      value: 'm3',
    })
    expect(response.error).toBeUndefined()

    expect(shared.setSessionProviderCalls).toEqual([[sessionId, 'p2', 'm3', true, undefined]])
    expect(shared.setSessionProviderActiveCalls).toEqual([[sessionId, true]])
    expect(injectContextDriftRemindersForSessions).toHaveBeenCalledTimes(1)
    expect(vi.mocked(injectContextDriftRemindersForSessions).mock.calls[0][1]).toEqual([sessionId])

    const result = response.result as { configOptions: Array<Record<string, unknown>> }
    expect(result.configOptions).toHaveLength(2)
    expect(result.configOptions[1]).toMatchObject({ id: 'model', currentValue: 'm3' })
  })

  it('applies a mode pick via set_config_option and emits a current_mode_update when idle', async () => {
    await sendRequestAndParse('session/load', { sessionId: 'existing-session' })

    const response = await sendRequestAndParse('session/set_config_option', {
      sessionId: 'existing-session',
      configId: 'mode',
      value: 'planner',
    })
    expect(response.error).toBeUndefined()
    expect(shared.setModeCalls).toEqual([['existing-session', 'planner']])

    const result = response.result as { configOptions: Array<Record<string, unknown>> }
    expect(result.configOptions[0]).toMatchObject({ id: 'mode', currentValue: 'planner' })

    expect(updates().at(-1)).toEqual({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 'existing-session',
        update: { sessionUpdate: 'current_mode_update', currentModeId: 'planner' },
      },
    })
    expect(injectContextDriftRemindersForSessions).not.toHaveBeenCalled()
  })

  it('rejects an unknown configId with -32602', async () => {
    const newResult = await sendRequestAndParse('session/new', { projectId: 'project-1' })
    const sessionId = (newResult.result as { sessionId: string }).sessionId
    const response = await sendRequestAndParse('session/set_config_option', {
      sessionId,
      configId: 'bogus',
      value: 'planner',
    })
    expect(response.error).toEqual({
      code: -32602,
      message: 'Invalid parameters',
      data: 'Unknown config option: bogus',
    })
  })

  it('rejects an unknown model value with -32602', async () => {
    const newResult = await sendRequestAndParse('session/new', { projectId: 'project-1' })
    const sessionId = (newResult.result as { sessionId: string }).sessionId
    const response = await sendRequestAndParse('session/set_config_option', {
      sessionId,
      configId: 'model',
      value: 'nope',
    })
    expect(response.error).toEqual({ code: -32602, message: 'Invalid parameters', data: 'Unknown model: nope' })
    expect(shared.setSessionProviderCalls).toHaveLength(0)
  })

  it('validates set_config_option parameters', async () => {
    const noSession = await sendRequestAndParse('session/set_config_option', {
      configId: 'mode',
      value: 'planner',
    })
    expect(noSession.error).toEqual({ code: -32602, message: 'Invalid parameters', data: 'sessionId is required' })

    const noConfig = await sendRequestAndParse('session/set_config_option', {
      sessionId: 'existing-session',
      value: 'planner',
    })
    expect(noConfig.error).toEqual({ code: -32602, message: 'Invalid parameters', data: 'configId is required' })

    const nonStringConfig = await sendRequestAndParse('session/set_config_option', {
      sessionId: 'existing-session',
      configId: 42,
      value: 'planner',
    })
    expect(nonStringConfig.error).toEqual({
      code: -32602,
      message: 'Invalid parameters',
      data: 'configId must be a string',
    })

    const noValue = await sendRequestAndParse('session/set_config_option', {
      sessionId: 'existing-session',
      configId: 'mode',
    })
    expect(noValue.error).toEqual({ code: -32602, message: 'Invalid parameters', data: 'value is required' })

    const nonStringValue = await sendRequestAndParse('session/set_config_option', {
      sessionId: 'existing-session',
      configId: 'mode',
      value: 42,
    })
    expect(nonStringValue.error).toEqual({
      code: -32602,
      message: 'Invalid parameters',
      data: 'value must be a string',
    })

    expect(shared.setModeCalls).toHaveLength(0)
    expect(shared.setSessionProviderCalls).toHaveLength(0)
  })

  it('returns -32002 when the session is not active for set_config_option', async () => {
    const response = await sendRequestAndParse('session/set_config_option', {
      sessionId: 'ghost',
      configId: 'mode',
      value: 'planner',
    })
    expect(response.error).toEqual({ code: -32002, message: 'Resource not found', data: { sessionId: 'ghost' } })
    expect(shared.setModeCalls).toHaveLength(0)
  })
})
