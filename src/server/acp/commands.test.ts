import { describe, it, expect } from 'vitest'
import { toAcpAvailableCommands } from './commands.js'
import type { CommandDefinition } from '../commands/types.js'

describe('toAcpAvailableCommands', () => {
  it('maps name to the command id', () => {
    const commands: CommandDefinition[] = [
      { metadata: { id: 'commit-push', name: 'Commit & Push' }, prompt: 'Commit and push' },
    ]
    const result = toAcpAvailableCommands(commands)
    expect(result[0]?.name).toBe('commit-push')
  })

  it('uses description when present, falling back to name', () => {
    const commands: CommandDefinition[] = [
      {
        metadata: { id: 'commit-push', name: 'Commit & Push', description: 'Commit and push the changes' },
        prompt: 'Commit',
      },
      { metadata: { id: 'init', name: 'Init' }, prompt: 'Read the codebase' },
    ]
    const result = toAcpAvailableCommands(commands)
    expect(result[0]?.description).toBe('Commit and push the changes')
    expect(result[1]?.description).toBe('Init')
  })

  it('emits input.hint from an explicit inputHint', () => {
    const commands: CommandDefinition[] = [
      { metadata: { id: 'web', name: 'Web', inputHint: 'query to search for' }, prompt: 'Search' },
    ]
    const result = toAcpAvailableCommands(commands)
    expect(result[0]?.input).toEqual({ hint: 'query to search for' })
  })

  it('derives input.hint from template placeholders when there is no explicit hint', () => {
    const commands: CommandDefinition[] = [
      { metadata: { id: 'plan', name: 'Plan' }, prompt: 'Plan {{feature}} at {{priority}}' },
    ]
    const result = toAcpAvailableCommands(commands)
    expect(result[0]?.input).toEqual({ hint: 'feature, priority' })
  })

  it('lets an explicit inputHint override derived placeholders', () => {
    const commands: CommandDefinition[] = [
      { metadata: { id: 'plan', name: 'Plan', inputHint: 'what to plan' }, prompt: 'Plan {{feature}}' },
    ]
    const result = toAcpAvailableCommands(commands)
    expect(result[0]?.input).toEqual({ hint: 'what to plan' })
  })

  it('omits input when there is no hint or placeholders', () => {
    const commands: CommandDefinition[] = [{ metadata: { id: 'init', name: 'Init' }, prompt: 'Read the codebase' }]
    const result = toAcpAvailableCommands(commands)
    expect(result[0]?.input).toBeUndefined()
  })

  it('returns an empty array for no commands', () => {
    expect(toAcpAvailableCommands([])).toEqual([])
  })
})
