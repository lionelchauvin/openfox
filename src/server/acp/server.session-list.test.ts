import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { createAcpServer } from './server.js'

// Mock database interface
const mockDb = {
  prepare: () => mockDb,
  get: () => mockDb,
  all: () => [],
  run: () => mockDb,
  exec: () => mockDb,
  transaction: () => Promise.resolve(),
}

// Mock provider manager
const mockProviderManager = {
  getLLMClient: () => ({
    getBackend: () => 'vllm',
    getModel: () => 'test-model',
  }),
  getActiveProviderId: () => 'test',
  getActiveProvider: () => ({ name: 'Test Provider' }),
}

// Mock modules at the top level
vi.mock('node:readline', () => {
  let lineListeners: Array<(line: string) => void> = []
  let _stdoutWrite: (chunk: string | Uint8Array, encoding?: any) => boolean = () => true

  return {
    createInterface: (_options: any) => {
      return {
        on: (event: string, listener: (line: string) => void) => {
          if (event === 'line') {
            lineListeners.push(listener)
            ;(globalThis as Record<string, unknown>).readlineHandler = listener
          }
        },
        // Add custom emitLine method for testing
        emitLine: (line: string) => {
          lineListeners.forEach((listener) => listener(line))
        },
      } as any
    },
    // Reset all registered line listeners so each test talks to its own server
    resetLines: () => {
      lineListeners = []
    },
    // Expose stdout write for testing
    setStdoutWrite: (fn: (chunk: string | Uint8Array, encoding?: any) => boolean) => {
      _stdoutWrite = fn
    },
    getStdoutWrite: () => _stdoutWrite,
  }
})

vi.mock('./provider-manager.js', () => ({
  createProviderManager: vi.fn(() => mockProviderManager),
}))

vi.mock('../session/manager.js', () => {
  class MockSessionManager {
    constructor(_providerManager: any) {
      // Store provider manager if needed
    }

    listSessions() {
      return [
        {
          id: 'session-1',
          title: 'Session 1',
          projectId: 'project-1',
          providerId: 'provider-1',
          providerModel: 'model-1',
          isRunning: false,
          phase: 'build',
          workdir: '/workspace/project-one',
          createdAt: '2026-01-01T00:00:00Z',
          updatedAt: '2026-01-02T00:00:00Z',
        },
        {
          id: 'session-2',
          title: 'Session 2',
          projectId: 'project-1',
          providerId: 'provider-1',
          providerModel: 'model-1',
          isRunning: true,
          phase: 'build',
          workdir: '/other/place',
          createdAt: '2026-01-01T00:00:00Z',
          updatedAt: '2026-01-03T00:00:00Z',
        },
        {
          id: 'session-3',
          title: 'Session 3',
          projectId: 'project-1',
          providerId: 'provider-1',
          providerModel: 'model-1',
          isRunning: false,
          phase: 'build',
          workdir: '/workspaces/bar',
          createdAt: '2026-01-01T00:00:00Z',
          updatedAt: '2026-01-04T00:00:00Z',
        },
      ]
    }
    getSession() {
      return null
    }
    createSession() {
      return {
        id: 'new-session',
        metadata: { title: 'New Session' },
        projectId: 'project-1',
        providerId: 'provider-1',
        providerModel: 'model-1',
        isRunning: false,
        phase: 'build',
      }
    }
    deleteSession() {}
    renameSession() {}
    setRunning() {}
    setMode() {}
    setPhase() {}
    queueMessage() {}
    drainAsapMessages() {
      return []
    }
    clearMessageQueue() {}
    getProject() {
      return { id: 'project-1', workdir: '/test/workdir', mcpOverrides: {} }
    }
    getProjectWorkdir() {
      return '/tmp/test'
    }
  }
  return {
    SessionManager: MockSessionManager,
  }
})

vi.mock('./mcp/index.js', () => {
  class MockMcpManager {
    getAllServers() {
      return {}
    }
  }
  return {
    McpManager: MockMcpManager,
  }
})

vi.mock('./tools/mcp-config.js', () => ({
  setMcpManagerForTools: vi.fn(),
}))

vi.mock('./db/index.js', () => ({
  initDatabase: vi.fn(() => mockDb),
}))

vi.mock('./events/store.js', () => ({
  initEventStore: vi.fn(),
  getEventStore: vi.fn(() => ({
    getEvents: () => [],
  })),
}))

vi.mock('./events/session.js', () => ({
  emitUserMessage: vi.fn(),
}))

describe('ACP Server - session/list', () => {
  let responses: any[] = []
  let originalStdoutWrite: any

  beforeEach(async () => {
    // Store original process.stdout.write
    originalStdoutWrite = process.stdout.write.bind(process.stdout)

    // Mock process.stdout.write to capture responses
    process.stdout.write = function (chunk: string | Uint8Array, _encoding?: any): boolean {
      if (typeof chunk === 'string') {
        try {
          const parsed = JSON.parse(chunk)
          if (parsed.result !== undefined || parsed.error !== undefined) {
            responses.push(parsed)
          }
        } catch {
          // Ignore non-JSON chunks
        }
      }
      return true
    }

    // Only this test's server should answer requests
    const { resetLines } = (await import('node:readline')) as any
    resetLines()

    // Create the server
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
    })

    const handler = (globalThis as Record<string, unknown>).readlineHandler as (line: string) => Promise<void>
    await handler(JSON.stringify({ jsonrpc: '2.0', id: 'acp-init', method: 'initialize' }))
  })

  afterEach(() => {
    // Restore original process.stdout.write
    process.stdout.write = originalStdoutWrite

    vi.clearAllMocks()
    vi.clearAllTimers()
  })

  it('should return all sessions from database in session/list RPC', async () => {
    // Get the readline module to emit a line
    const readline = await import('node:readline')

    // Emit a session/list request
    readline.createInterface({} as any).emitLine(
      JSON.stringify({
        jsonrpc: '2.0' as const,
        id: 1,
        method: 'session/list' as const,
      }),
    )

    // Wait a bit for async processing
    await new Promise((resolve) => setTimeout(resolve, 100))

    // Check that we got a response with all sessions
    const listResponse = responses.find((r) => r.id === 1)
    expect(listResponse).toBeDefined()
    expect(listResponse?.result).toBeDefined()
    expect(listResponse?.result.sessions).toBeDefined()
    expect(listResponse?.result.sessions.length).toBe(3)
    expect(listResponse?.result.sessions[0].title).toBe('Session 1')
    expect(listResponse?.result.sessions[1].title).toBe('Session 2')
  })

  it('should return sessionId, updatedAt, and cwd with clientWorkspace reverse mapping', async () => {
    const readline = await import('node:readline')

    readline.createInterface({} as any).emitLine(
      JSON.stringify({
        jsonrpc: '2.0' as const,
        id: 2,
        method: 'session/list' as const,
      }),
    )

    await new Promise((resolve) => setTimeout(resolve, 100))

    const listResponse = responses.find((r) => r.id === 2)
    const sessions = listResponse?.result.sessions
    expect(sessions.length).toBe(3)

    const first = sessions[0]
    expect(first.sessionId).toBe('session-1')
    expect(first.id).toBeUndefined()
    expect(first.updatedAt).toBe('2026-01-02T00:00:00Z')
    // clientWorkspace is '/tmp/test' in this config; workdir '/workspace/project-one'
    // must be reverse-mapped to '/tmp/test/project-one'
    expect(first.cwd).toBe('/tmp/test/project-one')
    expect(first._meta).toEqual({
      projectId: 'project-1',
      providerId: 'provider-1',
      providerModel: 'model-1',
      isRunning: false,
      phase: 'build',
    })

    const second = sessions[1]
    expect(second.sessionId).toBe('session-2')
    expect(second.updatedAt).toBe('2026-01-03T00:00:00Z')
    // workdir not under /workspace is returned unchanged
    expect(second.cwd).toBe('/other/place')

    const third = sessions[2]
    expect(third.sessionId).toBe('session-3')
    // similar-looking prefix (/workspaces) must not be reverse-mapped
    expect(third.cwd).toBe('/workspaces/bar')
  })
})

describe('ACP Server - session/list without clientWorkspace', () => {
  let responses: any[] = []
  let originalStdoutWrite: any

  beforeEach(async () => {
    originalStdoutWrite = process.stdout.write.bind(process.stdout)

    process.stdout.write = function (chunk: string | Uint8Array, _encoding?: any): boolean {
      if (typeof chunk === 'string') {
        try {
          const parsed = JSON.parse(chunk)
          if (parsed.result !== undefined || parsed.error !== undefined) {
            responses.push(parsed)
          }
        } catch {
          // Ignore non-JSON chunks
        }
      }
      return true
    }

    // Only this test's server should answer requests
    const { resetLines } = (await import('node:readline')) as any
    resetLines()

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
      workdir: '/workspace/no-client-ws',
    })

    const handler = (globalThis as Record<string, unknown>).readlineHandler as (line: string) => Promise<void>
    await handler(JSON.stringify({ jsonrpc: '2.0', id: 'acp-init', method: 'initialize' }))
  })

  afterEach(() => {
    process.stdout.write = originalStdoutWrite
    vi.clearAllMocks()
    vi.clearAllTimers()
  })

  it('should return raw workdir as cwd when clientWorkspace is not set', async () => {
    const readline = await import('node:readline')

    readline.createInterface({} as any).emitLine(
      JSON.stringify({
        jsonrpc: '2.0' as const,
        id: 10,
        method: 'session/list' as const,
      }),
    )

    await new Promise((resolve) => setTimeout(resolve, 100))

    const listResponse = responses.find((r) => r.id === 10)
    expect(listResponse).toBeDefined()
    const sessions = listResponse.result.sessions
    expect(sessions.length).toBe(3)
    expect(sessions[0].sessionId).toBe('session-1')
    expect(sessions[0].id).toBeUndefined()
    expect(sessions[0].updatedAt).toBe('2026-01-02T00:00:00Z')
    expect(sessions[0].cwd).toBe('/workspace/project-one')
    expect(sessions[1].sessionId).toBe('session-2')
    expect(sessions[1].id).toBeUndefined()
    expect(sessions[1].updatedAt).toBe('2026-01-03T00:00:00Z')
    expect(sessions[1].cwd).toBe('/other/place')
    expect(sessions[2].sessionId).toBe('session-3')
    expect(sessions[2].id).toBeUndefined()
    expect(sessions[2].updatedAt).toBe('2026-01-04T00:00:00Z')
    // similar-looking prefixes must not be mapped
    expect(sessions[2].cwd).toBe('/workspaces/bar')
  })
})
