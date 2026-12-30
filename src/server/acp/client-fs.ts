export const CLIENT_FS_TIMEOUT_MS = 60_000

/**
 * Create a monotonically increasing id allocator for outgoing JSON-RPC
 * requests. Shared between ElicitationTracker and ClientFsTracker so ids
 * never collide on the same protocol channel.
 */
export function createOutboundIdAllocator(): () => number {
  let nextId = 0
  return () => ++nextId
}

/**
 * Look up and remove the pending entry matching a JSON-RPC response id.
 * Returns undefined when the id is not a number or no request is pending.
 * Shared by ElicitationTracker and ClientFsTracker response handling.
 */
export function takePendingResponse<T>(pending: Map<number, T>, response: { id?: unknown }): T | undefined {
  if (typeof response.id !== 'number') {
    return undefined
  }
  const entry = pending.get(response.id)
  if (entry === undefined) {
    return undefined
  }
  pending.delete(response.id)
  return entry
}

export function resolvePendingResponse<
  TEntry extends { sessionId: string },
  R extends { id?: unknown; error?: unknown },
>(
  pending: Map<number, TEntry>,
  response: R,
  onError: (entry: TEntry) => void,
  onResult: (entry: TEntry, response: R) => void,
): boolean {
  const entry = takePendingResponse(pending, response)
  if (entry === undefined) {
    return false
  }
  if (response.error !== undefined && response.error !== null) {
    onError(entry)
  } else {
    onResult(entry, response)
  }
  return true
}

export function settlePendingRequest<TEntry extends { sessionId: string }>(
  pending: Map<number, TEntry>,
  id: number,
  write: ((line: string) => void) | undefined,
  onSettle: (entry: TEntry) => void,
): boolean {
  const entry = pending.get(id)
  if (entry === undefined) {
    return false
  }
  pending.delete(id)
  if (write) {
    write(
      JSON.stringify({
        jsonrpc: '2.0',
        id,
        error: { code: -32800, message: 'Request cancelled' },
      }) + '\n',
    )
  }
  onSettle(entry)
  return true
}

export function cancelPendingRequests<TEntry extends { sessionId: string }>(
  pending: Map<number, TEntry>,
  predicate: (entry: TEntry) => boolean,
  write: ((line: string) => void) | undefined,
  onSettle: (entry: TEntry) => void,
): number {
  let count = 0
  for (const [id, entry] of Array.from(pending.entries())) {
    if (!predicate(entry)) {
      continue
    }
    if (settlePendingRequest(pending, id, write, onSettle)) {
      count++
    }
  }
  return count
}

export function cancelPendingRequestsForSession<TEntry extends { sessionId: string }>(
  pending: Map<number, TEntry>,
  sessionId: string,
  write: ((line: string) => void) | undefined,
  onSettle: (entry: TEntry) => void,
): number {
  return cancelPendingRequests(pending, (entry) => entry.sessionId === sessionId, write, onSettle)
}

interface PendingFsRequest {
  kind: 'read' | 'write'
  sessionId: string
  write: (line: string) => void
  resolve: (value: unknown) => void
  reject: (error: Error) => void
  timer: ReturnType<typeof setTimeout>
}

function responseErrorToError(error: unknown): Error {
  if (error !== null && typeof error === 'object') {
    const message = (error as { message?: unknown }).message
    if (typeof message === 'string' && message.length > 0) {
      return new Error(message)
    }
  }
  return new Error('Client filesystem request failed')
}

/**
 * Tracks outgoing fs/read_text_file and fs/write_text_file requests to the
 * ACP client. Requests settle on the client's response, on cancellation
 * (session close/cancel, $/cancel_request) or on timeout — each path writes a
 * -32800 error frame through the stored write callback so the client's pending
 * request UI goes away.
 */
export class ClientFsTracker {
  private readonly pending = new Map<number, PendingFsRequest>()
  private readonly idAllocator: () => number
  private readonly timeoutMs: number

  constructor(options?: { idAllocator?: () => number; timeoutMs?: number }) {
    this.idAllocator = options?.idAllocator ?? createOutboundIdAllocator()
    this.timeoutMs = options?.timeoutMs ?? CLIENT_FS_TIMEOUT_MS
  }

  readTextFile(
    write: (line: string) => void,
    params: { sessionId: string; path: string; line?: number; limit?: number },
  ): Promise<string> {
    return this.request<string>(write, 'read', params.sessionId, {
      method: 'fs/read_text_file',
      params: {
        sessionId: params.sessionId,
        path: params.path,
        ...(params.line !== undefined ? { line: params.line } : {}),
        ...(params.limit !== undefined ? { limit: params.limit } : {}),
      },
    })
  }

  writeTextFile(
    write: (line: string) => void,
    params: { sessionId: string; path: string; content: string },
  ): Promise<void> {
    return this.request<void>(write, 'write', params.sessionId, {
      method: 'fs/write_text_file',
      params: {
        sessionId: params.sessionId,
        path: params.path,
        content: params.content,
      },
    })
  }

  handleResponse(response: { id?: unknown; result?: unknown; error?: unknown }): boolean {
    const pending = takePendingResponse(this.pending, response)
    if (pending === undefined) {
      return false
    }
    clearTimeout(pending.timer)
    if (response.error !== undefined && response.error !== null) {
      pending.reject(responseErrorToError(response.error))
      return true
    }
    if (pending.kind === 'read') {
      const content = (response.result as { content?: unknown } | undefined)?.content
      if (typeof content === 'string') {
        pending.resolve(content)
      } else {
        pending.reject(new Error('fs/read_text_file response is missing a string content field'))
      }
      return true
    }
    pending.resolve(undefined)
    return true
  }

  cancelByRequestId(requestId: number): boolean {
    if (!this.pending.has(requestId)) {
      return false
    }
    this.settle(requestId, 'Request cancelled')
    return true
  }

  cancelForSession(sessionId: string): number {
    let count = 0
    for (const [id, pending] of Array.from(this.pending.entries())) {
      if (pending.sessionId !== sessionId) {
        continue
      }
      this.settle(id, 'Request cancelled')
      count++
    }
    return count
  }

  private request<T>(
    write: (line: string) => void,
    kind: 'read' | 'write',
    sessionId: string,
    frame: { method: string; params: Record<string, unknown> },
  ): Promise<T> {
    const id = this.idAllocator()
    let resolveRequest: (value: T) => void = () => {}
    let rejectRequest: (error: Error) => void = () => {}
    const promise = new Promise<T>((resolve, reject) => {
      resolveRequest = resolve
      rejectRequest = reject
    })
    const timer = setTimeout(() => {
      this.settle(id, `Request timed out after ${this.timeoutMs}ms`)
    }, this.timeoutMs)
    timer.unref?.()
    this.pending.set(id, {
      kind,
      sessionId,
      write,
      resolve: resolveRequest as (value: unknown) => void,
      reject: rejectRequest,
      timer,
    })
    write(JSON.stringify({ jsonrpc: '2.0', id, method: frame.method, params: frame.params }) + '\n')
    return promise
  }

  private settle(id: number, message: string): void {
    const pending = this.pending.get(id)
    if (!pending) {
      return
    }
    this.pending.delete(id)
    clearTimeout(pending.timer)
    pending.write(
      JSON.stringify({
        jsonrpc: '2.0',
        id,
        error: { code: -32800, message },
      }) + '\n',
    )
    pending.reject(new Error(message))
  }
}
