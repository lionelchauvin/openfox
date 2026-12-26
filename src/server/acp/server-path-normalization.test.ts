import { test, describe, expect } from 'vitest'
import { toWorkspacePath, toClientPath } from '../../shared/workspace-paths.js'

describe('client-workspace path normalization', () => {
  test('should normalize client-workspace path correctly', () => {
    expect(
      toWorkspacePath('/home/megabigbug/AI/openfox/workspace/openfox', '/home/megabigbug/AI/openfox/workspace'),
    ).toBe('/workspace/openfox')
  })

  test('should handle nested paths correctly', () => {
    expect(
      toWorkspacePath('/home/megabigbug/AI/openfox/workspace/subdir/project', '/home/megabigbug/AI/openfox/workspace'),
    ).toBe('/workspace/subdir/project')
  })

  test('should not modify paths that do not match client-workspace', () => {
    expect(toWorkspacePath('/some/other/path/project', '/home/megabigbug/AI/openfox/workspace')).toBe(
      '/some/other/path/project',
    )
  })

  test('should not map sibling paths sharing only a prefix', () => {
    expect(
      toWorkspacePath('/home/megabigbug/AI/openfox/workspace2/project', '/home/megabigbug/AI/openfox/workspace'),
    ).toBe('/home/megabigbug/AI/openfox/workspace2/project')
  })

  test('should handle empty client-workspace', () => {
    expect(toWorkspacePath('/home/megabigbug/AI/openfox/workspace/openfox', '')).toBe(
      '/home/megabigbug/AI/openfox/workspace/openfox',
    )
  })

  test('should handle undefined client-workspace', () => {
    expect(toWorkspacePath('/home/megabigbug/AI/openfox/workspace/openfox', undefined)).toBe(
      '/home/megabigbug/AI/openfox/workspace/openfox',
    )
  })

  test('should reverse-map /workspace paths back to the client workspace', () => {
    expect(toClientPath('/workspace/openfox', '/home/megabigbug/AI/openfox/workspace')).toBe(
      '/home/megabigbug/AI/openfox/workspace/openfox',
    )
    expect(toClientPath('/workspace', '/home/megabigbug/AI/openfox/workspace')).toBe(
      '/home/megabigbug/AI/openfox/workspace',
    )
  })

  test('should not reverse-map similar-looking prefixes', () => {
    expect(toClientPath('/workspaces/bar', '/home/megabigbug/AI/openfox/workspace')).toBe('/workspaces/bar')
  })
})
