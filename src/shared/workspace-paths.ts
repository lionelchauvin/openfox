const DEFAULT_SERVER_WORKSPACE = '/workspace'

function stripTrailingSlash(path: string): string {
  return path.replace(/\/+$/, '')
}

/**
 * Map a client-side path to the server workspace path under serverWorkspace.
 * Returns the path unchanged when clientWorkspace is unset or the path is not
 * under it (boundary-checked, so /home/user/ws2 is not under /home/user/ws).
 */
export function toWorkspacePath(
  path: string,
  clientWorkspace: string | undefined,
  serverWorkspace?: string | undefined,
): string {
  if (!clientWorkspace) return path
  const base = stripTrailingSlash(clientWorkspace)
  const prefix = stripTrailingSlash(serverWorkspace ?? DEFAULT_SERVER_WORKSPACE) || DEFAULT_SERVER_WORKSPACE
  if (path === base || path.startsWith(base + '/')) {
    return prefix + path.substring(base.length)
  }
  return path
}

/**
 * Map a server workspace path under serverWorkspace to the client-side path.
 * Returns the path unchanged when clientWorkspace is unset or the path is not
 * under serverWorkspace (boundary-checked, so /workspaces/bar is not mapped).
 */
export function toClientPath(
  path: string,
  clientWorkspace: string | undefined,
  serverWorkspace?: string | undefined,
): string {
  if (!clientWorkspace) return path
  const base = stripTrailingSlash(clientWorkspace)
  const prefix = stripTrailingSlash(serverWorkspace ?? DEFAULT_SERVER_WORKSPACE) || DEFAULT_SERVER_WORKSPACE
  if (path === prefix || path.startsWith(prefix + '/')) {
    return base + path.substring(prefix.length)
  }
  return path
}
