import { describe, it, expect } from 'vitest'
import { toAcpModeState, validateModeId } from './modes.js'
import type { AgentDefinition } from '../agents/types.js'
import type { Session } from '../../shared/types.js'

const planner: AgentDefinition = {
  metadata: {
    id: 'planner',
    name: 'Planner',
    description: 'Plans and breaks down tasks',
    subagent: false,
    allowedTools: [],
  },
  prompt: 'planner prompt',
}

const builder: AgentDefinition = {
  metadata: {
    id: 'builder',
    name: 'Builder',
    description: '',
    subagent: false,
    allowedTools: [],
  },
  prompt: 'builder prompt',
}

const explorer: AgentDefinition = {
  metadata: {
    id: 'explorer',
    name: 'Explorer',
    description: 'Explores the codebase',
    subagent: true,
    allowedTools: [],
  },
  prompt: 'explorer prompt',
}

function session(mode: string): Session {
  return { mode } as Session
}

describe('toAcpModeState', () => {
  it('reports currentModeId from the session mode', () => {
    const state = toAcpModeState(session('builder'), [planner, builder, explorer])
    expect(state.currentModeId).toBe('builder')
  })

  it('lists only top-level agents as availableModes, in registry order', () => {
    const state = toAcpModeState(session('planner'), [planner, explorer, builder])
    expect(state.availableModes.map((mode) => mode.id)).toEqual(['planner', 'builder'])
  })

  it('includes id, name and description from agent metadata', () => {
    const state = toAcpModeState(session('planner'), [planner, builder, explorer])
    expect(state.availableModes[0]).toEqual({
      id: 'planner',
      name: 'Planner',
      description: 'Plans and breaks down tasks',
    })
  })

  it('omits the description when empty', () => {
    const state = toAcpModeState(session('builder'), [planner, builder, explorer])
    const builderMode = state.availableModes.find((mode) => mode.id === 'builder')
    expect(builderMode).toEqual({ id: 'builder', name: 'Builder' })
    expect(builderMode).not.toHaveProperty('description')
  })

  it('returns an empty availableModes list when there are no top-level agents', () => {
    const state = toAcpModeState(session('planner'), [explorer])
    expect(state.availableModes).toEqual([])
  })
})

describe('validateModeId', () => {
  it('returns null when the modeId matches a top-level agent', () => {
    expect(validateModeId([planner, builder, explorer], 'builder')).toBeNull()
  })

  it('rejects subagents even when they share an id space', () => {
    expect(validateModeId([planner, builder, explorer], 'explorer')).toBe(
      'Invalid mode. Must be one of: planner, builder',
    )
  })

  it('rejects unknown mode ids listing the valid top-level ids', () => {
    expect(validateModeId([planner, builder, explorer], 'ghost')).toBe('Invalid mode. Must be one of: planner, builder')
  })

  it('lists no valid ids when there are no top-level agents', () => {
    expect(validateModeId([explorer], 'explorer')).toBe('Invalid mode. Must be one of: ')
  })
})
