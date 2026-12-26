import { describe, it, expect, vi, beforeEach } from 'vitest'
import { resolve } from 'node:path'
import { writeFileTool } from './write.js'
import type { ToolContext } from './types.js'

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = (await importOriginal()) as object
  return {
    ...actual,
    writeFile: vi.fn(),
    mkdir: vi.fn(),
  }
})

vi.mock('./file-tracker.js', () => ({
  validateFileForWrite: vi.fn().mockResolvedValue({ valid: true }),
  computeFileHash: vi.fn().mockResolvedValue('local-file-hash'),
  computeContentHash: vi.fn().mockReturnValue('content-hash'),
}))

import { writeFile, mkdir } from 'node:fs/promises'

const mockSessionManager = {
  getReadFiles: vi.fn().mockReturnValue({}),
  updateFileHash: vi.fn(),
} as any

const mockContext: ToolContext = {
  sessionManager: mockSessionManager,
  workdir: '/test/workdir',
  sessionId: 'test-session',
}

describe('writeFileTool - ACP client filesystem', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('writes through the client delegate without touching the local filesystem', async () => {
    const writeTextFile = vi.fn().mockResolvedValue(undefined)
    const context: ToolContext = { ...mockContext, clientFs: { writeTextFile } }

    const result = await writeFileTool.execute({ path: 'test.ts', content: 'hello world' }, context)

    expect(result.success).toBe(true)
    expect(result.output).toContain('Successfully wrote')
    expect(writeTextFile).toHaveBeenCalledWith({
      sessionId: 'test-session',
      path: resolve('/test/workdir/test.ts'),
      content: 'hello world',
    })
    expect(mkdir).not.toHaveBeenCalled()
    expect(writeFile).not.toHaveBeenCalled()
    expect(mockSessionManager.updateFileHash).toHaveBeenCalledWith(
      'test-session',
      resolve('/test/workdir/test.ts'),
      'content-hash',
      'test.ts',
      { clientSourced: true },
    )
    expect(result.metadata?.['path']).toBe(resolve('/test/workdir/test.ts'))
  })

  it('ignores the encoding argument on the client path and passes content verbatim', async () => {
    const writeTextFile = vi.fn().mockResolvedValue(undefined)
    const context: ToolContext = { ...mockContext, clientFs: { writeTextFile } }

    const result = await writeFileTool.execute(
      { path: 'test.ts', content: 'caf\u00e9', encoding: 'ISO-8859-1' },
      context,
    )

    expect(result.success).toBe(true)
    expect(writeTextFile).toHaveBeenCalledWith(expect.objectContaining({ content: 'caf\u00e9' }))
  })

  it('surfaces client write errors without falling back to a local write', async () => {
    const writeTextFile = vi.fn().mockRejectedValue(new Error('Client refused the write'))
    const context: ToolContext = { ...mockContext, clientFs: { writeTextFile } }

    const result = await writeFileTool.execute({ path: 'test.ts', content: 'x' }, context)

    expect(result.success).toBe(false)
    expect(result.error).toContain('Client refused the write')
    expect(mkdir).not.toHaveBeenCalled()
    expect(writeFile).not.toHaveBeenCalled()
    expect(mockSessionManager.updateFileHash).not.toHaveBeenCalled()
  })

  it('writes locally when no client delegate is present', async () => {
    const result = await writeFileTool.execute({ path: 'nested/test.ts', content: 'local body' }, mockContext)

    expect(result.success).toBe(true)
    expect(mkdir).toHaveBeenCalledWith(resolve('/test/workdir/nested'), { recursive: true })
    expect(writeFile).toHaveBeenCalledWith(resolve('/test/workdir/nested/test.ts'), expect.anything())
    expect(mockSessionManager.updateFileHash).toHaveBeenCalledWith(
      'test-session',
      resolve('/test/workdir/nested/test.ts'),
      'local-file-hash',
      'nested/test.ts',
      undefined,
    )
  })

  it('writes locally when only readTextFile is advertised', async () => {
    const readTextFile = vi.fn()
    const context: ToolContext = { ...mockContext, clientFs: { readTextFile } }

    const result = await writeFileTool.execute({ path: 'test.ts', content: 'x' }, context)

    expect(result.success).toBe(true)
    expect(mkdir).toHaveBeenCalled()
    expect(writeFile).toHaveBeenCalled()
    expect(mockSessionManager.updateFileHash).toHaveBeenCalledWith(
      'test-session',
      resolve('/test/workdir/test.ts'),
      'local-file-hash',
      'test.ts',
      undefined,
    )
  })
})
