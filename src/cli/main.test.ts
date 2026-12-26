import { describe, it, expect, vi } from 'vitest'

describe('main', () => {
  describe('printHelp', () => {
    it('advertises the --acp option', async () => {
      const { printHelp } = await import('./main.js')
      const mockLog = vi.spyOn(console, 'log').mockImplementation(() => {})

      printHelp()

      expect(mockLog).toHaveBeenCalled()
      const output = mockLog.mock.calls.flat().join('\n')
      expect(output).toContain('--acp')

      mockLog.mockRestore()
    })
  })
})
