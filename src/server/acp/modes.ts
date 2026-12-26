import type { Session } from '../../shared/types.js'
import type { AgentDefinition } from '../agents/types.js'
import { getTopLevelAgents } from '../agents/registry.js'

export interface AcpSessionMode {
  id: string
  name: string
  description?: string
}

export interface AcpModeState {
  currentModeId: string
  availableModes: AcpSessionMode[]
}

export function toAcpModeState(session: Session, agents: AgentDefinition[]): AcpModeState {
  const availableModes = getTopLevelAgents(agents).map((agent) => ({
    id: agent.metadata.id,
    name: agent.metadata.name,
    ...(agent.metadata.description ? { description: agent.metadata.description } : {}),
  }))
  return { currentModeId: session.mode, availableModes }
}

export function validateModeId(agents: AgentDefinition[], modeId: string): string | null {
  const topLevelIds = getTopLevelAgents(agents).map((agent) => agent.metadata.id)
  if (!topLevelIds.includes(modeId)) {
    return `Invalid mode. Must be one of: ${topLevelIds.join(', ')}`
  }
  return null
}
