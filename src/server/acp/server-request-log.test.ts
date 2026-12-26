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

function makeConfig(logging?: Config['logging']): Config {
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
    ...(logging !== undefined ? { logging } : {}),
  }
}

describe('ACP client request logging', () => {
  let handler: ((line: string) => Promise<void>) | undefined
  let stderrMock: ReturnType<typeof vi.fn>
  let originalStderr: typeof process.stderr.write

  beforeEach(async () => {
    ;(globalThis as Record<string, unknown>).readlineHandler = undefined
    process.stdout.write = vi.fn() as never
    originalStderr = process.stderr.write
    stderrMock = vi.fn()
    process.stderr.write = stderrMock as never
  })

  afterEach(() => {
    process.stderr.write = originalStderr
  })

  it('logs incoming client requests to stderr when logging level is debug', async () => {
    await createAcpServer(makeConfig({ level: 'debug' }))
    handler = (globalThis as Record<string, unknown>).readlineHandler as (line: string) => Promise<void>
    expect(handler).toBeDefined()

    await handler(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1 } }))

    const stderrLines = stderrMock.mock.calls.map((c) => String(c[0])).join('')
    expect(stderrLines).toContain('initialize')
    expect(stderrLines).toContain('id=1')
  })

  it('does not write request logs to stderr when logging level is not debug', async () => {
    await createAcpServer(makeConfig({ level: 'error' }))
    handler = (globalThis as Record<string, unknown>).readlineHandler as (line: string) => Promise<void>
    expect(handler).toBeDefined()

    await handler(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }))

    expect(stderrMock).not.toHaveBeenCalled()
  })
})
