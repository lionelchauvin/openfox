// @vitest-environment node
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { createAcpServer } from './server.js'
import {
  loadServerAuthConfig,
  requiresAuth,
  hasPassword,
  verifyPassword,
  consumeLoginClaim,
  clearLoginClaim,
} from '../auth.js'
import type { Config, Provider } from '../../shared/types.js'

vi.mock('../auth.js', () => ({
  loadServerAuthConfig: vi.fn(async () => null),
  requiresAuth: vi.fn(() => false),
  hasPassword: vi.fn(() => false),
  verifyPassword: vi.fn(async () => false),
  consumeLoginClaim: vi.fn(async () => false),
  clearLoginClaim: vi.fn(async () => {}),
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

function makeProvider(id: string, name: string, isActive: boolean, apiKey?: string): Provider {
  return {
    id,
    name,
    url: `http://localhost:8000/${id}`,
    backend: 'vllm',
    models: [{ id: `${id}-model`, contextWindow: 8192, source: 'user' }],
    isActive,
    createdAt: '2026-01-01T00:00:00.000Z',
    ...(apiKey ? { apiKey } : {}),
  }
}

function makeConfig(providers: Provider[] = []): Config {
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
    providers,
  }
}

type AcpLine = Record<string, unknown>

describe('ACP Server - authentication', () => {
  let writeMock: ReturnType<typeof vi.fn>
  let originalStdoutWrite: typeof process.stdout.write
  let originalPassword: string | undefined

  const parseLines = (): AcpLine[] =>
    writeMock.mock.calls
      .map((call: unknown[]) => String(call[0]))
      .filter((line: string) => line.trim() !== '')
      .map((line: string) => JSON.parse(line) as AcpLine)

  const responseFor = (id: number): AcpLine | undefined => parseLines().find((line) => line.id === id)

  const notificationsFor = (method: string): AcpLine[] =>
    parseLines().filter((line) => line.method === method && line.id === undefined)

  async function startServer(providers: Provider[] = []): Promise<(line: string) => Promise<void>> {
    ;(globalThis as Record<string, unknown>).readlineHandler = undefined
    await createAcpServer(makeConfig(providers))
    return (globalThis as Record<string, unknown>).readlineHandler as (line: string) => Promise<void>
  }

  beforeEach(() => {
    originalStdoutWrite = process.stdout.write
    writeMock = vi.fn()
    process.stdout.write = writeMock as never
    originalPassword = process.env['OPENFOX_PASSWORD']
    vi.mocked(loadServerAuthConfig).mockResolvedValue(null)
    vi.mocked(requiresAuth).mockReturnValue(false)
    vi.mocked(hasPassword).mockReturnValue(false)
    vi.mocked(verifyPassword).mockResolvedValue(false)
    vi.mocked(consumeLoginClaim).mockResolvedValue(false)
  })

  afterEach(() => {
    process.stdout.write = originalStdoutWrite
    if (originalPassword === undefined) {
      delete process.env['OPENFOX_PASSWORD']
    } else {
      process.env['OPENFOX_PASSWORD'] = originalPassword
    }
    vi.clearAllMocks()
  })

  it('works without auth when no password is configured', async () => {
    const handler = await startServer()

    await handler(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize' }))
    await handler(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'session/list' }))
    await handler(JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'auth/status' }))
    await handler(JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'authenticate', params: { methodId: 'password' } }))

    const initialize = responseFor(1)
    expect(initialize?.result).toMatchObject({ protocolVersion: 1 })
    const result = initialize?.result as Record<string, unknown>
    expect(result.authMethods).toBeUndefined()
    expect((result.agentCapabilities as Record<string, unknown>).auth).toBeUndefined()

    expect(responseFor(2)?.error).toBeUndefined()
    expect(responseFor(2)?.result).toBeDefined()

    expect(responseFor(3)?.result).toEqual({ state: 'not_required' })

    expect(responseFor(4)?.error).toMatchObject({ code: -32600 })
  })

  it('requires authentication when a password is configured', async () => {
    vi.mocked(requiresAuth).mockReturnValue(true)
    vi.mocked(hasPassword).mockReturnValue(true)
    const handler = await startServer()

    await handler(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize' }))
    const result = responseFor(1)?.result as Record<string, unknown>
    const authMethods = result.authMethods as Array<{ id: string; name: string; description: string }>
    expect(authMethods).toEqual([{ id: 'password', name: expect.any(String), description: expect.any(String) }])
    expect(authMethods[0]?.description).toContain('OPENFOX_PASSWORD')
    expect((result.agentCapabilities as Record<string, unknown>).auth).toEqual({ status: {}, logout: {} })

    await handler(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'session/list' }))
    expect(responseFor(2)?.error).toEqual({
      code: -32000,
      message: 'Authentication required',
      data: expect.stringContaining('OPENFOX_PASSWORD'),
    })

    await handler(JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'auth/status' }))
    expect(responseFor(3)?.result).toEqual({ state: 'unauthenticated' })

    await handler(JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'authenticate', params: { methodId: 'password' } }))
    expect(responseFor(4)?.error).toMatchObject({
      code: -32000,
      data: expect.stringContaining('OPENFOX_PASSWORD is not set'),
    })

    process.env['OPENFOX_PASSWORD'] = 'wrong-password'
    vi.mocked(verifyPassword).mockResolvedValue(false)
    await handler(JSON.stringify({ jsonrpc: '2.0', id: 5, method: 'authenticate', params: { methodId: 'password' } }))
    expect(responseFor(5)?.error).toMatchObject({
      code: -32000,
      data: expect.stringContaining('Invalid password'),
    })
    expect(verifyPassword).toHaveBeenCalledWith('wrong-password')

    vi.mocked(verifyPassword).mockResolvedValue(true)
    await handler(JSON.stringify({ jsonrpc: '2.0', id: 6, method: 'authenticate', params: { methodId: 'password' } }))
    expect(responseFor(6)?.result).toEqual({})
    expect(notificationsFor('auth/status_update')).toContainEqual({
      jsonrpc: '2.0',
      method: 'auth/status_update',
      params: { state: 'authenticated' },
    })

    await handler(JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'session/list' }))
    expect(responseFor(7)?.error).toBeUndefined()
  })

  it('logout clears the authenticated state and gates session operations again', async () => {
    vi.mocked(requiresAuth).mockReturnValue(true)
    vi.mocked(hasPassword).mockReturnValue(true)
    vi.mocked(verifyPassword).mockResolvedValue(true)
    process.env['OPENFOX_PASSWORD'] = 'secret'
    const handler = await startServer()

    await handler(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize' }))
    await handler(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'authenticate', params: { methodId: 'password' } }))
    expect(responseFor(2)?.result).toEqual({})

    await handler(JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'logout' }))
    expect(responseFor(3)?.result).toEqual({})
    // The pending login claim is dropped so a reconnect cannot silently
    // re-authenticate right after logout
    expect(clearLoginClaim).toHaveBeenCalled()
    expect(notificationsFor('auth/status_update')).toContainEqual({
      jsonrpc: '2.0',
      method: 'auth/status_update',
      params: { state: 'unauthenticated' },
    })

    await handler(JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'auth/status' }))
    expect(responseFor(4)?.result).toEqual({ state: 'unauthenticated' })

    await handler(JSON.stringify({ jsonrpc: '2.0', id: 5, method: 'session/list' }))
    expect(responseFor(5)?.error).toMatchObject({ code: -32000 })
  })

  it('auto-authenticates at startup when OPENFOX_PASSWORD matches the stored password', async () => {
    vi.mocked(requiresAuth).mockReturnValue(true)
    vi.mocked(hasPassword).mockReturnValue(true)
    vi.mocked(verifyPassword).mockResolvedValue(true)
    process.env['OPENFOX_PASSWORD'] = 'secret'

    const handler = await startServer()
    expect(verifyPassword).toHaveBeenCalledWith('secret')

    await handler(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize' }))
    const result = responseFor(1)?.result as Record<string, unknown>
    // Auth capabilities are static: advertised even when the connection is
    // already authenticated, so clients can always discover auth methods
    expect(result.authMethods).toEqual([{ id: 'password', name: expect.any(String), description: expect.any(String) }])
    expect((result.agentCapabilities as Record<string, unknown>).auth).toEqual({ status: {}, logout: {} })

    await handler(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'auth/status' }))
    expect(responseFor(2)?.result).toEqual({ state: 'authenticated' })

    await handler(JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'session/list' }))
    expect(responseFor(3)?.error).toBeUndefined()
  })

  it('stays unauthenticated when OPENFOX_PASSWORD does not match', async () => {
    vi.mocked(requiresAuth).mockReturnValue(true)
    vi.mocked(hasPassword).mockReturnValue(true)
    vi.mocked(verifyPassword).mockResolvedValue(false)
    process.env['OPENFOX_PASSWORD'] = 'wrong'

    const handler = await startServer()

    await handler(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize' }))
    await handler(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'auth/status' }))
    expect(responseFor(2)?.result).toEqual({ state: 'unauthenticated' })
  })

  it('rejects unknown auth methods and missing methodId', async () => {
    vi.mocked(requiresAuth).mockReturnValue(true)
    vi.mocked(hasPassword).mockReturnValue(true)
    const handler = await startServer()

    await handler(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize' }))
    await handler(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'authenticate', params: {} }))
    expect(responseFor(2)?.error).toMatchObject({ code: -32602 })

    await handler(JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'authenticate', params: { methodId: 'token' } }))
    expect(responseFor(3)?.error).toMatchObject({ code: -32602 })
  })

  it('advertises the terminal auth method only when the client supports it', async () => {
    vi.mocked(requiresAuth).mockReturnValue(true)
    vi.mocked(hasPassword).mockReturnValue(true)
    const handler = await startServer()

    await handler(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize' }))
    const result = responseFor(1)?.result as Record<string, unknown>
    expect(result.authMethods).toEqual([{ id: 'password', name: expect.any(String), description: expect.any(String) }])

    await handler(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'initialize',
        params: { clientCapabilities: { auth: { terminal: true } } },
      }),
    )
    const resultWithTerminal = responseFor(2)?.result as Record<string, unknown>
    const methods = resultWithTerminal.authMethods as Array<Record<string, unknown>>
    expect(methods).toHaveLength(2)
    expect(methods[1]).toMatchObject({ id: 'terminal-login', type: 'terminal', args: ['--login'], env: {} })

    // Terminal methods must never be passed to authenticate (ACP spec)
    await handler(
      JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'authenticate', params: { methodId: 'terminal-login' } }),
    )
    expect(responseFor(3)?.error).toMatchObject({ code: -32602 })
  })

  it('authenticates via a recent interactive login claim', async () => {
    vi.mocked(requiresAuth).mockReturnValue(true)
    vi.mocked(hasPassword).mockReturnValue(true)
    vi.mocked(consumeLoginClaim).mockResolvedValue(true)
    const handler = await startServer()

    await handler(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize' }))
    await handler(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'auth/status' }))
    expect(responseFor(2)?.result).toEqual({ state: 'authenticated' })

    await handler(JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'session/list' }))
    expect(responseFor(3)?.error).toBeUndefined()
  })

  it('authenticate falls back to the login claim and points at openfox --login', async () => {
    vi.mocked(requiresAuth).mockReturnValue(true)
    vi.mocked(hasPassword).mockReturnValue(true)
    const handler = await startServer()

    await handler(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize' }))
    await handler(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'authenticate', params: { methodId: 'password' } }))
    expect(responseFor(2)?.error).toMatchObject({
      code: -32000,
      data: expect.stringContaining('openfox --login'),
    })

    vi.mocked(consumeLoginClaim).mockResolvedValue(true)
    await handler(JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'authenticate', params: { methodId: 'password' } }))
    expect(responseFor(3)?.result).toEqual({})
    expect(notificationsFor('auth/status_update')).toContainEqual({
      jsonrpc: '2.0',
      method: 'auth/status_update',
      params: { state: 'authenticated' },
    })
  })

  it('includes accounts in auth/status and status_update without secrets', async () => {
    vi.mocked(requiresAuth).mockReturnValue(true)
    vi.mocked(hasPassword).mockReturnValue(true)
    vi.mocked(verifyPassword).mockResolvedValue(true)
    process.env['OPENFOX_PASSWORD'] = 'secret'
    const handler = await startServer([
      makeProvider('p1', 'Provider One', true),
      makeProvider('p2', 'Provider Two', false, 'sk-secret-key'),
    ])

    await handler(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize' }))
    await handler(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'auth/status' }))
    expect(responseFor(2)?.result).toEqual({
      state: 'authenticated',
      accounts: [
        { label: 'Provider One', active: true },
        { label: 'Provider Two', active: false, description: expect.any(String) },
      ],
    })
    expect(JSON.stringify(responseFor(2)?.result)).not.toContain('sk-secret-key')

    await handler(JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'logout' }))
    expect(notificationsFor('auth/status_update')).toContainEqual({
      jsonrpc: '2.0',
      method: 'auth/status_update',
      params: {
        state: 'unauthenticated',
        accounts: [
          { label: 'Provider One', active: true },
          { label: 'Provider Two', active: false, description: expect.any(String) },
        ],
      },
    })
  })
})
