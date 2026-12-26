/**
 * Workspace Types
 *
 * Types related to workspace management in OpenFox.
 */

/**
 * Arguments for the workspace tool
 */
export interface WorkspaceArgs {
  action: 'switch' | 'list' | 'delete'
  target?: string
  branch?: string
  sourceBranch?: string
  force?: boolean
}

/**
 * Information about a workspace
 */
export interface WorkspaceInfo {
  path: string
  name: string
  branch: string | null
}

/**
 * Result of workspace operations
 */
export interface WorkspaceResult {
  path: string
  name: string
}

/**
 * Information about a git branch
 */
export interface BranchInfo {
  name: string
  current: boolean
}

/**
 * Configuration for workspace setup commands
 */
export interface WorkspaceConfig {
  setup?: string[]
}
