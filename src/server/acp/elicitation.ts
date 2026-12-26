import type { ChoiceOption } from '../../shared/protocol.js'
import { createOutboundIdAllocator, takePendingResponse } from './client-fs.js'

export type AskUserType = 'text' | 'confirm' | 'choice'

export type ElicitationOutcome =
  { kind: 'accept'; content: Record<string, unknown> | null } | { kind: 'decline' } | { kind: 'cancel' }

export interface ElicitationRequestParams {
  sessionId: string
  toolCallId?: string
  message: string
  requestedSchema: Record<string, unknown>
}

export function askUserRequestedSchema(type: AskUserType, options?: ChoiceOption[]): Record<string, unknown> {
  if (type === 'choice') {
    return {
      type: 'object',
      properties: {
        answer: {
          type: 'string',
          oneOf: (options ?? []).map((option) => ({
            const: option.value,
            title: option.label,
            ...(option.description !== undefined ? { description: option.description } : {}),
          })),
        },
      },
      required: ['answer'],
    }
  }
  return {
    type: 'object',
    properties: {
      answer: type === 'confirm' ? { type: 'boolean' } : { type: 'string' },
    },
    required: ['answer'],
  }
}

export function elicitationContentToAnswer(type: AskUserType, content: Record<string, unknown> | null): string | null {
  const answer = content?.['answer']
  if (type === 'confirm') {
    return answer === true ? 'yes' : answer === false ? 'no' : null
  }
  if (typeof answer === 'string') {
    return answer
  }
  return null
}

export class ElicitationTracker {
  private readonly idAllocator: () => number
  private readonly pending = new Map<
    number,
    { sessionId: string; toolCallId?: string; resolve: (outcome: ElicitationOutcome) => void }
  >()

  constructor(options?: { idAllocator?: () => number }) {
    this.idAllocator = options?.idAllocator ?? createOutboundIdAllocator()
  }

  requestElicitation(write: (line: string) => void, params: ElicitationRequestParams): Promise<ElicitationOutcome> {
    const id = this.idAllocator()
    let resolveOutcome: (outcome: ElicitationOutcome) => void = () => {}
    const promise = new Promise<ElicitationOutcome>((resolve) => {
      resolveOutcome = resolve
    })
    this.pending.set(id, {
      sessionId: params.sessionId,
      ...(params.toolCallId !== undefined ? { toolCallId: params.toolCallId } : {}),
      resolve: resolveOutcome,
    })
    write(
      JSON.stringify({
        jsonrpc: '2.0',
        id,
        method: 'elicitation/create',
        params: {
          sessionId: params.sessionId,
          ...(params.toolCallId !== undefined ? { toolCallId: params.toolCallId } : {}),
          mode: 'form',
          message: params.message,
          requestedSchema: params.requestedSchema,
        },
      }) + '\n',
    )
    return promise
  }

  handleResponse(response: {
    id?: unknown
    result?: { action?: unknown; content?: unknown } | undefined
    error?: unknown
  }): boolean {
    const pending = takePendingResponse(this.pending, response)
    if (pending === undefined) {
      return false
    }
    if (response.error !== undefined && response.error !== null) {
      pending.resolve({ kind: 'cancel' })
    } else if (response.result?.action === 'accept') {
      const rawContent = response.result?.content
      pending.resolve({
        kind: 'accept',
        content: rawContent !== null && typeof rawContent === 'object' ? (rawContent as Record<string, unknown>) : null,
      })
    } else if (response.result?.action === 'decline') {
      pending.resolve({ kind: 'decline' })
    } else {
      pending.resolve({ kind: 'cancel' })
    }
    return true
  }

  // Settle a pending request as cancelled. The -32800 frame is only written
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
    pending.resolve({ kind: 'cancel' })
  }

  cancelByRequestId(requestId: number, write?: (line: string) => void): boolean {
    if (!this.pending.has(requestId)) {
      return false
    }
    this.settle(requestId, write)
    return true
  }

  cancelByToolCallId(toolCallId: string, write?: (line: string) => void): boolean {
    let cancelled = false
    for (const [id, pending] of this.pending) {
      if (pending.toolCallId === toolCallId) {
        this.settle(id, write)
        cancelled = true
      }
    }
    return cancelled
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
