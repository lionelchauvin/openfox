// @vitest-environment node
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { createAcpServer } from './server.js'
import { loadAllCommands } from '../commands/registry.js'
import type { Config } from '../../shared/types.js'

const shared = vi.hoisted(() => ({
  // Deterministic command set so the advertised frame and slash resolution are
  // independent of the real ~/.config directory.
  commands: [
    {
      metadata: { id: 'plan', name: 'Plan', description: 'Plan a feature', agentMode: 'builder' },
      prompt: 'Plan the {{feature}} feature thoroughly',
    },
    { metadata: { id: 'init', name: 'Init' }, prompt: 'Read the codebase' },
  ],
  queueMessageCalls: [] as unknown[][],
  setModeCalls: [] as Array<[string, string]>,
}))

vi.mock('../commands/registry.js', () => ({
  loadAllCommands: vi.fn(async () => shared.commands),
  findCommandById: (commandId: string, commands: Array<{ metadata: { id: string } }>) =>
    commands.find((command) => command.metadata.id === commandId),
}))

vi.mock('../workflows/registry.js', () => ({
  loadAllWorkflows: vi.fn(async () => []),
  findWorkflowById: () => undefined,
}))

vi.mock('../events/store.js', () => ({
  initEventStore: vi.fn(),
  getEventStore: vi.fn(() => ({
    getEvents: () => [],
    subscribe: () => ({
      iterator: {
        [Symbol.asyncIterator]() {
          return this
        },
        next: () => Promise.resolve({ value: undefined, done: true }),
        return() {
          return Promise.resolve({ value: undefined, done: true })
        },
      },
      unsubscribe: () => {},
    }),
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
    getProject(projectId: string) {
      return { id: projectId, workdir: '/tmp/test' }
    }
    createSession(projectId: string, title?: string) {
      return {
        id: 'session-1',
        projectId,
        workdir: '/tmp/test',
        title: title ?? 'New Session',
        isRunning: false,
      }
    }
    getSession(sessionId: string) {
      return { id: sessionId, isRunning: false }
    }
    getProjectWorkdir(_sessionId: string) {
      return '/tmp/test'
    }
    queueMessage(...args: unknown[]) {
      shared.queueMessageCalls.push(args)
    }
    setMode(sessionId: string, modeId: string) {
      shared.setModeCalls.push([sessionId, modeId])
      return { id: sessionId, isRunning: false }
    }
    addMessage() {}
    drainAsapMessages() {
      return []
    }
    clearMessageQueue() {}
    setRunning() {}
    resolveEffectiveProviderModel() {
      return { providerId: null, model: null }
    }
    listSessions() {
      return []
    }
  }
  return { SessionManager: MockSessionManager }
})

vi.mock('../agents/registry.js', () => ({
  loadAllAgentsDefault: vi.fn(async () => [
    {
      metadata: { id: 'planner', name: 'Planner', description: 'Plans', subagent: false, allowedTools: [] },
      prompt: '',
    },
    { metadata: { id: 'builder', name: 'Builder', description: '', subagent: false, allowedTools: [] }, prompt: '' },
  ]),
  getTopLevelAgents: (agents: Array<{ metadata: { subagent: boolean } }>) =>
    agents.filter((agent) => !agent.metadata.subagent),
}))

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

describe('ACP server available command advertisement', () => {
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

  const commandFrame = () => {
    const frame = parseLines()
      .filter((line) => (line as Record<string, unknown>).method === 'session/update')
      .map((line) => (line as { params: { update: Record<string, unknown> } }).params.update)
      .find((update) => update.sessionUpdate === 'available_commands_update')
    return frame as { sessionUpdate: 'available_commands_update'; availableCommands: unknown[] } | undefined
  }

  beforeEach(async () => {
    requestCounter = 0
    shared.queueMessageCalls.length = 0
    shared.setModeCalls.length = 0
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

  it('advertises the session commands after session/new', async () => {
    const response = await sendRequestAndParse('session/new', { projectId: 'project-1' })
    expect(response.error).toBeUndefined()

    const frame = commandFrame()
    expect(frame).toBeDefined()
    expect(frame?.availableCommands).toEqual([
      { name: 'plan', description: 'Plan a feature', input: { hint: 'feature' } },
      { name: 'init', description: 'Init' },
    ])
  })

  it('expands a slash command to the prompt template and marks the turn as a command', async () => {
    await sendRequestAndParse('session/new', { projectId: 'project-1' })

    const response = await sendRequestAndParse('session/prompt', { sessionId: 'session-1', content: '/plan Auth' })
    expect(response.error).toBeUndefined()
    expect(response.result).toEqual({ stopReason: 'end_turn' })

    // [sessionId, mode, content, attachments, messageKind]
    expect(shared.queueMessageCalls).toEqual([
      ['session-1', 'asap', 'Plan the Auth feature thoroughly', undefined, 'command'],
    ])
    // The command's agentMode is applied server-side like task seeding does
    expect(shared.setModeCalls).toEqual([['session-1', 'builder']])
  })

  it('keeps a non-slash prompt as plain chat', async () => {
    await sendRequestAndParse('session/new', { projectId: 'project-1' })

    await sendRequestAndParse('session/prompt', { sessionId: 'session-1', content: 'Hello there' })

    expect(shared.queueMessageCalls).toEqual([['session-1', 'asap', 'Hello there', undefined, 'chat']])
    expect(shared.setModeCalls).toEqual([])
  })

  it('degrades an unknown slash id to plain chat', async () => {
    await sendRequestAndParse('session/new', { projectId: 'project-1' })

    await sendRequestAndParse('session/prompt', { sessionId: 'session-1', content: '/nope arg' })

    expect(shared.queueMessageCalls).toEqual([['session-1', 'asap', '/nope arg', undefined, 'chat']])
  })

  it('degrades a slash command with unfilled placeholders to plain chat', async () => {
    await sendRequestAndParse('session/new', { projectId: 'project-1' })

    // The plan command's {{feature}} placeholder is not filled, so the raw
    // prompt is used unchanged
    await sendRequestAndParse('session/prompt', { sessionId: 'session-1', content: '/plan' })

    expect(shared.queueMessageCalls).toEqual([['session-1', 'asap', '/plan', undefined, 'chat']])
    expect(shared.setModeCalls).toEqual([])
  })

  it('still establishes a session when command loading fails, skipping the advertisement frame', async () => {
    vi.mocked(loadAllCommands).mockRejectedValueOnce(new Error('commands unreadable'))

    const response = await sendRequestAndParse('session/new', { projectId: 'project-1' })
    expect(response.error).toBeUndefined()
    expect(commandFrame()).toBeUndefined()
  })

  it('degrades to the raw content when slash resolution fails', async () => {
    await sendRequestAndParse('session/new', { projectId: 'project-1' })
    vi.mocked(loadAllCommands).mockRejectedValueOnce(new Error('commands unreadable'))

    const response = await sendRequestAndParse('session/prompt', { sessionId: 'session-1', content: '/plan Auth' })
    expect(response.error).toBeUndefined()
    expect(response.result).toEqual({ stopReason: 'end_turn' })

    expect(shared.queueMessageCalls).toEqual([['session-1', 'asap', '/plan Auth', undefined, 'chat']])
    expect(shared.setModeCalls).toEqual([])
  })
})
