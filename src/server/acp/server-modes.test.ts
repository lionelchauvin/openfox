// @vitest-environment node
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { createAcpServer } from './server.js'
import { loadAllAgentsDefault } from '../agents/registry.js'
import type { Config } from '../../shared/types.js'

const shared = vi.hoisted(() => ({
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
  events: [
    { seq: 1, type: 'message.start', data: { messageId: 'm1', role: 'user', content: 'Hello' } },
    { seq: 2, type: 'mode.changed', data: { mode: 'builder', auto: false } },
    { seq: 3, type: 'message.start', data: { messageId: 'm2', role: 'user', content: 'Follow-up' } },
  ],
  setModeCalls: [] as Array<[string, string]>,
  createSessionCalls: [] as unknown[][],
  newSession: {
    id: 'new-session',
    projectId: 'project-1',
    workdir: '/workspace/project-one',
    mode: 'planner',
    metadata: { title: 'New Session' },
  },
  existingSession: {
    id: 'existing-session',
    projectId: 'project-1',
    workdir: '/workspace/project-one',
    mode: 'builder',
    phase: 'build',
    isRunning: false,
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-02T00:00:00Z',
    messages: [],
    criteria: [],
    contextWindows: [],
    executionState: null,
    metadata: { title: 'Existing Session' },
    metadataEntries: {},
  },
}))

vi.mock('../agents/registry.js', () => ({
  loadAllAgentsDefault: vi.fn(async () => shared.agents),
  getTopLevelAgents: (agents: Array<{ metadata: { subagent: boolean } }>) =>
    agents.filter((agent) => !agent.metadata.subagent),
}))

vi.mock('../events/store.js', () => ({
  initEventStore: vi.fn(),
  getEventStore: vi.fn(() => ({
    getEvents: () => shared.events,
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
      if (sessionId === 'existing-session') return shared.existingSession
      if (sessionId === 'new-session') return shared.newSession
      return null
    }
    createSession(...args: unknown[]) {
      shared.createSessionCalls.push(args)
      return shared.newSession
    }
    setMode(sessionId: string, toMode: string) {
      shared.setModeCalls.push([sessionId, toMode])
      const session = this.getSession(sessionId)
      if (session) {
        session.mode = toMode
      }
      return session
    }
    getProject(projectId: string) {
      return { id: projectId, workdir: '/workspace/project-one' }
    }
    getProjectWorkdir(sessionId: string) {
      const session = this.getSession(sessionId)
      return session ? (session as { workdir: string }).workdir : ''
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

describe('ACP server session modes', () => {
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
    requestCounter = 0
    ;(globalThis as Record<string, unknown>).readlineHandler = undefined
    writeMock = vi.fn()
    originalWrite = process.stdout.write
    process.stdout.write = writeMock as never
    shared.setModeCalls.length = 0
    shared.createSessionCalls.length = 0
    shared.newSession.mode = 'planner'
    shared.existingSession.mode = 'builder'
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

  it('returns modes in the session/new result', async () => {
    const response = await sendRequestAndParse('session/new', { projectId: 'project-1' })
    expect(response.error).toBeUndefined()

    const result = response.result as {
      sessionId: string
      modes: { currentModeId: string; availableModes: Array<Record<string, unknown>> }
    }
    expect(result.sessionId).toBe('new-session')
    expect(result.modes.currentModeId).toBe('planner')
    expect(result.modes.availableModes).toEqual([
      { id: 'planner', name: 'Planner', description: 'Plans tasks' },
      { id: 'builder', name: 'Builder' },
    ])

    expect(shared.setModeCalls).toHaveLength(0)
    expect(loadAllAgentsDefault).toHaveBeenCalledWith('/workspace/project-one')
  })

  it('applies an optional modeId on session/new', async () => {
    const response = await sendRequestAndParse('session/new', { projectId: 'project-1', modeId: 'builder' })
    expect(response.error).toBeUndefined()

    expect(shared.setModeCalls).toEqual([['new-session', 'builder']])
    const result = response.result as { modes: { currentModeId: string } }
    expect(result.modes.currentModeId).toBe('builder')
  })

  it('rejects an unknown modeId on session/new without creating a session', async () => {
    const response = await sendRequestAndParse('session/new', { projectId: 'project-1', modeId: 'explorer' })
    expect(response.error).toEqual({
      code: -32602,
      message: 'Invalid parameters',
      data: 'Invalid mode. Must be one of: planner, builder',
    })
    expect(shared.createSessionCalls).toHaveLength(0)
    expect(shared.setModeCalls).toHaveLength(0)
  })

  it('rejects a non-string modeId on session/new without creating a session', async () => {
    const response = await sendRequestAndParse('session/new', { projectId: 'project-1', modeId: 42 })
    expect(response.error).toEqual({
      code: -32602,
      message: 'Invalid parameters',
      data: 'modeId must be a string',
    })
    expect(shared.createSessionCalls).toHaveLength(0)
  })

  it('returns modes in the session/load result and skips mode events during replay', async () => {
    const response = await sendRequestAndParse('session/load', { sessionId: 'existing-session' })
    expect(response.error).toBeUndefined()

    const result = response.result as { modes: { currentModeId: string; availableModes: unknown[] } }
    expect(result.modes.currentModeId).toBe('builder')
    expect(result.modes.availableModes).toEqual([
      { id: 'planner', name: 'Planner', description: 'Plans tasks' },
      { id: 'builder', name: 'Builder' },
    ])

    const sessionUpdates = updates().map(
      (frame) => (frame.params as { update: { sessionUpdate: string } }).update.sessionUpdate,
    )
    expect(sessionUpdates).toEqual(['available_commands_update', 'user_message_chunk', 'user_message_chunk'])
  })

  it('returns modes in the session/resume result without replaying', async () => {
    const response = await sendRequestAndParse('session/resume', { sessionId: 'existing-session' })
    expect(response.error).toBeUndefined()

    const result = response.result as { modes: { currentModeId: string; availableModes: unknown[] } }
    expect(result.modes.currentModeId).toBe('builder')
    expect(result.modes.availableModes).toHaveLength(2)
    // Only the command advertisement is emitted — no history replay
    const sessionUpdates = updates().map(
      (frame) => (frame.params as { update: { sessionUpdate: string } }).update.sessionUpdate,
    )
    expect(sessionUpdates).toEqual(['available_commands_update'])
  })

  it('sets the mode and emits a current_mode_update when idle', async () => {
    await sendRequestAndParse('session/load', { sessionId: 'existing-session' })
    const response = await sendRequestAndParse('session/set_mode', {
      sessionId: 'existing-session',
      modeId: 'planner',
    })
    expect(response.error).toBeUndefined()
    expect(response.result).toEqual({})
    expect(shared.setModeCalls).toEqual([['existing-session', 'planner']])

    expect(updates()).toHaveLength(4)
    expect(updates().at(-1)).toEqual({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 'existing-session',
        update: { sessionUpdate: 'current_mode_update', currentModeId: 'planner' },
      },
    })
  })

  it('rejects an unknown modeId on session/set_mode', async () => {
    await sendRequestAndParse('session/load', { sessionId: 'existing-session' })
    const response = await sendRequestAndParse('session/set_mode', {
      sessionId: 'existing-session',
      modeId: 'explorer',
    })
    expect(response.error).toEqual({
      code: -32602,
      message: 'Invalid parameters',
      data: 'Invalid mode. Must be one of: planner, builder',
    })
    expect(shared.setModeCalls).toHaveLength(0)
    expect(updates()).toHaveLength(3)
  })

  it('validates session/set_mode parameters', async () => {
    await sendRequestAndParse('session/load', { sessionId: 'existing-session' })

    const noSession = await sendRequestAndParse('session/set_mode', { modeId: 'planner' })
    expect(noSession.error).toEqual({ code: -32602, message: 'Invalid parameters', data: 'sessionId is required' })

    const numericSession = await sendRequestAndParse('session/set_mode', { sessionId: 42, modeId: 'planner' })
    expect(numericSession.error).toEqual({
      code: -32602,
      message: 'Invalid parameters',
      data: 'sessionId is required',
    })

    const noMode = await sendRequestAndParse('session/set_mode', { sessionId: 'existing-session' })
    expect(noMode.error).toEqual({ code: -32602, message: 'Invalid parameters', data: 'modeId is required' })

    const numericMode = await sendRequestAndParse('session/set_mode', {
      sessionId: 'existing-session',
      modeId: 42,
    })
    expect(numericMode.error).toEqual({
      code: -32602,
      message: 'Invalid parameters',
      data: 'modeId must be a string',
    })

    expect(shared.setModeCalls).toHaveLength(0)
  })

  it('returns -32002 when the session is not active for session/set_mode', async () => {
    const response = await sendRequestAndParse('session/set_mode', { sessionId: 'ghost', modeId: 'planner' })
    expect(response.error).toEqual({ code: -32002, message: 'Resource not found', data: { sessionId: 'ghost' } })
    expect(shared.setModeCalls).toHaveLength(0)
  })
})
