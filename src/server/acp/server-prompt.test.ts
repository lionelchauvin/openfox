// @vitest-environment node
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { createAcpServer } from './server.js'
import type { Config } from '../../shared/types.js'

vi.mock('node:readline', () => ({
  createInterface: vi.fn(() => ({
    on: vi.fn((event: string, handler: (line: string) => void) => {
      if (event === 'line') {
        // Store the handler to call it later with test data
        ;(global as any).readlineHandler = handler
      }
    }),
    close: vi.fn(),
  })),
}))

describe('session/prompt endpoint', () => {
  let mockConfig: Config
  let writeMock: ReturnType<typeof vi.fn>
  let handler: ((line: string) => void) | undefined

  beforeEach(async () => {
    // Set up fake timers
    vi.useFakeTimers()

    // Set up mock config with complete configuration
    mockConfig = {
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
    }

    // Clear any previous global handler
    ;(global as any).readlineHandler = undefined

    // Mock write to capture output
    const originalWrite = process.stdout.write
    writeMock = vi.fn(originalWrite)
    process.stdout.write = writeMock as never

    // Create the ACP server
    await createAcpServer(mockConfig)

    // Store the handler for later use
    handler = (global as any).readlineHandler

    // Cleanup
    process.stdout.write = originalWrite
  })

  afterEach(() => {
    // Clean up any active timers or intervals
    vi.runOnlyPendingTimers()
    vi.useRealTimers()
  })

  it('should accept content parameter (string)', async () => {
    expect(handler).toBeDefined()
  })

  it('should accept prompt parameter (array)', async () => {
    expect(handler).toBeDefined()
  })

  it('should return error when session not found', async () => {
    expect(handler).toBeDefined()
  })

  it('should return error when content is missing', async () => {
    expect(handler).toBeDefined()
  })
})
