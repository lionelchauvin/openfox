import type { Provider, Session } from '../../shared/types.js'
import type { AgentDefinition } from '../agents/types.js'
import { getTopLevelAgents } from '../agents/registry.js'

export interface AcpConfigSelectOption {
  value: string
  name: string
  description?: string
}

export interface AcpConfigSelectGroup {
  group: string
  name: string
  options: AcpConfigSelectOption[]
}

export interface AcpConfigOption {
  type: 'select'
  category: string
  id: string
  name: string
  currentValue: string
  options: Array<AcpConfigSelectOption | AcpConfigSelectGroup>
}

export interface AcpEffectiveModel {
  providerId: string | null
  model: string | null
}

function modelGroups(providers: Provider[]): AcpConfigSelectGroup[] {
  return providers
    .filter((provider) => provider.models.length > 0)
    .map((provider) => ({
      group: provider.id,
      name: provider.name,
      options: provider.models.map((model) => ({ value: model.id, name: model.name || model.id })),
    }))
}

function modelCurrentValue(
  providers: Provider[],
  session: Session,
  effectiveModel?: AcpEffectiveModel,
  activeModel?: string,
): string | null {
  const effective = effectiveModel?.model
  if (effective) return effective
  if (session.providerId && session.providerModel) return session.providerModel
  if (activeModel) return activeModel
  for (const provider of providers) {
    const firstModel = provider.models[0]?.id
    if (firstModel) return firstModel
  }
  return null
}

export function buildModelConfigOption(
  providers: Provider[],
  session: Session,
  effectiveModel?: AcpEffectiveModel,
  activeModel?: string,
): AcpConfigOption | null {
  const groups = modelGroups(providers)
  if (groups.length === 0) return null
  const currentValue = modelCurrentValue(providers, session, effectiveModel, activeModel)
  if (!currentValue) return null
  return {
    type: 'select',
    category: 'model',
    id: 'model',
    name: 'Model',
    currentValue,
    options: groups,
  }
}

export function toAcpConfigOptions(
  session: Session,
  providers: Provider[],
  agents: AgentDefinition[],
  effectiveModel?: AcpEffectiveModel,
  activeModel?: string,
): AcpConfigOption[] {
  const modeOption: AcpConfigOption = {
    type: 'select',
    category: 'mode',
    id: 'mode',
    name: 'Mode',
    currentValue: session.mode,
    options: getTopLevelAgents(agents).map((agent) => ({
      value: agent.metadata.id,
      name: agent.metadata.name,
      description: agent.metadata.description,
    })),
  }
  const modelOption = buildModelConfigOption(providers, session, effectiveModel, activeModel)
  return modelOption ? [modeOption, modelOption] : [modeOption]
}

export function resolveModelConfigValue(
  providers: Provider[],
  sessionProviderId: string | null | undefined,
  value: string,
): { providerId: string; model: string } | undefined {
  const containsModel = (provider: Provider) => provider.models.some((model) => model.id === value)

  if (sessionProviderId) {
    const sessionProvider = providers.find((provider) => provider.id === sessionProviderId)
    if (sessionProvider && containsModel(sessionProvider)) {
      return { providerId: sessionProvider.id, model: value }
    }
  }

  const provider = providers.find(containsModel)
  if (provider) {
    return { providerId: provider.id, model: value }
  }
  return undefined
}
