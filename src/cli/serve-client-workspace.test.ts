import { test, describe, expect } from 'vitest'
import type { Config } from '../shared/types.js'

function makeConfig(extra?: Partial<Config>): Config {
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
    workdir: '/workspace',
    ...extra,
  }
}

describe('client-workspace option renaming', () => {
  test('Config interface should have clientWorkspace field', () => {
    const config = makeConfig({ clientWorkspace: '/home/user/projects' })

    // Just verify the config is valid
    expect(config.clientWorkspace).toBe('/home/user/projects')
  })

  test('Config interface should have serverWorkspace field', () => {
    const config = makeConfig({
      clientWorkspace: '/home/user/projects',
      serverWorkspace: '/srv/workspace',
    })

    expect(config.serverWorkspace).toBe('/srv/workspace')
  })
})
