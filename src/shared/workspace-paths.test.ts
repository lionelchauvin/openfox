import { describe, it, expect } from 'vitest'
import { toWorkspacePath, toClientPath } from './workspace-paths.js'

describe('toWorkspacePath (client path -> /workspace)', () => {
  it('maps the exact clientWorkspace to /workspace', () => {
    expect(toWorkspacePath('/home/user/ws', '/home/user/ws')).toBe('/workspace')
  })

  it('maps paths under the clientWorkspace', () => {
    expect(toWorkspacePath('/home/user/ws/openfox', '/home/user/ws')).toBe('/workspace/openfox')
    expect(toWorkspacePath('/home/user/ws/subdir/project', '/home/user/ws')).toBe('/workspace/subdir/project')
  })

  it('does not map paths sharing only a prefix without a boundary', () => {
    expect(toWorkspacePath('/home/user/ws2/project', '/home/user/ws')).toBe('/home/user/ws2/project')
  })

  it('does not map unrelated paths', () => {
    expect(toWorkspacePath('/some/other/path/project', '/home/user/ws')).toBe('/some/other/path/project')
  })

  it('treats empty clientWorkspace as unset', () => {
    expect(toWorkspacePath('/home/user/ws/openfox', '')).toBe('/home/user/ws/openfox')
  })

  it('treats undefined clientWorkspace as unset', () => {
    expect(toWorkspacePath('/home/user/ws/openfox', undefined)).toBe('/home/user/ws/openfox')
  })

  it('ignores a trailing slash on clientWorkspace', () => {
    expect(toWorkspacePath('/home/user/ws/openfox', '/home/user/ws/')).toBe('/workspace/openfox')
    expect(toWorkspacePath('/home/user/ws2/project', '/home/user/ws/')).toBe('/home/user/ws2/project')
  })

  it('maps into a custom server workspace prefix', () => {
    expect(toWorkspacePath('/home/user/ws', '/home/user/ws', '/srv/workspace')).toBe('/srv/workspace')
    expect(toWorkspacePath('/home/user/ws/openfox', '/home/user/ws', '/srv/workspace')).toBe('/srv/workspace/openfox')
  })

  it('defaults to /workspace when serverWorkspace is omitted or undefined', () => {
    expect(toWorkspacePath('/home/user/ws/openfox', '/home/user/ws')).toBe('/workspace/openfox')
    expect(toWorkspacePath('/home/user/ws/openfox', '/home/user/ws', undefined)).toBe('/workspace/openfox')
  })

  it('does not map out-of-boundary paths even with a custom server workspace', () => {
    expect(toWorkspacePath('/home/user/ws2/project', '/home/user/ws', '/srv/workspace')).toBe('/home/user/ws2/project')
  })

  it('ignores a trailing slash on serverWorkspace', () => {
    expect(toWorkspacePath('/home/user/ws/openfox', '/home/user/ws', '/srv/workspace/')).toBe('/srv/workspace/openfox')
  })

  it('treats an empty serverWorkspace as the default /workspace', () => {
    expect(toWorkspacePath('/home/user/ws/openfox', '/home/user/ws', '')).toBe('/workspace/openfox')
  })
})

describe('toClientPath (/workspace -> client path)', () => {
  it('maps /workspace to the exact clientWorkspace', () => {
    expect(toClientPath('/workspace', '/home/user/ws')).toBe('/home/user/ws')
  })

  it('maps paths under /workspace', () => {
    expect(toClientPath('/workspace/project-one', '/home/user/ws')).toBe('/home/user/ws/project-one')
    expect(toClientPath('/workspace/subdir/project', '/home/user/ws')).toBe('/home/user/ws/subdir/project')
  })

  it('does not map similar-looking prefixes without a boundary', () => {
    expect(toClientPath('/workspaces/bar', '/home/user/ws')).toBe('/workspaces/bar')
    expect(toClientPath('/workspace2/foo', '/home/user/ws')).toBe('/workspace2/foo')
  })

  it('does not map unrelated paths', () => {
    expect(toClientPath('/other/place', '/home/user/ws')).toBe('/other/place')
  })

  it('treats empty clientWorkspace as unset', () => {
    expect(toClientPath('/workspace/project-one', '')).toBe('/workspace/project-one')
  })

  it('treats undefined clientWorkspace as unset', () => {
    expect(toClientPath('/workspace/project-one', undefined)).toBe('/workspace/project-one')
  })

  it('ignores a trailing slash on clientWorkspace', () => {
    expect(toClientPath('/workspace/project-one', '/home/user/ws/')).toBe('/home/user/ws/project-one')
    expect(toClientPath('/workspace', '/home/user/ws/')).toBe('/home/user/ws')
  })

  it('maps paths under a custom server workspace prefix', () => {
    expect(toClientPath('/srv/workspace/project-one', '/home/user/ws', '/srv/workspace')).toBe(
      '/home/user/ws/project-one',
    )
    expect(toClientPath('/srv/workspace', '/home/user/ws', '/srv/workspace')).toBe('/home/user/ws')
  })

  it('does not map similar-looking prefixes under a custom server workspace', () => {
    expect(toClientPath('/srv/workspaces/bar', '/home/user/ws', '/srv/workspace')).toBe('/srv/workspaces/bar')
    expect(toClientPath('/srv/workspace2/foo', '/home/user/ws', '/srv/workspace')).toBe('/srv/workspace2/foo')
  })

  it('does not map /workspace paths when a different server workspace is set', () => {
    expect(toClientPath('/workspace/project', '/home/user/ws', '/srv/workspace')).toBe('/workspace/project')
  })

  it('ignores a trailing slash on serverWorkspace', () => {
    expect(toClientPath('/srv/workspace/project-one', '/home/user/ws', '/srv/workspace/')).toBe(
      '/home/user/ws/project-one',
    )
  })

  it('treats an empty serverWorkspace as the default /workspace', () => {
    expect(toClientPath('/workspace/project-one', '/home/user/ws', '')).toBe('/home/user/ws/project-one')
    expect(toClientPath('/abc/foo', '/client', '')).toBe('/abc/foo')
  })
})
