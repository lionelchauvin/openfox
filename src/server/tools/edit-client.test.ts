import { describe, it, expect, vi, beforeEach } from 'vitest'
import { resolve } from 'node:path'
import { editFileTool } from './edit.js'
import type { ToolContext } from './types.js'

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = (await importOriginal()) as object
  return {
    ...actual,
    readFile: vi.fn(),
    writeFile: vi.fn(),
  }
})

vi.mock('./file-tracker.js', () => ({
  validateFileForWrite: vi.fn().mockResolvedValue({ valid: true }),
  computeFileHash: vi.fn().mockResolvedValue('local-file-hash'),
  computeContentHash: vi.fn().mockReturnValue('content-hash'),
}))

import { readFile, writeFile } from 'node:fs/promises'

const mockSessionManager = {
  getReadFiles: vi.fn().mockReturnValue({}),
  updateFileHash: vi.fn(),
} as any

const mockContext: ToolContext = {
  sessionManager: mockSessionManager,
  workdir: '/test/workdir',
  sessionId: 'test-session',
}

const fullPath = resolve('/test/workdir/test.ts')

describe('editFileTool - ACP client filesystem', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('reads and writes through the client delegate when both capabilities are advertised', async () => {
    const readTextFile = vi.fn().mockResolvedValue('const a = 1\nconst b = 2\n')
    const writeTextFile = vi.fn().mockResolvedValue(undefined)
    const context: ToolContext = { ...mockContext, clientFs: { readTextFile, writeTextFile } }

    const result = await editFileTool.execute(
      { path: 'test.ts', old_string: 'const a = 1', new_string: 'const a = 42' },
      context,
    )

    expect(result.success).toBe(true)
    expect(readTextFile).toHaveBeenCalledWith({ sessionId: 'test-session', path: fullPath })
    expect(writeTextFile).toHaveBeenCalledWith({
      sessionId: 'test-session',
      path: fullPath,
      content: 'const a = 42\nconst b = 2\n',
    })
    expect(readFile).not.toHaveBeenCalled()
    expect(writeFile).not.toHaveBeenCalled()
    expect(mockSessionManager.updateFileHash).toHaveBeenCalledWith(
      'test-session',
      fullPath,
      'content-hash',
      'test.ts',
      { clientSourced: true },
    )
  })

  it('preserves CRLF line endings when writing through the client', async () => {
    const readTextFile = vi.fn().mockResolvedValue('line1\r\nline2\r\n')
    const writeTextFile = vi.fn().mockResolvedValue(undefined)
    const context: ToolContext = { ...mockContext, clientFs: { readTextFile, writeTextFile } }

    const result = await editFileTool.execute({ path: 'test.ts', old_string: 'line1', new_string: 'LINE1' }, context)

    expect(result.success).toBe(true)
    expect(writeTextFile).toHaveBeenCalledWith(expect.objectContaining({ content: 'LINE1\r\nline2\r\n' }))
  })

  it('falls back to the local read when the client read fails', async () => {
    const readTextFile = vi.fn().mockRejectedValue(new Error('client read failed'))
    const writeTextFile = vi.fn().mockResolvedValue(undefined)
    vi.mocked(readFile).mockResolvedValue(Buffer.from('const a = 1\n', 'utf-8'))
    const context: ToolContext = { ...mockContext, clientFs: { readTextFile, writeTextFile } }

    const result = await editFileTool.execute(
      { path: 'test.ts', old_string: 'const a = 1', new_string: 'const a = 42' },
      context,
    )

    expect(result.success).toBe(true)
    expect(readFile).toHaveBeenCalledWith(fullPath)
    expect(writeFile).toHaveBeenCalledWith(fullPath, expect.anything())
    expect(writeTextFile).not.toHaveBeenCalled()
    expect(mockSessionManager.updateFileHash).toHaveBeenCalledWith(
      'test-session',
      fullPath,
      'local-file-hash',
      'test.ts',
    )
  })

  it('falls back to the local read when the client returns binary content', async () => {
    const readTextFile = vi.fn().mockResolvedValue('binary\u0000content')
    const writeTextFile = vi.fn().mockResolvedValue(undefined)
    vi.mocked(readFile).mockResolvedValue(Buffer.from('const a = 1\n', 'utf-8'))
    const context: ToolContext = { ...mockContext, clientFs: { readTextFile, writeTextFile } }

    const result = await editFileTool.execute(
      { path: 'test.ts', old_string: 'const a = 1', new_string: 'const a = 42' },
      context,
    )

    expect(result.success).toBe(true)
    expect(readFile).toHaveBeenCalledWith(fullPath)
    expect(writeFile).toHaveBeenCalledWith(fullPath, expect.anything())
    expect(writeTextFile).not.toHaveBeenCalled()
  })

  it('uses local read and write when only readTextFile is advertised', async () => {
    const readTextFile = vi.fn().mockResolvedValue('const a = 1\n')
    vi.mocked(readFile).mockResolvedValue(Buffer.from('const a = 1\n', 'utf-8'))
    const context: ToolContext = { ...mockContext, clientFs: { readTextFile } }

    const result = await editFileTool.execute(
      { path: 'test.ts', old_string: 'const a = 1', new_string: 'const a = 42' },
      context,
    )

    expect(result.success).toBe(true)
    expect(readTextFile).not.toHaveBeenCalled()
    expect(readFile).toHaveBeenCalledWith(fullPath)
    expect(writeFile).toHaveBeenCalledWith(fullPath, expect.anything())
    expect(mockSessionManager.updateFileHash).toHaveBeenCalledWith(
      'test-session',
      fullPath,
      'local-file-hash',
      'test.ts',
    )
  })
})
