import type { AcpToolKind } from './notifications.js'
import { createOutboundIdAllocator, takePendingResponse } from './client-fs.js'

export interface PermissionOption {
  optionId: string
  kind: string
  name: string
}

export interface PermissionRequestParams {
  sessionId: string
  callId: string
  title: string
  kind: AcpToolKind
}

export interface PermissionDecision {
  approved: boolean
  alwaysAllow: boolean
}

const DENY: PermissionDecision = { approved: false, alwaysAllow: false }

export function buildPermissionOptions(): PermissionOption[] {
  return [
    { optionId: 'allow_once', kind: 'allow_once', name: 'Allow once' },
    { optionId: 'allow_always', kind: 'allow_always', name: 'Always allow' },
    { optionId: 'reject_once', kind: 'reject_once', name: 'Reject' },
  ]
}

export function permissionOutcomeToDecision(optionId: string): PermissionDecision {
  if (optionId === 'allow_once') {
    return { approved: true, alwaysAllow: false }
  }
  if (optionId === 'allow_always') {
    return { approved: true, alwaysAllow: true }
  }
  return { ...DENY }
}

export function confirmationTitle(
  tool: string,
  paths: string[],
  reason: 'outside_workdir' | 'sensitive_file' | 'both' | 'dangerous_command' | 'git_no_verify',
): string {
  const joined = paths.join(', ')
  switch (reason) {
    case 'dangerous_command':
      return `${tool}: dangerous command (${joined})`
    case 'git_no_verify':
      return `${tool}: git --no-verify detected`
    case 'sensitive_file':
      return `${tool}: sensitive file access: ${joined}`
    case 'both':
      return `${tool}: sensitive files outside project: ${joined}`
    case 'outside_workdir':
    default:
      return `${tool}: access request: ${joined}`
  }
}

export class PermissionTracker {
  private readonly idAllocator: () => number
  private readonly pending = new Map<
    number,
    { sessionId: string; callId: string; resolve: (decision: PermissionDecision) => void }
  >()

  constructor(options?: { idAllocator?: () => number }) {
    this.idAllocator = options?.idAllocator ?? createOutboundIdAllocator()
  }

  requestPermission(write: (line: string) => void, params: PermissionRequestParams): Promise<PermissionDecision> {
    const id = this.idAllocator()
    let resolveDecision: (decision: PermissionDecision) => void = () => {}
    const promise = new Promise<PermissionDecision>((resolve) => {
      resolveDecision = resolve
    })
    this.pending.set(id, { sessionId: params.sessionId, callId: params.callId, resolve: resolveDecision })
    write(
      JSON.stringify({
        jsonrpc: '2.0',
        id,
        method: 'session/request_permission',
        params: {
          sessionId: params.sessionId,
          toolCall: { toolCallId: params.callId, title: params.title, kind: params.kind },
          options: buildPermissionOptions(),
        },
      }) + '\n',
    )
    return promise
  }

  handleResponse(response: { id?: unknown; result?: { outcome?: unknown } | undefined; error?: unknown }): boolean {
    const pending = takePendingResponse(this.pending, response)
    if (pending === undefined) {
      return false
    }
    if (response.error !== undefined && response.error !== null) {
      pending.resolve({ ...DENY })
      return true
    }
    const outcome = response.result?.outcome as { outcome?: unknown; optionId?: unknown } | undefined
    if (outcome?.outcome === 'selected' && typeof outcome.optionId === 'string') {
      pending.resolve(permissionOutcomeToDecision(outcome.optionId))
    } else {
      pending.resolve({ ...DENY })
    }
    return true
  }

  hasPendingCallId(callId: string): boolean {
    for (const pending of this.pending.values()) {
      if (pending.callId === callId) {
        return true
      }
    }
    return false
  }

  // Settle a pending request as denied. The -32800 frame is only written
  // when a write callback is given — the client may already be gone
  // (stdin close), and writing to the closed pipe would throw EPIPE.
  private settle(id: number, write: ((line: string) => void) | undefined): void {
    const pending = this.pending.get(id)
    if (!pending) {
      return
    }
    this.pending.delete(id)
    if (write) {
      write(
        JSON.stringify({
          jsonrpc: '2.0',
          id,
          error: { code: -32800, message: 'Request cancelled' },
        }) + '\n',
      )
    }
    pending.resolve({ ...DENY })
  }

  cancelByCallId(callId: string, write?: (line: string) => void): boolean {
    let cancelled = false
    for (const [id, pending] of this.pending) {
      if (pending.callId === callId) {
        this.settle(id, write)
        cancelled = true
      }
    }
    return cancelled
  }

  cancelByRequestId(requestId: number, write?: (line: string) => void): boolean {
    if (!this.pending.has(requestId)) {
      return false
    }
    this.settle(requestId, write)
    return true
  }

  cancelForSession(sessionId: string, write?: (line: string) => void): number {
    let count = 0
    for (const [id, pending] of Array.from(this.pending.entries())) {
      if (pending.sessionId !== sessionId) {
        continue
      }
      this.settle(id, write)
      count++
    }
    return count
  }
}
