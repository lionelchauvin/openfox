import type { Provider, StatsIdentity } from '../../shared/types.js'
import type { LLMClientWithModel } from '../llm/client.js'
import type { ProviderManager } from '../provider-manager.js'
import type { SessionManager } from '../session/manager.js'
import { logger } from './logger.js'

export function resolveGlobalStatsIdentity(
  llmClient: LLMClientWithModel,
  getActiveProvider?: (() => Provider | undefined) | undefined,
): StatsIdentity {
  const provider = getActiveProvider?.()
  const model = llmClient.getModel()
  const backend = provider?.backend ?? (llmClient.getBackend() === 'unknown' ? 'unknown' : llmClient.getBackend())
  const reasoningEffort = llmClient.getReasoningEffort?.()

  return {
    providerId: provider?.id ?? `provider:${model}`,
    providerName: provider?.name ?? 'Unknown Provider',
    backend,
    model,
    ...(reasoningEffort ? { reasoningEffort } : {}),
  }
}

export interface SessionLLMResolverDeps {
  getLLMClient: () => LLMClientWithModel
  getActiveProvider?: (() => Provider | undefined) | undefined
  sessionManager: Pick<
    SessionManager,
    'resolveEffectiveProviderModel' | 'getSession' | 'setSessionProvider' | 'setSessionProviderActive'
  >
  providerManager?: Pick<ProviderManager, 'getProviders' | 'resolveModel' | 'createClient'> | undefined
}

export interface SessionLLMResolver {
  getSessionLLMClient(sessionId: string): LLMClientWithModel
  getSessionStatsIdentity(sessionId: string): StatsIdentity
  dispose(sessionId: string): void
}

export function createSessionLLMResolver(deps: SessionLLMResolverDeps): SessionLLMResolver {
  const { getLLMClient, getActiveProvider, sessionManager, providerManager } = deps
  const sessionLLMClients = new Map<string, { key: string; client: LLMClientWithModel }>()

  function getSessionLLMClient(sessionId: string): LLMClientWithModel {
    const effective = sessionManager.resolveEffectiveProviderModel(sessionId)
    if (!effective.providerId || !effective.model || !providerManager) {
      return getLLMClient()
    }

    const resolvedModel = providerManager.resolveModel(effective.providerId, effective.model)
    const effectiveModel = resolvedModel ?? effective.model
    const cacheKey = `${effective.providerId}:${effectiveModel}:${effective.reasoningEffort ?? ''}`
    const cached = sessionLLMClients.get(sessionId)
    if (cached && cached.key === cacheKey) {
      return cached.client
    }

    // Look up the provider to get URL, apiKey, backend
    const provider = providerManager.getProviders().find((p) => p.id === effective.providerId)
    if (!provider) {
      // Provider is gone — fall back to global. Only clear the STICKY preference
      // when the preference itself references the deleted provider.
      logger.warn('Session references missing provider, falling back to global', {
        sessionId,
        providerId: effective.providerId,
      })
      const session = sessionManager.getSession(sessionId)
      if (session?.providerId === effective.providerId) {
        sessionManager.setSessionProvider(sessionId, null, null, false, null)
        sessionManager.setSessionProviderActive(sessionId, true)
      }
      sessionLLMClients.delete(sessionId)
      return getLLMClient()
    }

    // Let ProviderManager create the session client so provider-specific
    // transports (for example External Provider custom) and auth context are preserved.
    const client = providerManager.createClient(effective.providerId, effectiveModel, effective.reasoningEffort)
    if (!client) {
      logger.warn('Could not create session provider client, falling back to global', {
        sessionId,
        providerId: effective.providerId,
        model: effective.model,
      })
      return getLLMClient()
    }

    const concreteModel = client.getModel()
    const session = sessionManager.getSession(sessionId)
    // Only normalize the stored preference when the EFFECTIVE model is sourced
    // from that preference (model-name resolution, e.g. 'auto' → concrete). When
    // the effective model comes from an agent override, never write it back —
    // it would silently clobber the user's sticky pick.
    if (
      session?.providerId === effective.providerId &&
      session.providerModel === effective.model &&
      session.providerModel !== concreteModel
    ) {
      sessionManager.setSessionProvider(
        sessionId,
        effective.providerId,
        concreteModel,
        undefined,
        effective.reasoningEffort,
      )
    }
    sessionLLMClients.set(sessionId, {
      key: `${effective.providerId}:${concreteModel}:${effective.reasoningEffort ?? ''}`,
      client,
    })
    return client
  }

  function getSessionStatsIdentity(sessionId: string): StatsIdentity {
    const effective = sessionManager.resolveEffectiveProviderModel(sessionId)
    if (!effective.providerId || !providerManager) {
      return resolveGlobalStatsIdentity(getLLMClient(), getActiveProvider)
    }

    const provider = providerManager.getProviders().find((p) => p.id === effective.providerId)
    const client = getSessionLLMClient(sessionId)
    const reasoningEffort = client.getReasoningEffort?.()
    return {
      providerId: provider?.id ?? effective.providerId,
      providerName: provider?.name ?? 'Unknown Provider',
      backend: provider?.backend ?? client.getBackend(),
      model: client.getModel(),
      ...(reasoningEffort ? { reasoningEffort } : {}),
    }
  }

  function dispose(sessionId: string): void {
    sessionLLMClients.delete(sessionId)
  }

  return { getSessionLLMClient, getSessionStatsIdentity, dispose }
}
