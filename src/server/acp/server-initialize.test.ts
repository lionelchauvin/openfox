// @vitest-environment node
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { createAcpServer } from './server.js'
import type { Config } from '../../shared/types.js'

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

function makeConfig(): Config {
  return {
    llm: {
      baseUrl: 'http://localhost:8000/v1',
      model: 'test-model',
      timeout: 300000,
      idleTimeout: 300000,
      backend: 'vllm',
    },
    context: {
      maxTokens: 4096,
      compactionThreshold: 0.85,
      compactionTarget: 0.6,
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
  }
}

describe('ACP Server - initialize handshake', () => {
  let handler: ((line: string) => Promise<void>) | undefined
  let writeMock: ReturnType<typeof vi.fn>
  let originalStdoutWrite: typeof process.stdout.write

  const parseLines = (): Array<Record<string, unknown>> =>
    writeMock.mock.calls
      .map((call: unknown[]) => String(call[0]))
      .filter((line: string) => line.trim() !== '')
      .map((line: string) => JSON.parse(line) as Record<string, unknown>)

  beforeEach(async () => {
    ;(globalThis as Record<string, unknown>).readlineHandler = undefined
    originalStdoutWrite = process.stdout.write
    writeMock = vi.fn()
    process.stdout.write = writeMock as never
    await createAcpServer(makeConfig())
    handler = (globalThis as Record<string, unknown>).readlineHandler as (line: string) => Promise<void>
  })

  afterEach(() => {
    process.stdout.write = originalStdoutWrite
    vi.clearAllMocks()
  })

  it('responds with protocolVersion 1 and agentInfo', async () => {
    await handler!(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize' }))

    const response = parseLines().at(-1) as { result?: Record<string, unknown> }
    expect(response.result).toBeDefined()
    expect(response.result?.protocolVersion).toBe(1)
    expect(response.result?.agentInfo).toEqual({ name: 'OpenFox', version: expect.any(String) })
    expect(response.result?.serverInfo).toBeUndefined()
  })

  it('advertises promptCapabilities for image, audio and embeddedContext', async () => {
    await handler!(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize' }))

    const response = parseLines().at(-1) as { result?: { agentCapabilities?: Record<string, unknown> } }
    expect(response.result?.agentCapabilities?.promptCapabilities).toEqual({
      image: true,
      audio: true,
      embeddedContext: true,
    })
  })

  it('rejects requests with an id before initialize with -32600', async () => {
    await handler!(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'session/new', params: { projectId: 'p1' } }))

    const response = parseLines().at(-1) as { error?: { code: number; message: string; data?: unknown } }
    expect(response.error).toBeDefined()
    expect(response.error?.code).toBe(-32600)
    expect(response.error?.message).toBe('Invalid Request')
    expect(response.error?.data).toBe('Connection is not initialized')
  })

  it('does not gate notifications sent before initialize', async () => {
    await handler!(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'x' } }))

    expect(writeMock).not.toHaveBeenCalled()
  })

  it('accepts requests after initialize', async () => {
    await handler!(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize' }))
    await handler!(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'session/list' }))

    const response = parseLines().at(-1) as { error?: unknown; result?: Record<string, unknown> }
    expect(response.error).toBeUndefined()
    expect(response.result).toBeDefined()
  })
})
