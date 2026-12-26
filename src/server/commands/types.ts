/**
 * Command System Types
 */

export interface CommandMetadata {
  id: string
  name: string
  /** Human-readable description of what the command does (advertised to ACP clients). */
  description?: string
  /** Hint describing the command's expected input, shown when it hasn't been provided. */
  inputHint?: string
  agentMode?: string
  /** Set when the command is contributed by a plugin (its package name). */
  pluginId?: string
}

export interface CommandDefinition {
  metadata: CommandMetadata
  prompt: string
}
