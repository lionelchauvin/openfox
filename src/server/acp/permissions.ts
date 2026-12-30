import type { AcpToolKind } from './notifications.js'
import {
  cancelPendingRequests,
  cancelPendingRequestsForSession,
  createOutboundIdAllocator,
  resolvePendingResponse,
  settlePendingRequest,
} from './client-fs.js'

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
    return resolvePendingResponse(
      this.pending,
      response,
      (pending) => pending.resolve({ ...DENY }),
      (pending, response) => {
        const outcome = response.result?.outcome as { outcome?: unknown; optionId?: unknown } | undefined
        if (outcome?.outcome === 'selected' && typeof outcome.optionId === 'string') {
          pending.resolve(permissionOutcomeToDecision(outcome.optionId))
        } else {
          pending.resolve({ ...DENY })
        }
      },
    )
  }

  hasPendingCallId(callId: string): boolean {
    for (const pending of this.pending.values()) {
      if (pending.callId === callId) {
        return true
      }
    }
    return false
  }

  cancelByCallId(callId: string, write?: (line: string) => void): boolean {
    return (
      cancelPendingRequests(
        this.pending,
        (pending) => pending.callId === callId,
        write,
        (pending) => pending.resolve({ ...DENY }),
      ) > 0
    )
  }

  cancelByRequestId(requestId: number, write?: (line: string) => void): boolean {
    return settlePendingRequest(this.pending, requestId, write, (pending) => pending.resolve({ ...DENY }))
  }

  cancelForSession(sessionId: string, write?: (line: string) => void): number {
    return cancelPendingRequestsForSession(this.pending, sessionId, write, (pending) => pending.resolve({ ...DENY }))
  }
}
