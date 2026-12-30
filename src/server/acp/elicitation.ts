import type { ChoiceOption } from '../../shared/protocol.js'
import {
  cancelPendingRequests,
  cancelPendingRequestsForSession,
  createOutboundIdAllocator,
  resolvePendingResponse,
  settlePendingRequest,
} from './client-fs.js'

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
    return resolvePendingResponse(
      this.pending,
      response,
      (pending) => pending.resolve({ kind: 'cancel' }),
      (pending, response) => {
        if (response.result?.action === 'accept') {
          const rawContent = response.result?.content
          pending.resolve({
            kind: 'accept',
            content:
              rawContent !== null && typeof rawContent === 'object' ? (rawContent as Record<string, unknown>) : null,
          })
        } else if (response.result?.action === 'decline') {
          pending.resolve({ kind: 'decline' })
        } else {
          pending.resolve({ kind: 'cancel' })
        }
      },
    )
  }

  cancelByRequestId(requestId: number, write?: (line: string) => void): boolean {
    return settlePendingRequest(this.pending, requestId, write, (pending) => pending.resolve({ kind: 'cancel' }))
  }

  cancelByToolCallId(toolCallId: string, write?: (line: string) => void): boolean {
    return (
      cancelPendingRequests(
        this.pending,
        (pending) => pending.toolCallId === toolCallId,
        write,
        (pending) => pending.resolve({ kind: 'cancel' }),
      ) > 0
    )
  }

  cancelForSession(sessionId: string, write?: (line: string) => void): number {
    return cancelPendingRequestsForSession(this.pending, sessionId, write, (pending) =>
      pending.resolve({ kind: 'cancel' }),
    )
  }
}
