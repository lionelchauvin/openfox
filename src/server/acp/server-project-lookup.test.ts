// @vitest-environment node
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { mkdtemp, mkdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createAcpServer } from './server.js'
import { createProject, getProjectByWorkdir } from '../db/projects.js'
import { setLogLevel } from '../utils/logger.js'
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
  return {
    providers: [makeProvider('p1', 'Provider One', ['m1'])],
    effectiveModel: { providerId: 'p1', model: 'm1' } as { providerId: string | null; model: string | null },
    agents: [
      {
        metadata: { id: 'planner', name: 'Planner', description: 'Plans tasks', subagent: false, allowedTools: [] },
        prompt: 'planner prompt',
      },
      {
        metadata: { id: 'builder', name: 'Builder', description: '', subagent: false, allowedTools: [] },
        prompt: 'builder prompt',
      },
    ],
    createSessionCalls: [] as Array<[string, string, string | null, string | null]>,
    reset() {
      shared.createSessionCalls.length = 0
      shared.providers.length = 1
      shared.providers[0] = makeProvider('p1', 'Provider One', ['m1'])
      shared.effectiveModel = { providerId: 'p1', model: 'm1' }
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
    getCurrentModel: vi.fn(() => undefined),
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

vi.mock('../session/manager.js', async () => {
  const { getProject: getProjectById } = await import('../db/projects.js')
  class MockSessionManager {
    sessions = new Map<string, Session>()
    constructor(_providerManager: unknown) {
      this.sessions.clear()
    }
    getSession(sessionId: string) {
      return this.sessions.get(sessionId) ?? null
    }
    createSession(projectId: string, title?: string, providerId?: string | null, providerModel?: string | null) {
      const project = getProjectById(projectId)
      const session = makeSession('new-session', projectId, project?.workdir ?? projectId)
      shared.createSessionCalls.push([projectId, title ?? 'New Session', providerId ?? null, providerModel ?? null])
      session.providerId = providerId ?? null
      session.providerModel = providerModel ?? null
      session.metadata.title = title ?? 'New Session'
      this.sessions.set(session.id, session)
      return session
    }
    setMode(sessionId: string, toMode: string) {
      const session = this.sessions.get(sessionId)
      if (session) session.mode = toMode as Session['mode']
      return session
    }
    setSessionProvider(
      sessionId: string,
      providerId: string | null,
      providerModel: string | null,
      _providerManual?: boolean,
      _reasoningEffort?: string | null,
    ) {
      const session = this.sessions.get(sessionId)
      if (session) {
        session.providerId = providerId
        session.providerModel = providerModel
      }
      return session
    }
    setSessionProviderActive(_sessionId: string, _active: boolean) {}
    resolveEffectiveProviderModel(sessionId: string) {
      const session = this.sessions.get(sessionId)
      if (session?.providerId && session.providerModel) {
        return { providerId: session.providerId, model: session.providerModel }
      }
      return shared.effectiveModel
    }
    getProject(projectId: string) {
      return getProjectById(projectId)
    }
    getProjectWorkdir(sessionId: string) {
      return this.sessions.get(sessionId)?.workdir ?? ''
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
  const makeSession = (id: string, projectId: string, workdir = projectId): Session => ({
    id,
    projectId,
    workdir,
    mode: 'builder' as Session['mode'],
    phase: 'build' as Session['phase'],
    isRunning: false,
    providerId: null,
    providerModel: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-02T00:00:00.000Z',
    messages: [],
    criteria: [],
    contextWindows: [],
    executionState: null,
    metadata: { title: 'Session', totalTokensUsed: 0, totalToolCalls: 0, iterationCount: 0 },
    metadataEntries: {},
  })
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

describe('ACP session/new project lookup from cwd', () => {
  let handler: ((line: string) => Promise<void>) | undefined
  let writeMock: ReturnType<typeof vi.fn>
  let originalWrite: typeof process.stdout.write
  let requestCounter = 0
  const tempDirs: string[] = []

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

  const mkTempDir = async (prefix: string) => {
    const dir = await mkdtemp(join(tmpdir(), prefix))
    tempDirs.push(dir)
    return dir
  }

  const startServer = async (overrides?: Partial<Config>) => {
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
      mcp: { servers: [] },
      workspace: { enabled: false },
      features: { enableMcpServers: false, enableMcpTools: false },
      ...overrides,
    } as Config)
    handler = (globalThis as Record<string, unknown>).readlineHandler as (line: string) => Promise<void>
    await handler(JSON.stringify({ jsonrpc: '2.0', id: 'acp-init', method: 'initialize' }))
  }

  beforeEach(() => {
    shared.reset()
    setLogLevel('error')
    requestCounter = 0
    ;(globalThis as Record<string, unknown>).readlineHandler = undefined
    writeMock = vi.fn()
    originalWrite = process.stdout.write
    process.stdout.write = writeMock as never
  })

  afterEach(async () => {
    process.stdout.write = originalWrite
    vi.clearAllMocks()
    for (const dir of tempDirs.splice(0)) {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('uses the database project id when cwd matches a registered project', async () => {
    await startServer()
    const cwd = await mkTempDir('acp-lookup-known-')
    const project = createProject('Lookup Project', cwd)

    const response = await sendRequestAndParse('session/new', { cwd })

    expect(response.error).toBeUndefined()
    expect(response.result).toMatchObject({ sessionId: 'new-session' })
    expect(shared.createSessionCalls).toEqual([[project.id, 'New Session', null, null]])
  })

  it('resolves a registered project through client/server workspace mapping', async () => {
    const clientRoot = await mkTempDir('acp-lookup-client-')
    const serverRoot = await mkTempDir('acp-lookup-server-')
    const clientProj = join(clientRoot, 'proj')
    const serverProj = join(serverRoot, 'proj')
    await mkdir(serverProj, { recursive: true })
    await startServer({ clientWorkspace: clientRoot, serverWorkspace: serverRoot })
    const project = createProject('Mapped Project', serverProj)

    const response = await sendRequestAndParse('session/new', { cwd: clientProj })

    expect(response.error).toBeUndefined()
    expect(response.result).toMatchObject({ sessionId: 'new-session' })
    expect(shared.createSessionCalls).toEqual([[project.id, 'New Session', null, null]])
  })

  it('auto-registers an existing mapped server directory', async () => {
    const clientRoot = await mkTempDir('acp-lookup-client-')
    const serverRoot = await mkTempDir('acp-lookup-server-')
    const clientProj = join(clientRoot, 'proj')
    const serverProj = join(serverRoot, 'proj')
    await mkdir(serverProj, { recursive: true })
    await startServer({ clientWorkspace: clientRoot, serverWorkspace: serverRoot })

    const response = await sendRequestAndParse('session/new', { cwd: clientProj })

    expect(response.error).toBeUndefined()
    expect(response.result).toMatchObject({ sessionId: 'new-session' })
    expect(shared.createSessionCalls).toHaveLength(1)
    const [projectId] = shared.createSessionCalls[0] ?? []
    const project = getProjectByWorkdir(serverProj)
    expect(projectId).not.toBe(serverProj)
    expect(project?.id).toBe(projectId)
    expect(project?.workdir).toBe(serverProj)
    expect(getProjectByWorkdir(clientProj)).toBeNull()
  })

  it('normalizes a trailing slash before project lookup and registration', async () => {
    await startServer()
    const cwd = await mkTempDir('acp-lookup-normalized-')
    const project = createProject('Normalized Project', cwd)

    const response = await sendRequestAndParse('session/new', { cwd: `${cwd}/` })

    expect(response.error).toBeUndefined()
    expect(shared.createSessionCalls).toEqual([[project.id, 'New Session', null, null]])
    expect(getProjectByWorkdir(`${cwd}/`)).toBeNull()
  })

  it('rejects a registered project whose workdir is missing', async () => {
    await startServer()
    const cwd = await mkTempDir('acp-lookup-deleted-')
    createProject('Deleted Project', cwd)
    await rm(cwd, { recursive: true })

    const response = await sendRequestAndParse('session/new', { cwd })

    expect(response.error).toMatchObject({ code: -32602, data: 'Project directory not found' })
    expect(shared.createSessionCalls).toEqual([])
  })

  it('rejects a missing directory without creating a session', async () => {
    const clientRoot = await mkTempDir('acp-lookup-client-')
    const serverRoot = await mkTempDir('acp-lookup-server-')
    const clientProj = join(clientRoot, 'missing')
    const serverProj = join(serverRoot, 'missing')
    await startServer({ clientWorkspace: clientRoot, serverWorkspace: serverRoot })

    const response = await sendRequestAndParse('session/new', { cwd: clientProj })

    expect(response.error).toMatchObject({ code: -32602, data: 'Project directory not found' })
    expect(shared.createSessionCalls).toEqual([])
    expect(getProjectByWorkdir(serverProj)).toBeNull()
  })

  it('does not accept a filesystem path as projectId', async () => {
    await startServer()
    const cwd = await mkTempDir('acp-lookup-path-')

    const response = await sendRequestAndParse('session/new', { projectId: cwd })

    expect(response.error).toMatchObject({ code: -32602, data: 'Project not found' })
    expect(shared.createSessionCalls).toEqual([])
  })

  it('rejects session/new without projectId or cwd', async () => {
    await startServer()

    const response = await sendRequestAndParse('session/new', {})

    expect(response.error).toMatchObject({ code: -32602, data: 'projectId or cwd is required' })
  })
})
