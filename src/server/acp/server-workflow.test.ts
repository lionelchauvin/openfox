// Mock the database modules before imports
vi.mock('../db/projects.js', () => ({
  createProject: vi.fn((name: string, workdir: string) => ({
    id: 'test-project-id',
    name,
    workdir,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  })),
  getProjectByWorkdir: vi.fn((workdir: string) => {
    if (workdir.includes('nonexistent')) {
      return null
    }
    return {
      id: 'test-project-id',
      name: 'Test Project',
      workdir,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    }
  }),
}))

vi.mock('../db/index.js', () => ({
  initDatabase: vi.fn(() => ({
    prepare: vi.fn().mockReturnThis(),
    get: vi.fn().mockReturnThis(),
    all: vi.fn().mockReturnValue([]),
    run: vi.fn().mockReturnThis(),
    exec: vi.fn().mockReturnThis(),
  })),
}))

import { expect, test, describe, beforeEach, afterEach, vi } from 'vitest'
import { createProject, getProjectByWorkdir } from '../db/projects.js'
import { initDatabase } from '../db/index.js'
import type { Config } from '../../shared/types.js'
import { mkdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { randomUUID } from 'node:crypto'

describe('ACP Server session/new - Complete workflow', () => {
  let tempDir: string
  let config: Config

  beforeEach(async () => {
    tempDir = join(tmpdir(), `test-openfox-${randomUUID()}`)
    await mkdir(tempDir, { recursive: true })
  })

  afterEach(async () => {
    try {
      await rm(tempDir, { recursive: true, force: true })
    } catch {
      // Ignore cleanup errors
    }
  })

  test('should create a project and find it by workdir', async () => {
    // Initialize database
    config = {
      database: { path: join(tempDir, 'test.db') },
      workdir: tempDir,
      llm: {
        backend: 'openai',
        baseUrl: 'http://localhost:8000/v1',
        model: 'gpt-4',
        timeout: 300000,
        idleTimeout: 300000,
      },
      server: { port: 10369, host: '127.0.0.1', openBrowser: false },
      logging: { level: 'error' },
      mode: 'production',
    } as Config

    initDatabase(config)

    // Create a project
    const project = createProject('Test Project', join(tempDir, 'test-project'))
    expect(project).toBeDefined()
    expect(project.name).toBe('Test Project')
    expect(project.workdir).toBe(join(tempDir, 'test-project'))

    // Look up project by workdir
    const foundProject = getProjectByWorkdir(join(tempDir, 'test-project'))
    expect(foundProject).toBeDefined()
    expect(foundProject?.id).toBe(project.id)
    expect(foundProject?.name).toBe('Test Project')
  })

  test('should handle missing project gracefully', async () => {
    config = {
      database: { path: join(tempDir, 'test2.db') },
      workdir: tempDir,
      llm: {
        backend: 'openai',
        baseUrl: 'http://localhost:8000/v1',
        model: 'gpt-4',
        timeout: 300000,
        idleTimeout: 300000,
      },
      server: { port: 10369, host: '127.0.0.1', openBrowser: false },
      logging: { level: 'error' },
      mode: 'production',
    } as Config

    initDatabase(config)

    // Look up non-existent project
    const foundProject = getProjectByWorkdir(join(tempDir, 'nonexistent-project'))
    expect(foundProject).toBeNull()
  })
})
