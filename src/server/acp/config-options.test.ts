// @vitest-environment node
import { describe, it, expect, vi } from 'vitest'
import type { Provider, Session } from '../../shared/types.js'
import type { AgentDefinition } from '../agents/types.js'

vi.mock('../agents/registry.js', () => ({
  getTopLevelAgents: (agents: AgentDefinition[]) => agents.filter((a) => !a.metadata.subagent),
}))

import { toAcpConfigOptions, buildModelConfigOption, resolveModelConfigValue } from './config-options.js'

function makeProvider(id: string, name = id, models: string[], backend: Provider['backend'] = 'vllm'): Provider {
  return {
    id,
    name,
    url: `http://localhost:8000/${id}`,
    backend,
    models: models.map((model) => ({ id: model, contextWindow: 8192, source: 'user' })),
    isActive: false,
    createdAt: '2026-01-01T00:00:00.000Z',
  }
}

function makeSession(overrides: Partial<Session> = {}): Session {
  return {
    id: 'sess-1',
    projectId: 'proj-1',
    workdir: '/tmp/test',
    mode: 'builder' as Session['mode'],
    phase: 'planning' as Session['phase'],
    isRunning: false,
    providerId: null,
    providerModel: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    messages: [],
    criteria: [],
    contextWindows: [],
    executionState: null,
    metadata: { totalTokensUsed: 0, totalToolCalls: 0, iterationCount: 0 },
    metadataEntries: {},
    ...overrides,
  }
}

function makeAgent(id: string, subagent = false): AgentDefinition {
  return {
    metadata: {
      id,
      name: id,
      description: `${id} description`,
      subagent,
    } as unknown as AgentDefinition['metadata'],
    prompt: '',
  }
}

describe('toAcpConfigOptions', () => {
  const providers = [makeProvider('p1', 'Provider One', ['m1', 'm2']), makeProvider('p2', 'Provider Two', ['m3'])]
  const agents = [makeAgent('planner'), makeAgent('builder'), makeAgent('explorer', true)]

  it('orders the options as [mode, model]', () => {
    const options = toAcpConfigOptions(makeSession({ mode: 'builder' }), providers, agents)
    expect(options.map((option) => option.id)).toEqual(['mode', 'model'])
  })

  it('builds the mode option from top-level agents', () => {
    const options = toAcpConfigOptions(makeSession({ mode: 'builder' }), providers, agents)
    const mode = options[0]

    expect(mode).toEqual({
      type: 'select',
      category: 'mode',
      id: 'mode',
      name: 'Mode',
      currentValue: 'builder',
      options: [
        { value: 'planner', name: 'planner', description: 'planner description' },
        { value: 'builder', name: 'builder', description: 'builder description' },
      ],
    })
  })

  it('groups model options by provider with model id options', () => {
    const options = toAcpConfigOptions(makeSession({ mode: 'builder' }), providers, agents, {
      providerId: 'p1',
      model: 'm1',
    })
    const model = options[1]

    expect(model).toEqual({
      type: 'select',
      category: 'model',
      id: 'model',
      name: 'Model',
      currentValue: 'm1',
      options: [
        {
          group: 'p1',
          name: 'Provider One',
          options: [
            { value: 'm1', name: 'm1' },
            { value: 'm2', name: 'm2' },
          ],
        },
        { group: 'p2', name: 'Provider Two', options: [{ value: 'm3', name: 'm3' }] },
      ],
    })
  })

  it('uses the catalog name for model options when available', () => {
    const named: Provider = {
      ...makeProvider('p1', 'Provider One', ['m1']),
      models: [{ id: 'm1', name: 'Model One', contextWindow: 8192, source: 'user' }],
    }
    const option = buildModelConfigOption([named], makeSession())

    expect(option?.options).toEqual([
      { group: 'p1', name: 'Provider One', options: [{ value: 'm1', name: 'Model One' }] },
    ])
  })

  it('falls back to the model id when the catalog name is empty', () => {
    const unnamed: Provider = {
      ...makeProvider('p1', 'Provider One', ['m1']),
      models: [{ id: 'm1', name: '', contextWindow: 8192, source: 'user' }],
    }
    const option = buildModelConfigOption([unnamed], makeSession())

    expect(option?.options).toEqual([{ group: 'p1', name: 'Provider One', options: [{ value: 'm1', name: 'm1' }] }])
  })

  it('omits the model option when no provider has models', () => {
    const options = toAcpConfigOptions(makeSession(), [makeProvider('empty', 'Empty', [])], agents)
    expect(options.map((option) => option.id)).toEqual(['mode'])
  })

  it('falls back to the session sticky pick when no effective model is given', () => {
    const option = buildModelConfigOption(providers, makeSession({ providerId: 'p2', providerModel: 'm3' }))
    expect(option?.currentValue).toBe('m3')
  })

  it('falls back to a working default model when nothing is picked', () => {
    const option = buildModelConfigOption(providers, makeSession())
    expect(option?.currentValue).toBe('m1')
  })

  it('falls back to the runtime active model before storage order', () => {
    const option = buildModelConfigOption(providers, makeSession(), undefined, 'm3')
    expect(option?.currentValue).toBe('m3')
  })

  it('prefers the effective model and the session pick over the runtime active model', () => {
    const effective = buildModelConfigOption(providers, makeSession(), { providerId: 'p1', model: 'm2' }, 'm3')
    expect(effective?.currentValue).toBe('m2')
    const sticky = buildModelConfigOption(
      providers,
      makeSession({ providerId: 'p2', providerModel: 'm3' }),
      undefined,
      'm2',
    )
    expect(sticky?.currentValue).toBe('m3')
  })

  it('threads the runtime active model through toAcpConfigOptions', () => {
    const options = toAcpConfigOptions(makeSession(), providers, agents, undefined, 'm3')
    expect(options[1]?.currentValue).toBe('m3')
  })
})

describe('resolveModelConfigValue', () => {
  const providers = [makeProvider('p1', 'Provider One', ['m1', 'm2']), makeProvider('p2', 'Provider Two', ['m1', 'm3'])]

  it('prefers the session provider when it contains the model', () => {
    expect(resolveModelConfigValue(providers, 'p2', 'm1')).toEqual({ providerId: 'p2', model: 'm1' })
  })

  it('falls back to any provider containing the model', () => {
    expect(resolveModelConfigValue(providers, null, 'm3')).toEqual({ providerId: 'p2', model: 'm3' })
    expect(resolveModelConfigValue(providers, 'p1', 'm3')).toEqual({ providerId: 'p2', model: 'm3' })
  })

  it('returns undefined for an unknown model', () => {
    expect(resolveModelConfigValue(providers, 'p1', 'nope')).toBeUndefined()
    expect(resolveModelConfigValue(providers, null, 'nope')).toBeUndefined()
  })
})
