// @vitest-environment node
import { describe, it, expect, vi } from 'vitest'
import { createSessionLLMResolver, resolveGlobalStatsIdentity } from './session-llm.js'
import type { LLMClientWithModel } from '../llm/client.js'
import type { Provider, ProviderBackend, Session } from '../../shared/types.js'

function makeClient(model: string, reasoningEffort?: string): LLMClientWithModel {
  return {
    getBackend: () => 'vllm',
    getModel: () => model,
    getReasoningEffort: () => reasoningEffort,
  } as unknown as LLMClientWithModel
}

function makeProvider(id: string, name = id, models: string[], backend: ProviderBackend = 'vllm'): Provider {
  return {
    id,
    name,
    url: `http://localhost:8000/${id}`,
    backend,
    models: models.map((m) => ({ id: m, contextWindow: 8192, source: 'user' })),
    isActive: false,
    createdAt: '2026-01-01T00:00:00.000Z',
  }
}

function makeDeps(options: {
  effective?: { providerId: string | null; model: string | null; reasoningEffort?: string }
  providers?: Provider[]
  createClientModel?: string
  createClientResult?: LLMClientWithModel | undefined
  session?: { providerId: string | null; providerModel: string | null }
}) {
  const sessionClient =
    options.createClientResult === undefined
      ? makeClient(options.createClientModel ?? 'session-model')
      : options.createClientResult
  const globalClient = makeClient('global-model')
  const activeProvider = makeProvider('active', 'Active Provider', ['global-model'])
  const deps = {
    getLLMClient: vi.fn(() => globalClient),
    getActiveProvider: vi.fn(() => activeProvider),
    sessionManager: {
      resolveEffectiveProviderModel: vi.fn(() => options.effective ?? { providerId: null, model: null }),
      getSession: vi.fn(() => (options.session ?? null) as Session | null),
      setSessionProvider: vi.fn(),
      setSessionProviderActive: vi.fn(),
    },
    providerManager: {
      getProviders: vi.fn(() => options.providers ?? []),
      resolveModel: vi.fn((_providerId: string, model?: string) => model),
      createClient: vi.fn(
        (_providerId: string, _model: string, _effort?: string): LLMClientWithModel | undefined => sessionClient,
      ),
    },
  }
  return {
    deps,
    globalClient,
    sessionClient,
    calls: {
      resolveEffectiveProviderModel: deps.sessionManager.resolveEffectiveProviderModel,
      getSession: deps.sessionManager.getSession,
      setSessionProvider: deps.sessionManager.setSessionProvider,
      setSessionProviderActive: deps.sessionManager.setSessionProviderActive,
      getProviders: deps.providerManager.getProviders,
      resolveModel: deps.providerManager.resolveModel,
      createClient: deps.providerManager.createClient,
      getLLMClient: deps.getLLMClient,
    },
  }
}

describe('resolveGlobalStatsIdentity', () => {
  it('resolves identity from the global client and active provider', () => {
    const client = makeClient('global-model', 'high')
    const provider = makeProvider('active', 'Active Provider', ['global-model'])

    const identity = resolveGlobalStatsIdentity(client, () => provider)

    expect(identity).toEqual({
      providerId: 'active',
      providerName: 'Active Provider',
      backend: 'vllm',
      model: 'global-model',
      reasoningEffort: 'high',
    })
  })
})

describe('createSessionLLMResolver', () => {
  it('falls back to the global client when there is no effective session provider', () => {
    const { deps, globalClient } = makeDeps({ effective: { providerId: null, model: null } })

    const resolver = createSessionLLMResolver(deps)
    expect(resolver.getSessionLLMClient('sess-1')).toBe(globalClient)
    expect(deps.providerManager.createClient).not.toHaveBeenCalled()
  })

  it('creates a session-scoped client from the effective provider/model', () => {
    const provider = makeProvider('p1', 'Provider One', ['m1', 'm2'])
    const { deps, sessionClient } = makeDeps({
      effective: { providerId: 'p1', model: 'm1' },
      providers: [provider],
      createClientModel: 'm1',
    })

    const resolver = createSessionLLMResolver(deps)
    expect(resolver.getSessionLLMClient('sess-1')).toBe(sessionClient)
    expect(deps.providerManager.createClient).toHaveBeenCalledWith('p1', 'm1', undefined)
  })

  it('resolves the model against the provider before creating the client', () => {
    const provider = makeProvider('p1', 'Provider One', ['m1'])
    const { deps } = makeDeps({
      effective: { providerId: 'p1', model: 'alias' },
      providers: [provider],
    })
    deps.providerManager.resolveModel.mockReturnValue('m1')

    const resolver = createSessionLLMResolver(deps)
    resolver.getSessionLLMClient('sess-1')
    expect(deps.providerManager.createClient).toHaveBeenCalledWith('p1', 'm1', undefined)
  })

  it('caches the session client while the effective selection is unchanged', () => {
    const provider = makeProvider('p1', 'Provider One', ['m1'])
    const { deps } = makeDeps({
      effective: { providerId: 'p1', model: 'm1' },
      providers: [provider],
      createClientModel: 'm1',
    })

    const resolver = createSessionLLMResolver(deps)
    resolver.getSessionLLMClient('sess-1')
    resolver.getSessionLLMClient('sess-1')
    expect(deps.providerManager.createClient).toHaveBeenCalledTimes(1)
  })

  it('falls back to the global client and clears the sticky pick when the provider is missing', () => {
    const { deps, globalClient, calls } = makeDeps({
      effective: { providerId: 'gone', model: 'm1' },
      providers: [],
      session: { providerId: 'gone', providerModel: 'm1' },
    })

    const resolver = createSessionLLMResolver(deps)
    expect(resolver.getSessionLLMClient('sess-1')).toBe(globalClient)
    expect(calls.setSessionProvider).toHaveBeenCalledWith('sess-1', null, null, false, null)
    expect(calls.setSessionProviderActive).toHaveBeenCalledWith('sess-1', true)
    expect(deps.providerManager.createClient).not.toHaveBeenCalled()
  })

  it('falls back to the global client when client creation fails', () => {
    const provider = makeProvider('p1', 'Provider One', ['m1'])
    const { deps, globalClient } = makeDeps({
      effective: { providerId: 'p1', model: 'm1' },
      providers: [provider],
    })
    deps.providerManager.createClient.mockReturnValue(undefined)

    const resolver = createSessionLLMResolver(deps)
    expect(resolver.getSessionLLMClient('sess-1')).toBe(globalClient)
  })

  it('normalizes the stored preference when the concrete model differs', () => {
    const provider = makeProvider('p1', 'Provider One', ['m1'])
    const { deps, calls } = makeDeps({
      effective: { providerId: 'p1', model: 'alias' },
      providers: [provider],
      createClientModel: 'm1',
      session: { providerId: 'p1', providerModel: 'alias' },
    })

    const resolver = createSessionLLMResolver(deps)
    resolver.getSessionLLMClient('sess-1')
    expect(calls.setSessionProvider).toHaveBeenCalledWith('sess-1', 'p1', 'm1', undefined, undefined)
  })

  it('builds session-scoped stats identity from the session client', () => {
    const provider = makeProvider('p1', 'Provider One', ['m1'], 'llamacpp')
    const { deps } = makeDeps({
      effective: { providerId: 'p1', model: 'm1', reasoningEffort: 'medium' },
      providers: [provider],
      createClientModel: 'm1',
    })
    const sessionClient = makeClient('m1', 'medium')
    deps.providerManager.createClient.mockReturnValue(sessionClient)

    const resolver = createSessionLLMResolver(deps)
    const identity = resolver.getSessionStatsIdentity('sess-1')

    expect(identity).toEqual({
      providerId: 'p1',
      providerName: 'Provider One',
      backend: 'llamacpp',
      model: 'm1',
      reasoningEffort: 'medium',
    })
  })

  it('evicts the cached session client on dispose', () => {
    const provider = makeProvider('p1', 'Provider One', ['m1'])
    const { deps } = makeDeps({
      effective: { providerId: 'p1', model: 'm1' },
      providers: [provider],
      createClientModel: 'm1',
    })

    const resolver = createSessionLLMResolver(deps)
    resolver.getSessionLLMClient('sess-1')
    resolver.dispose('sess-1')
    resolver.getSessionLLMClient('sess-1')
    expect(deps.providerManager.createClient).toHaveBeenCalledTimes(2)
  })

  it('falls back to global stats identity when there is no effective provider', () => {
    const { deps } = makeDeps({ effective: { providerId: null, model: null } })

    const resolver = createSessionLLMResolver(deps)
    const identity = resolver.getSessionStatsIdentity('sess-1')

    expect(identity.providerName).toBe('Active Provider')
    expect(identity.model).toBe('global-model')
  })
})
