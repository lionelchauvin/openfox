/**
 * Mapping of OpenFox commands to the ACP `AvailableCommand` surface.
 *
 * An OpenFox command is invoked by its `id` (e.g. `/commit-push`), so the ACP
 * `name` is the id; the human label/description is advertised alongside it.
 */

import type { CommandDefinition } from '../commands/types.js'
import { extractTemplateParams } from '../tasks/slash.js'

export interface AcpAvailableCommand {
  /** Invocation name — the command `id` (what the client types after `/`). */
  name: string
  /** Human-readable description of what the command does. */
  description: string
  /** Optional unstructured text input hint, present when the command takes input. */
  input?: { hint: string }
}

export function toAcpAvailableCommands(commands: CommandDefinition[]): AcpAvailableCommand[] {
  return commands.map((command) => {
    const description = command.metadata.description ?? command.metadata.name
    // Prefer an explicit hint; otherwise derive one from the template
    // placeholders (the command accepts positional args in that order).
    const placeholders = extractTemplateParams(command.prompt)
    const hint = command.metadata.inputHint ?? (placeholders.length > 0 ? placeholders.join(', ') : undefined)
    return {
      name: command.metadata.id,
      description,
      ...(hint ? { input: { hint } } : {}),
    }
  })
}
