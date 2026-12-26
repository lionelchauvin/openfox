// @vitest-environment node
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { createAcpServer } from './server.js'
import { askUserTool, AskUserInterrupt, awaitAnswer, cancelQuestion, hasPendingQuestion } from '../tools/ask.js'
import { registerPathConfirmation, providePathConfirmation, isPathAllowed } from '../tools/path-security.js'
import type { Config } from '../../shared/types.js'

const mockStore = vi.hoisted(() => {
  type StoredEventLike = {
    seq: number
    timestamp: number
    sessionId: string
    type: string
    data: Record<string, unknown>
  }
  const sessionEvents: Record<string, unknown[]> = {}
  const subscribers: Record<string, Set<(event: StoredEventLike) => void>> = {}
  return {
    sessionEvents,
    append(sessionId: string, event: { type: string; data: Record<string, unknown> }) {
      const list = (sessionEvents[sessionId] = sessionEvents[sessionId] ?? [])
      const seq = list.reduce((max: number, e) => Math.max(max, (e as StoredEventLike).seq), 0) + 1
      const stored: StoredEventLike = { seq, timestamp: Date.now(), sessionId, ...event }
      list.push(stored)
      const sessionSubs = subscribers[sessionId]
      if (sessionSubs) {
        for (const callback of Array.from(sessionSubs)) {
          callback(stored)
        }
      }
      return stored
    },
    getEvents(sessionId: string) {
      return sessionEvents[sessionId] ?? []
    },
    getEventsSinceSnapshot(sessionId: string) {
      return { snapshot: undefined, events: sessionEvents[sessionId] ?? [] }
    },
    subscribe(sessionId: string) {
      const queue: StoredEventLike[] = []
      let resolveNext: ((value: IteratorResult<StoredEventLike>) => void) | null = null
      let closed = false
      const set = (subscribers[sessionId] = subscribers[sessionId] ?? new Set())
      const callback = (event: StoredEventLike) => {
        if (closed) return
        if (resolveNext) {
          const resolve = resolveNext
          resolveNext = null
          resolve({ value: event, done: false })
        } else {
          queue.push(event)
        }
      }
      set.add(callback)
      const unsubscribe = () => {
        closed = true
        set.delete(callback)
        if (resolveNext) {
          const resolve = resolveNext
          resolveNext = null
          resolve({ value: undefined, done: true })
        }
      }
      return {
        iterator: {
          [Symbol.asyncIterator]() {
            return this
          },
          next() {
            if (closed) return Promise.resolve({ value: undefined, done: true })
            const queued = queue.shift()
            if (queued) return Promise.resolve({ value: queued, done: false })
            return new Promise<IteratorResult<StoredEventLike>>((resolve) => {
              resolveNext = resolve
            })
          },
          return() {
            unsubscribe()
            return Promise.resolve({ value: undefined, done: true })
          },
        },
        unsubscribe,
      }
    },
    subscribeAll() {
      return {
        iterator: (async function* () {})(),
        unsubscribe: () => {},
      }
    },
    reset() {
      for (const key of Object.keys(sessionEvents)) {
        delete sessionEvents[key]
      }
      for (const key of Object.keys(subscribers)) {
        subscribers[key].clear()
        delete subscribers[key]
      }
    },
  }
})

const mockOrchestrator = vi.hoisted(() => ({
  runChatTurn: vi.fn(async (_options: unknown) => {}),
}))

const mockChatHandler = vi.hoisted(() => ({
  stopSessionExecution: vi.fn(),
}))

vi.mock('../events/store.js', () => ({
  getEventStore: () => mockStore,
  initEventStore: () => mockStore,
}))

vi.mock('../chat/orchestrator.js', () => mockOrchestrator)

vi.mock('../session/chat-handler.js', () => mockChatHandler)

vi.mock('../utils/session-utils.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../utils/session-utils.js')>()
  return {
    ...actual,
    buildRunChatTurnParams: (params: unknown) => params,
  }
})

vi.mock('node:readline', () => ({
  createInterface: vi.fn(() => ({
    on: vi.fn((event: string, handler: (line: string) => void) => {
      if (event === 'line') {
        ;(globalThis as Record<string, unknown>).readlineHandler = handler
      }
      if (event === 'close') {
        ;(globalThis as Record<string, unknown>).readlineCloseHandler = handler
      }
    }),
    close: vi.fn(),
  })),
}))

vi.mock('../db/index.js', () => ({
  initDatabase: vi.fn(() => {
    const db = {
      prepare: () => db,
      get: () => undefined,
      all: () => [],
      run: () => db,
      exec: () => db,
    }
    return db
  }),
}))

vi.mock('../provider-manager.js', () => ({
  createProviderManager: vi.fn(() => ({
    getLLMClient: vi.fn(() => ({
      getBackend: () => 'vllm',
      getModel: () => 'test-model',
    })),
    getActiveProviderId: vi.fn(() => 'test'),
    getActiveProvider: vi.fn(() => ({ name: 'Test Provider' })),
    getDefaultModelSelection: vi.fn(() => undefined),
    getCurrentModel: vi.fn(() => undefined),
    getProviders: vi.fn(() => []),
  })),
  parseDefaultModelSelection: (selection?: string): { providerId: string | undefined; model: string | undefined } => {
    if (!selection) return { providerId: undefined, model: undefined }
    const slashIndex = selection.indexOf('/')
    if (slashIndex === -1) return { providerId: selection, model: undefined }
    return {
      providerId: selection.substring(0, slashIndex),
      model: selection.substring(slashIndex + 1),
    }
  },
}))

vi.mock('../session/manager.js', () => {
  class MockSessionManager {
    queueMessageCalls: unknown[][] = []
    sessions = new Map<string, boolean>()
    setRunningCalls: Array<[string, boolean]> = []
    setModeResult?: unknown
    getProject(projectId: string) {
      return { id: projectId, workdir: '/tmp/test' }
    }
    getProjectWorkdir() {
      return '/tmp/test'
    }
    resolveEffectiveProviderModel() {
      return { providerId: null, model: null }
    }
    createSession(projectId: string, title?: string, providerId?: string | null, providerModel?: string | null) {
      const session = {
        id: `session-${Math.floor(Math.random() * 1e9).toString(36)}`,
        projectId,
        workdir: '/tmp/test',
        title: title ?? 'New Session',
        providerId: providerId ?? null,
        providerModel: providerModel ?? null,
        isRunning: false,
      }
      this.sessions.set(session.id, false)
      return session
    }
    getSession(sessionId: string) {
      const isRunning = this.sessions.get(sessionId)
      return isRunning === undefined ? undefined : { id: sessionId, isRunning }
    }
    setRunning(sessionId: string, isRunning: boolean) {
      this.setRunningCalls.push([sessionId, isRunning])
      this.sessions.set(sessionId, isRunning)
    }
    setMode(sessionId: string, _modeId: string) {
      return this.setModeResult ?? this.getSession(sessionId)
    }
    static instances: MockSessionManager[] = []
    emptyDrain = false
    constructor(_providerManager: unknown) {
      MockSessionManager.instances.push(this)
    }
    queueMessage(...args: unknown[]) {
      this.queueMessageCalls.push(args)
    }
    addMessageCalls: Array<{ sessionId: string; content: string; attachments?: unknown[] }> = []
    addMessage(sessionId: string, message: { role: string; content: string; attachments?: unknown[] }) {
      this.addMessageCalls.push({
        sessionId,
        content: message.content,
        ...(message.attachments !== undefined ? { attachments: message.attachments } : {}),
      })
      const init = (mockStore
        .getEvents(sessionId)
        .find((event: unknown) => (event as { type?: string }).type === 'session.initialized') ?? undefined) as
        { data: Record<string, unknown> } | undefined
      const contextWindowId = init?.data['contextWindowId'] as string | undefined
      const messageId = crypto.randomUUID()
      mockStore.append(sessionId, {
        type: 'message.start',
        data: {
          messageId,
          role: 'user',
          content: message.content,
          ...(contextWindowId !== undefined && { contextWindowId }),
        },
      })
      mockStore.append(sessionId, { type: 'message.done', data: { messageId } })
      return { id: messageId, role: message.role, content: message.content, timestamp: new Date().toISOString() }
    }
    drainAsapMessages() {
      if (this.emptyDrain) return []
      const drained = this.queueMessageCalls.map((args) => ({ content: args[2], attachments: args[3] }))
      this.queueMessageCalls = []
      return drained
    }
    clearMessageQueue() {}
    listSessions() {
      return []
    }
    deleteSession() {}
    renameSession() {}
  }
  ;(globalThis as Record<string, unknown>).MockSessionManager = MockSessionManager
  return { SessionManager: MockSessionManager }
})

type MockManagerLike = {
  emptyDrain: boolean
  queueMessageCalls: unknown[][]
  addMessageCalls: Array<{ sessionId: string; content: string; attachments?: unknown[] }>
  setRunningCalls: Array<[string, boolean]>
  setModeResult?: unknown
  getSession(sessionId: string): { id: string; isRunning: boolean } | undefined
  setRunning(sessionId: string, isRunning: boolean): void
}
const mockManagers = () =>
  ((globalThis as Record<string, unknown>).MockSessionManager as unknown as { instances: MockManagerLike[] }).instances

describe('ACP server session/prompt turn streaming', () => {
  let handler: ((line: string) => Promise<void>) | undefined
  let writeMock: ReturnType<typeof vi.fn>
  let originalWrite: typeof process.stdout.write
  let requestCounter = 0
  let lastTurnOptions: unknown

  const parseLines = () => {
    const calls = (writeMock as ReturnType<typeof vi.fn>).mock.calls as Array<[string]>
    return calls.map((call) => JSON.parse(call[0]))
  }

  const sendRequest = (method: string, params?: unknown) =>
    (handler as (line: string) => Promise<void>)(
      JSON.stringify({ jsonrpc: '2.0', id: ++requestCounter, method, params }),
    )

  const sendRequestAndParse = async (method: string, params?: unknown) => {
    await sendRequest(method, params)
    return parseLines().at(-1) as Record<string, unknown>
  }

  const createSession = async (projectId: string) => {
    const response = await sendRequestAndParse('session/new', { projectId })
    expect(response.error).toBeUndefined()
    return (response.result as { sessionId: string }).sessionId
  }

  // Poll the written frames until one matches, resolving with the frame.
  const waitForLine = (
    predicate: (line: Record<string, unknown>) => boolean,
    timeoutMs = 2000,
  ): Promise<Record<string, unknown>> =>
    new Promise((resolve, reject) => {
      const start = Date.now()
      const check = () => {
        const found = parseLines().find((line) => line && predicate(line as Record<string, unknown>))
        if (found) {
          resolve(found as Record<string, unknown>)
          return
        }
        if (Date.now() - start > timeoutMs) {
          reject(new Error('Timed out waiting for a written frame'))
          return
        }
        setImmediate(check)
      }
      setImmediate(check)
    })

  // Start a turn whose (mock) agent asks a question: the turn registers the
  // pending question (as the real flow does when the agent calls ask_user),
  // appends the chat.ask_user event and blocks on the answer. The prompt is
  // fired (not awaited) because the handler only resolves once the turn
  // settles. Returns once the question is pending.
  const startAskUserTurn = async (
    sessionId: string,
    callId: string,
    type: 'text' | 'confirm' | 'choice',
    options?: Array<{ value: string; label: string }>,
  ) => {
    mockOrchestrator.runChatTurn.mockImplementation(async (turnOptions: unknown) => {
      lastTurnOptions = turnOptions
      const interrupt = await registerQuestion(sessionId, callId)
      if (!interrupt) {
        return
      }
      mockStore.append(sessionId, {
        type: 'chat.ask_user',
        data: { callId, question: 'Approve this step?', type, options },
      })
      const answerPromise = awaitAnswer(callId)
      if (answerPromise) {
        await answerPromise
      }
    })
    const promptId = ++requestCounter
    const promptPromise = (handler as (line: string) => Promise<void>)(
      JSON.stringify({
        jsonrpc: '2.0',
        id: promptId,
        method: 'session/prompt',
        params: { sessionId, content: 'Go' },
      }),
    )
    await new Promise<void>((resolve, reject) => {
      const start = Date.now()
      const check = () => {
        if (hasPendingQuestion(callId)) {
          resolve()
          return
        }
        if (Date.now() - start > 5000) {
          reject(new Error('Timed out waiting for the question to be registered'))
          return
        }
        setImmediate(check)
      }
      setImmediate(check)
    })
    return { promptId, promptPromise }
  }

  // Register a pending question for the session the way the turn does when
  // the agent calls ask_user, returning the interrupt (carrying the callId)
  const registerQuestion = async (sessionId: string, callId: string) => {
    let interrupt: AskUserInterrupt | null = null
    try {
      await askUserTool.execute(
        { question: 'Approve this step?' },
        { workdir: '/tmp/test', sessionId, sessionManager: {} as never, toolCallId: callId },
      )
    } catch (error) {
      interrupt = error as AskUserInterrupt
    }
    return interrupt
  }

  const startServer = (configOverride: Partial<Config> = {}) =>
    createAcpServer({
      llm: {
        baseUrl: 'http://localhost:8000/v1',
        model: 'test-model',
        timeout: 300000,
        idleTimeout: 300000,
        backend: 'vllm',
      },
      context: {
        maxTokens: 4096,
        compactionThreshold: 2048,
        compactionTarget: 2048,
      },
      agent: {
        maxIterations: 100,
        maxConsecutiveFailures: 3,
        toolTimeout: 30000,
      },
      server: {
        port: 10369,
        host: '127.0.0.1',
      },
      database: {
        path: ':memory:',
      },
      workdir: '/tmp/test',
      clientWorkspace: '/tmp/test',
      mcp: {
        servers: [],
      },
      workspace: {
        enabled: false,
      },
      features: {
        enableMcpServers: false,
        enableMcpTools: false,
      },
      ...configOverride,
    } as Config)

  beforeEach(async () => {
    mockStore.reset()
    requestCounter = 0
    lastTurnOptions = undefined
    mockManagers().length = 0
    ;(globalThis as Record<string, unknown>).readlineHandler = undefined
    ;(globalThis as Record<string, unknown>).readlineCloseHandler = undefined
    writeMock = vi.fn()
    originalWrite = process.stdout.write
    process.stdout.write = writeMock as never
    await startServer()
    handler = (globalThis as Record<string, unknown>).readlineHandler as (line: string) => Promise<void>
    await handler(JSON.stringify({ jsonrpc: '2.0', id: 'acp-init', method: 'initialize' }))
  })

  afterEach(() => {
    process.stdout.write = originalWrite
    vi.clearAllMocks()
  })

  it('streams session/update notifications and responds end_turn', async () => {
    const sessionId = await createSession('proj-1')

    const turnEvents: Array<{ type: string; data: Record<string, unknown> }> = [
      { type: 'message.start', data: { messageId: 'm1', role: 'assistant' } },
      { type: 'message.delta', data: { messageId: 'm1', content: 'Hello ' } },
      { type: 'message.delta', data: { messageId: 'm1', content: 'world' } },
      {
        type: 'tool.call',
        data: { toolCall: { id: 'tc1', name: 'read_file', arguments: { path: 'src/foo.ts' } } },
      },
      {
        type: 'tool.result',
        data: { toolCallId: 'tc1', result: { success: true, output: 'file content' } },
      },
      { type: 'message.done', data: { messageId: 'm1' } },
    ]
    mockOrchestrator.runChatTurn.mockImplementation(async () => {
      // Emit each event on a separate macrotask so the notifier consumer
      // drains them in order before the turn promise settles.
      for (const event of turnEvents) {
        mockStore.append(sessionId, event)
        await new Promise<void>((resolve) => setImmediate(resolve))
      }
    })

    const response = await sendRequestAndParse('session/prompt', { sessionId, content: 'Hello' })
    expect(response.error).toBeUndefined()
    expect(response.result).toEqual({ stopReason: 'end_turn' })

    const lines = parseLines()
    const updateIndexes = lines
      .map((line, index) => (line && (line as Record<string, unknown>).method === 'session/update' ? index : -1))
      .filter((index) => index >= 0)
    const responseIndex = lines.findIndex((line) => (line as Record<string, unknown>).id === requestCounter)
    expect(updateIndexes.at(-1)).toBeLessThan(responseIndex)

    const frames = updateIndexes
      .map((index) => (lines[index] as { params: { sessionId: string; update: unknown } }).params)
      // The available_commands_update frame (emitted after session/new) is not part
      // of the turn's stream
      .filter((frame) => (frame.update as { sessionUpdate?: string }).sessionUpdate !== 'available_commands_update')
    expect(frames.length).toBe(4)
    expect(frames[0]).toEqual({
      sessionId,
      update: { sessionUpdate: 'agent_message_chunk', messageId: 'm1', content: { type: 'text', text: 'Hello ' } },
    })
    expect(frames[1]).toEqual({
      sessionId,
      update: { sessionUpdate: 'agent_message_chunk', messageId: 'm1', content: { type: 'text', text: 'world' } },
    })
    expect(frames[2]).toEqual({
      sessionId,
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 'tc1',
        title: 'read_file src/foo.ts',
        kind: 'read',
        status: 'pending',
        rawInput: { path: 'src/foo.ts' },
        locations: [{ path: 'src/foo.ts' }],
      },
    })
    expect(frames[3]).toEqual({
      sessionId,
      update: {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'tc1',
        status: 'completed',
        content: [{ type: 'content', content: { type: 'text', text: 'file content' } }],
        rawOutput: { success: true, output: 'file content' },
      },
    })
  })

  it('emits a plan update for criteria.set', async () => {
    const sessionId = await createSession('proj-1')

    mockOrchestrator.runChatTurn.mockImplementation(async () => {
      mockStore.append(sessionId, {
        type: 'criteria.set',
        data: {
          criteria: [
            { id: 'c1', description: 'Task A', status: { type: 'pending' } },
            { id: 'c2', description: 'Task B', status: { type: 'completed' } },
          ],
        },
      })
    })

    const response = await sendRequestAndParse('session/prompt', { sessionId, content: 'Plan' })
    expect(response.result).toEqual({ stopReason: 'end_turn' })

    const lines = parseLines()
    const frames = lines
      .filter((line) => (line as Record<string, unknown>).method === 'session/update')
      .map((line) => (line as { params: { sessionId: string; update: unknown } }).params)
      .filter((frame) => (frame.update as { sessionUpdate?: string }).sessionUpdate !== 'available_commands_update')
    expect(frames).toEqual([
      {
        sessionId,
        update: {
          sessionUpdate: 'plan',
          entries: [
            { content: 'Task A', priority: 'medium', status: 'pending' },
            { content: 'Task B', priority: 'medium', status: 'completed' },
          ],
        },
      },
    ])
  })

  it('persists the user message with the current contextWindowId', async () => {
    const sessionId = await createSession('proj-1')

    const contextWindowId = crypto.randomUUID()
    mockStore.append(sessionId, {
      type: 'session.initialized',
      data: { projectId: 'proj-1', workdir: '/tmp/test', contextWindowId },
    })

    mockOrchestrator.runChatTurn.mockImplementation(async () => {})

    const response = await sendRequestAndParse('session/prompt', { sessionId, content: 'Do the thing' })
    expect(response.error).toBeUndefined()
    expect(response.result).toEqual({ stopReason: 'end_turn' })

    const events = mockStore.getEvents(sessionId) as Array<{ type: string; data: Record<string, unknown> }>
    const userStarts = events.filter((e) => e.type === 'message.start' && e.data['role'] === 'user')
    expect(userStarts).toHaveLength(1)
    expect(userStarts[0].data['contextWindowId']).toBe(contextWindowId)
  })

  it('responds cancelled when session/cancel aborts the turn', async () => {
    const sessionId = await createSession('proj-1')

    mockOrchestrator.runChatTurn.mockImplementation(async (options: unknown) => {
      const signal = (options as { signal?: AbortSignal }).signal
      mockStore.append(sessionId, { type: 'message.start', data: { messageId: 'm1', role: 'assistant' } })
      mockStore.append(sessionId, { type: 'message.delta', data: { messageId: 'm1', content: 'partial' } })
      await new Promise<void>((resolve) => {
        if (!signal || signal.aborted) {
          resolve()
          return
        }
        signal.addEventListener('abort', () => resolve(), { once: true })
      })
    })

    const promptId = ++requestCounter
    const promptPromise = (handler as (line: string) => Promise<void>)(
      JSON.stringify({
        jsonrpc: '2.0',
        id: promptId,
        method: 'session/prompt',
        params: { sessionId, content: 'Long task' },
      }),
    )
    await new Promise((resolve) => setTimeout(resolve, 10))

    const cancelResponse = await sendRequestAndParse('session/cancel', { sessionId })
    expect(cancelResponse.error).toBeUndefined()
    expect(cancelResponse.result).toEqual({ success: true })

    await promptPromise
    const promptResponse = parseLines().find((line) => (line as Record<string, unknown>).id === promptId) as Record<
      string,
      unknown
    >
    expect(promptResponse.result).toEqual({ stopReason: 'cancelled' })

    const lines = parseLines()
    const chunks = lines
      .filter((line) => (line as Record<string, unknown>).method === 'session/update')
      .map(
        (line) => (line as { params: { update: { sessionUpdate: string; content?: { text: string } } } }).params.update,
      )
      .filter((update) => update.sessionUpdate !== 'available_commands_update')
    expect(chunks).toEqual([
      { sessionUpdate: 'agent_message_chunk', messageId: 'm1', content: { type: 'text', text: 'partial' } },
    ])
  })

  it('responds cancelled when session/cancel arrives before the turn starts', async () => {
    const sessionId = await createSession('proj-1')

    mockOrchestrator.runChatTurn.mockImplementation(async (options: unknown) => {
      const signal = (options as { signal?: AbortSignal }).signal
      if (signal?.aborted) return
      mockStore.append(sessionId, { type: 'message.start', data: { messageId: 'm1', role: 'assistant' } })
      mockStore.append(sessionId, { type: 'message.delta', data: { messageId: 'm1', content: 'full stream' } })
      mockStore.append(sessionId, { type: 'message.done', data: { messageId: 'm1' } })
    })

    const promptId = ++requestCounter
    const promptPromise = (handler as (line: string) => Promise<void>)(
      JSON.stringify({
        jsonrpc: '2.0',
        id: promptId,
        method: 'session/prompt',
        params: { sessionId, content: 'Long task' },
      }),
    )

    // Cancel on the same tick, before the prompt handler yields — the turn must still be aborted
    const cancelId = ++requestCounter
    await (handler as (line: string) => Promise<void>)(
      JSON.stringify({
        jsonrpc: '2.0',
        id: cancelId,
        method: 'session/cancel',
        params: { sessionId },
      }),
    )
    await promptPromise

    const promptResponse = parseLines().find((line) => (line as Record<string, unknown>).id === promptId) as Record<
      string,
      unknown
    >
    expect(promptResponse.result).toEqual({ stopReason: 'cancelled' })

    const cancelResponse = parseLines().find((line) => (line as Record<string, unknown>).id === cancelId) as Record<
      string,
      unknown
    >
    expect(cancelResponse.result).toEqual({ success: true })

    expect(mockOrchestrator.runChatTurn).not.toHaveBeenCalled()
    // Only the command advertisement (available_commands_update, emitted after
    // session/new) may be present — no turn updates
    const updates = parseLines()
      .filter((line) => (line as Record<string, unknown>).method === 'session/update')
      .map((line) => (line as { params: { update: { sessionUpdate: string } } }).params.update)
      .filter((update) => update.sessionUpdate !== 'available_commands_update')
    expect(updates).toEqual([])
  })

  it('does not respond to an id-less session/cancel notification', async () => {
    const sessionId = await createSession('proj-1')

    const linesBefore = parseLines().length
    await (handler as (line: string) => Promise<void>)(
      JSON.stringify({
        jsonrpc: '2.0',
        method: 'session/cancel',
        params: { sessionId },
      }),
    )

    expect(parseLines().slice(linesBefore)).toEqual([])
  })

  it('responds cancelled when a cancel cleared the queue before the drain', async () => {
    const sessionId = await createSession('proj-1')

    // Cancel first (id-less notification): clears the queue and marks the session
    await (handler as (line: string) => Promise<void>)(
      JSON.stringify({
        jsonrpc: '2.0',
        method: 'session/cancel',
        params: { sessionId },
      }),
    )

    // Simulate the cancel having cleared the queue before the prompt's drain
    mockManagers().at(-1)!.emptyDrain = true

    const response = await sendRequestAndParse('session/prompt', { sessionId, content: 'Hello' })
    expect(response.result).toEqual({ stopReason: 'cancelled' })
    expect(mockOrchestrator.runChatTurn).not.toHaveBeenCalled()
  })

  it('waits for the active turn when prompting again mid-turn', async () => {
    const sessionId = await createSession('proj-1')

    let releaseTurn: (() => void) | undefined
    mockOrchestrator.runChatTurn.mockImplementation(async (options: unknown) => {
      const signal = (options as { signal?: AbortSignal }).signal
      mockStore.append(sessionId, { type: 'message.start', data: { messageId: 'm1', role: 'assistant' } })
      mockStore.append(sessionId, { type: 'message.delta', data: { messageId: 'm1', content: 'partial' } })
      await new Promise<void>((resolve) => {
        if (!signal || signal.aborted) {
          resolve()
          return
        }
        releaseTurn = resolve
        signal.addEventListener('abort', () => resolve(), { once: true })
      })
    })

    const prompt1Id = ++requestCounter
    const prompt1Promise = (handler as (line: string) => Promise<void>)(
      JSON.stringify({
        jsonrpc: '2.0',
        id: prompt1Id,
        method: 'session/prompt',
        params: { sessionId, content: 'First' },
      }),
    )
    await new Promise((resolve) => setTimeout(resolve, 10))

    const prompt2Id = ++requestCounter
    const prompt2Promise = (handler as (line: string) => Promise<void>)(
      JSON.stringify({
        jsonrpc: '2.0',
        id: prompt2Id,
        method: 'session/prompt',
        params: { sessionId, content: 'Second' },
      }),
    )

    // The second prompt must not start a concurrent turn
    expect(mockOrchestrator.runChatTurn).toHaveBeenCalledTimes(1)

    releaseTurn?.()
    await Promise.all([prompt1Promise, prompt2Promise])

    const prompt1Response = parseLines().find((line) => (line as Record<string, unknown>).id === prompt1Id) as Record<
      string,
      unknown
    >
    const prompt2Response = parseLines().find((line) => (line as Record<string, unknown>).id === prompt2Id) as Record<
      string,
      unknown
    >
    expect(prompt1Response.result).toEqual({ stopReason: 'end_turn' })
    expect(prompt2Response.result).toEqual({ stopReason: 'end_turn' })
  })

  it('resets the session running state when the turn ends', async () => {
    const sessionId = await createSession('proj-1')
    const manager = mockManagers().at(-1)!

    mockOrchestrator.runChatTurn.mockImplementation(async () => {
      // runChatTurn marks the session running itself and never resets it in its finally
      manager.setRunning(sessionId, true)
      mockStore.append(sessionId, { type: 'message.start', data: { messageId: 'm1', role: 'assistant' } })
      mockStore.append(sessionId, { type: 'message.done', data: { messageId: 'm1' } })
    })

    const response = await sendRequestAndParse('session/prompt', { sessionId, content: 'Hello' })
    expect(response.result).toEqual({ stopReason: 'end_turn' })

    expect(manager.setRunningCalls).toContainEqual([sessionId, false])
    expect(manager.getSession(sessionId)?.isRunning).toBe(false)
  })

  it('starts a turn when set_mode cached a snapshot taken while the session was running', async () => {
    const sessionId = await createSession('proj-1')
    const manager = mockManagers().at(-1)!

    // The set_mode snapshot was taken while the session was running, so its isRunning
    // flag is stale-true even though the session is not actually running
    manager.setModeResult = { id: sessionId, mode: 'builder', isRunning: true }

    const modeResponse = await sendRequestAndParse('session/set_mode', { sessionId, modeId: 'builder' })
    expect(modeResponse.error).toBeUndefined()

    mockOrchestrator.runChatTurn.mockImplementation(async () => {})

    const response = await sendRequestAndParse('session/prompt', { sessionId, content: 'Next' })
    expect(response.result).toEqual({ stopReason: 'end_turn' })
    expect(mockOrchestrator.runChatTurn).toHaveBeenCalledTimes(1)
  })

  it('cancels a stale pending question and starts a new turn when no turn is active', async () => {
    const sessionId = await createSession('proj-1')

    await registerQuestion(sessionId, 'call-stale')
    const answerPromise = awaitAnswer('call-stale')

    const response = await sendRequestAndParse('session/prompt', { sessionId, content: 'Fresh prompt' })
    expect(response.error).toBeUndefined()
    expect(response.result).toEqual({ stopReason: 'end_turn' })

    await expect(answerPromise).rejects.toThrow(/no longer active/i)
    expect(mockOrchestrator.runChatTurn).toHaveBeenCalledTimes(1)

    const events = mockStore.getEvents(sessionId) as Array<{ type: string; data: Record<string, unknown> }>
    const userStarts = events.filter((e) => e.type === 'message.start' && e.data['role'] === 'user')
    expect(userStarts).toHaveLength(1)
    expect(userStarts[0].data['content']).toBe('Fresh prompt')
  })

  it('treats a mid-turn prompt as the answer to the pending question', async () => {
    const sessionId = await createSession('proj-1')
    const manager = mockManagers().at(-1)!

    let releaseTurn: (() => void) | undefined
    mockOrchestrator.runChatTurn.mockImplementation(async (options: unknown) => {
      const signal = (options as { signal?: AbortSignal }).signal
      mockStore.append(sessionId, { type: 'message.start', data: { messageId: 'm1', role: 'assistant' } })
      mockStore.append(sessionId, { type: 'message.delta', data: { messageId: 'm1', content: 'partial' } })
      await new Promise<void>((resolve) => {
        if (!signal || signal.aborted) {
          resolve()
          return
        }
        releaseTurn = resolve
        signal.addEventListener('abort', () => resolve(), { once: true })
      })
    })

    const prompt1Id = ++requestCounter
    const prompt1Promise = (handler as (line: string) => Promise<void>)(
      JSON.stringify({
        jsonrpc: '2.0',
        id: prompt1Id,
        method: 'session/prompt',
        params: { sessionId, content: 'First' },
      }),
    )
    await new Promise((resolve) => setTimeout(resolve, 10))

    await registerQuestion(sessionId, 'call-mid')
    const answerPromise = awaitAnswer('call-mid')

    // The mid-turn prompt must answer the question, not queue a new user message
    const prompt2Id = ++requestCounter
    const prompt2Promise = (handler as (line: string) => Promise<void>)(
      JSON.stringify({
        jsonrpc: '2.0',
        id: prompt2Id,
        method: 'session/prompt',
        params: { sessionId, content: 'The answer' },
      }),
    )
    await new Promise((resolve) => setTimeout(resolve, 10))

    expect(mockOrchestrator.runChatTurn).toHaveBeenCalledTimes(1)
    expect(manager.queueMessageCalls).toEqual([])

    releaseTurn?.()
    await Promise.all([prompt1Promise, prompt2Promise])

    const prompt1Response = parseLines().find((line) => (line as Record<string, unknown>).id === prompt1Id) as Record<
      string,
      unknown
    >
    const prompt2Response = parseLines().find((line) => (line as Record<string, unknown>).id === prompt2Id) as Record<
      string,
      unknown
    >
    expect(prompt1Response.result).toEqual({ stopReason: 'end_turn' })
    expect(prompt2Response.result).toEqual({ stopReason: 'end_turn' })

    await expect(answerPromise).resolves.toBe('The answer')
  })

  it('rejects the pending question when session/cancel arrives', async () => {
    const sessionId = await createSession('proj-1')

    await registerQuestion(sessionId, 'call-cancel')
    const answerPromise = awaitAnswer('call-cancel')

    const response = await sendRequestAndParse('session/cancel', { sessionId })
    expect(response.error).toBeUndefined()
    expect(response.result).toEqual({ success: true })

    await expect(answerPromise).rejects.toThrow(/cancel/i)
  })

  it('cancels pending questions, aborts turns and exits when the client disconnects', async () => {
    const sessionId = await createSession('proj-1')
    const manager = mockManagers().at(-1)!

    mockOrchestrator.runChatTurn.mockImplementation(async (options: unknown) => {
      manager.setRunning(sessionId, true)
      const signal = (options as { signal?: AbortSignal }).signal
      mockStore.append(sessionId, { type: 'message.start', data: { messageId: 'm1', role: 'assistant' } })
      await new Promise<void>((resolve) => {
        if (!signal || signal.aborted) {
          resolve()
          return
        }
        signal.addEventListener('abort', () => resolve(), { once: true })
      })
    })

    const promptId = ++requestCounter
    const promptPromise = (handler as (line: string) => Promise<void>)(
      JSON.stringify({
        jsonrpc: '2.0',
        id: promptId,
        method: 'session/prompt',
        params: { sessionId, content: 'Long task' },
      }),
    )
    await new Promise((resolve) => setTimeout(resolve, 10))

    await registerQuestion(sessionId, 'call-disconnect')
    const answerPromise = awaitAnswer('call-disconnect')

    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never)
    try {
      ;((globalThis as Record<string, unknown>).readlineCloseHandler as () => void)()

      await promptPromise
      const promptResponse = parseLines().find((line) => (line as Record<string, unknown>).id === promptId) as Record<
        string,
        unknown
      >
      expect(promptResponse.result).toEqual({ stopReason: 'cancelled' })

      await expect(answerPromise).rejects.toThrow(/disconnected/i)
      expect(manager.setRunningCalls).toContainEqual([sessionId, false])
      expect(exitSpy).toHaveBeenCalledWith(0)
    } finally {
      exitSpy.mockRestore()
    }
  })

  it('force-exits when turns do not settle after the client disconnects', async () => {
    const sessionId = await createSession('proj-1')

    mockOrchestrator.runChatTurn.mockImplementation(() => new Promise<void>(() => {}))

    const promptId = ++requestCounter
    const promptPromise = (handler as (line: string) => Promise<void>)(
      JSON.stringify({
        jsonrpc: '2.0',
        id: promptId,
        method: 'session/prompt',
        params: { sessionId, content: 'Long task' },
      }),
    )
    await new Promise((resolve) => setTimeout(resolve, 10))

    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never)
    vi.useFakeTimers()
    try {
      ;((globalThis as Record<string, unknown>).readlineCloseHandler as () => void)()
      await vi.runOnlyPendingTimersAsync()
      expect(exitSpy).toHaveBeenCalledWith(0)
    } finally {
      vi.useRealTimers()
      exitSpy.mockRestore()
      void promptPromise
    }
  })

  it('logs incoming requests to stderr at debug level', async () => {
    const stderrMock = vi.spyOn(process.stderr, 'write').mockReturnValue(true)
    try {
      await startServer({ logging: { level: 'debug' } })
      handler = (globalThis as Record<string, unknown>).readlineHandler as (line: string) => Promise<void>
      await handler(JSON.stringify({ jsonrpc: '2.0', id: 'acp-init', method: 'initialize' }))
      mockOrchestrator.runChatTurn.mockImplementation(async () => {})

      const sessionId = await createSession('proj-1')
      await sendRequestAndParse('session/prompt', { sessionId, content: 'Hello' })

      const lines = (stderrMock.mock.calls as Array<[unknown]>).map((call) => String(call[0]))
      expect(lines.some((line) => line.includes('[DEBUG]') && line.includes('session/prompt'))).toBe(true)
    } finally {
      stderrMock.mockRestore()
    }
  })

  it('emits an elicitation/create for a confirm question and resolves it on accept', async () => {
    await sendRequestAndParse('initialize', { clientCapabilities: { elicitation: { form: {} } } })
    const sessionId = await createSession('proj-1')

    const { promptPromise } = await startAskUserTurn(sessionId, 'call-elic', 'confirm')
    const answerPromise = awaitAnswer('call-elic')

    const elicit = await waitForLine((line) => line.method === 'elicitation/create')
    expect(elicit).toEqual({
      jsonrpc: '2.0',
      id: expect.any(Number),
      method: 'elicitation/create',
      params: {
        sessionId,
        toolCallId: 'call-elic',
        mode: 'form',
        message: 'Approve this step?',
        requestedSchema: {
          type: 'object',
          properties: { answer: { type: 'boolean' } },
          required: ['answer'],
        },
      },
    })

    const elicitId = elicit.id as number
    const responsePromise = (handler as (line: string) => Promise<void>)(
      JSON.stringify({
        jsonrpc: '2.0',
        id: elicitId,
        result: { action: 'accept', content: { answer: true } },
      }),
    )
    await responsePromise
    await promptPromise
    await expect(answerPromise).resolves.toBe('yes')
    // The form capability is advertised, so the turn runs with the modal path
    expect((lastTurnOptions as { askUserPlainText?: boolean }).askUserPlainText).toBeUndefined()

    // The question is surfaced as an elicitation only — no tool_call frame
    const updates = parseLines()
      .filter((line) => line && (line as Record<string, unknown>).method === 'session/update')
      .map((line) => ((line as Record<string, unknown>).params as { update: Record<string, unknown> }).update)
    expect(updates.filter((update) => update.toolCallId === 'call-elic')).toHaveLength(0)
  })

  it('never surfaces ask_user as a tool_call when the form capability is present', async () => {
    await sendRequestAndParse('initialize', { clientCapabilities: { elicitation: { form: {} } } })
    const sessionId = await createSession('proj-1')

    mockOrchestrator.runChatTurn.mockImplementation(async (turnOptions: unknown) => {
      // Form capability is advertised — no plain-text fallback flag
      expect((turnOptions as { askUserPlainText?: boolean }).askUserPlainText).toBeUndefined()

      const interrupt = await registerQuestion(sessionId, 'call-no-frame')
      mockStore.append(sessionId, {
        type: 'tool.call',
        data: { toolCall: { id: 'call-no-frame', name: 'ask_user', arguments: { question: 'Approve this step?' } } },
      })
      await new Promise<void>((resolve) => setImmediate(resolve))
      if (!interrupt) return
      mockStore.append(sessionId, {
        type: 'chat.ask_user',
        data: { callId: 'call-no-frame', question: 'Approve this step?', type: 'confirm', options: undefined },
      })
      const answerPromise = awaitAnswer('call-no-frame')
      if (answerPromise) {
        await answerPromise
      }
      mockStore.append(sessionId, {
        type: 'tool.result',
        data: {
          toolCallId: 'call-no-frame',
          result: { success: true, output: 'yes', durationMs: 0, truncated: false },
        },
      })
    })

    const promptId = ++requestCounter
    const promptPromise = (handler as (line: string) => Promise<void>)(
      JSON.stringify({ jsonrpc: '2.0', id: promptId, method: 'session/prompt', params: { sessionId, content: 'Go' } }),
    )

    await new Promise<void>((resolve, reject) => {
      const start = Date.now()
      const check = () => {
        if (hasPendingQuestion('call-no-frame')) {
          resolve()
          return
        }
        if (Date.now() - start > 5000) {
          reject(new Error('Timed out waiting for the question to be registered'))
          return
        }
        setImmediate(check)
      }
      setImmediate(check)
    })

    const elicit = await waitForLine((line) => line.method === 'elicitation/create')
    const elicitId = elicit.id as number
    await (handler as (line: string) => Promise<void>)(
      JSON.stringify({ jsonrpc: '2.0', id: elicitId, result: { action: 'accept', content: { answer: true } } }),
    )
    await promptPromise

    const updates = parseLines()
      .filter((line) => line && (line as Record<string, unknown>).method === 'session/update')
      .map((line) => ((line as Record<string, unknown>).params as { update: Record<string, unknown> }).update)
    // No tool_call or tool_call_update frame for the ask_user call — the
    // question was surfaced as an elicitation only
    expect(updates.filter((update) => update.toolCallId === 'call-no-frame')).toHaveLength(0)
  })

  it('emits a choice schema with oneOf entries and resolves the picked option', async () => {
    await sendRequestAndParse('initialize', { clientCapabilities: { elicitation: { form: {} } } })
    const sessionId = await createSession('proj-1')

    const { promptPromise } = await startAskUserTurn(sessionId, 'call-choice', 'choice', [
      { value: 'yes', label: 'Yes' },
      { value: 'no', label: 'No' },
    ])
    const answerPromise = awaitAnswer('call-choice')

    const elicit = await waitForLine((line) => line.method === 'elicitation/create')
    const schema = (elicit.params as { requestedSchema: Record<string, unknown> }).requestedSchema
    expect(schema).toEqual({
      type: 'object',
      properties: {
        answer: {
          type: 'string',
          oneOf: [
            { const: 'yes', title: 'Yes' },
            { const: 'no', title: 'No' },
          ],
        },
      },
      required: ['answer'],
    })

    const elicitId = elicit.id as number
    const responsePromise = (handler as (line: string) => Promise<void>)(
      JSON.stringify({
        jsonrpc: '2.0',
        id: elicitId,
        result: { action: 'accept', content: { answer: 'no' } },
      }),
    )
    await responsePromise
    await promptPromise
    await expect(answerPromise).resolves.toBe('no')
  })

  it('resolves the question with a decline message when the client declines', async () => {
    await sendRequestAndParse('initialize', { clientCapabilities: { elicitation: { form: {} } } })
    const sessionId = await createSession('proj-1')

    const { promptPromise } = await startAskUserTurn(sessionId, 'call-decline', 'confirm')
    const answerPromise = awaitAnswer('call-decline')

    const elicit = await waitForLine((line) => line.method === 'elicitation/create')
    const elicitId = elicit.id as number
    const responsePromise = (handler as (line: string) => Promise<void>)(
      JSON.stringify({ jsonrpc: '2.0', id: elicitId, result: { action: 'decline' } }),
    )
    await responsePromise
    await promptPromise
    await expect(answerPromise).resolves.toContain('declined')
  })

  it('resolves the question with a cancel message when the client cancels', async () => {
    await sendRequestAndParse('initialize', { clientCapabilities: { elicitation: { form: {} } } })
    const sessionId = await createSession('proj-1')

    const { promptPromise } = await startAskUserTurn(sessionId, 'call-cancel-elic', 'text')
    const answerPromise = awaitAnswer('call-cancel-elic')

    const elicit = await waitForLine((line) => line.method === 'elicitation/create')
    const elicitId = elicit.id as number
    const responsePromise = (handler as (line: string) => Promise<void>)(
      JSON.stringify({ jsonrpc: '2.0', id: elicitId, result: { action: 'cancel' } }),
    )
    await responsePromise
    await promptPromise
    await expect(answerPromise).resolves.toContain('cancelled')
  })

  it('asks in plain text and ends the turn when the capability is absent', async () => {
    // No initialize advertises elicitation.form, so clientElicitationCaps.form stays false.
    const sessionId = await createSession('proj-1')

    mockOrchestrator.runChatTurn.mockImplementation(async (options: unknown) => {
      expect((options as { askUserPlainText?: boolean }).askUserPlainText).toBe(true)

      mockStore.append(sessionId, {
        type: 'tool.call',
        data: { toolCall: { id: 'call-pt', name: 'ask_user', arguments: { question: 'Approve this step?' } } },
      })
      await new Promise<void>((resolve) => setImmediate(resolve))

      // The agent's ask_user call resolves with a synthetic result — it never
      // registers a pending question or surfaces a tool_call frame.
      const result = await askUserTool.execute(
        { question: 'Approve this step?' },
        { workdir: '/tmp/test', sessionId, sessionManager: {} as never, toolCallId: 'call-pt', askUserPlainText: true },
      )
      expect(result.success).toBe(true)
      expect(hasPendingQuestion('call-pt')).toBe(false)

      mockStore.append(sessionId, { type: 'tool.result', data: { toolCallId: 'call-pt', result } })
      await new Promise<void>((resolve) => setImmediate(resolve))

      mockStore.append(sessionId, { type: 'message.delta', data: { messageId: 'm-pt', content: 'Approve this step?' } })
    })

    const response = await sendRequestAndParse('session/prompt', { sessionId, content: 'Go' })
    expect(response.error).toBeUndefined()
    expect(response.result).toEqual({ stopReason: 'end_turn' })

    const updates = parseLines()
      .filter((line) => line && (line as Record<string, unknown>).method === 'session/update')
      .map((line) => ((line as Record<string, unknown>).params as { update: Record<string, unknown> }).update)
    // No ask_user tool_call / tool_call_update frame is surfaced...
    expect(updates.filter((update) => update.toolCallId === 'call-pt')).toHaveLength(0)
    // ...the question is asked in plain text instead.
    expect(
      updates.some(
        (update) =>
          update.sessionUpdate === 'agent_message_chunk' &&
          (update.content as { text: string }).text === 'Approve this step?',
      ),
    ).toBe(true)
    // ...and no elicitation was emitted.
    expect(
      parseLines().filter((line) => line && (line as Record<string, unknown>).method === 'elicitation/create'),
    ).toHaveLength(0)
  })

  it('asks in plain text when the form capability is explicitly null', async () => {
    await sendRequestAndParse('initialize', { clientCapabilities: { elicitation: { form: null } } })
    const sessionId = await createSession('proj-1')

    mockOrchestrator.runChatTurn.mockImplementation(async (options: unknown) => {
      expect((options as { askUserPlainText?: boolean }).askUserPlainText).toBe(true)

      mockStore.append(sessionId, {
        type: 'tool.call',
        data: { toolCall: { id: 'call-null-cap', name: 'ask_user', arguments: { question: 'Approve this step?' } } },
      })
      await new Promise<void>((resolve) => setImmediate(resolve))

      const result = await askUserTool.execute(
        { question: 'Approve this step?' },
        {
          workdir: '/tmp/test',
          sessionId,
          sessionManager: {} as never,
          toolCallId: 'call-null-cap',
          askUserPlainText: true,
        },
      )
      expect(result.success).toBe(true)
      expect(hasPendingQuestion('call-null-cap')).toBe(false)

      mockStore.append(sessionId, { type: 'tool.result', data: { toolCallId: 'call-null-cap', result } })
      await new Promise<void>((resolve) => setImmediate(resolve))

      mockStore.append(sessionId, {
        type: 'message.delta',
        data: { messageId: 'm-null-cap', content: 'Approve this step?' },
      })
    })

    const response = await sendRequestAndParse('session/prompt', { sessionId, content: 'Go' })
    expect(response.result).toEqual({ stopReason: 'end_turn' })

    const updates = parseLines()
      .filter((line) => line && (line as Record<string, unknown>).method === 'session/update')
      .map((line) => ((line as Record<string, unknown>).params as { update: Record<string, unknown> }).update)
    expect(updates.filter((update) => update.toolCallId === 'call-null-cap')).toHaveLength(0)
    expect(
      parseLines().filter((line) => line && (line as Record<string, unknown>).method === 'elicitation/create'),
    ).toHaveLength(0)
  })

  it('responds -32800 to the outstanding elicitation when session/cancel arrives', async () => {
    await sendRequestAndParse('initialize', { clientCapabilities: { elicitation: { form: {} } } })
    const sessionId = await createSession('proj-1')

    const { promptPromise } = await startAskUserTurn(sessionId, 'call-cancel-sc', 'text')
    const elicit = await waitForLine((line) => line.method === 'elicitation/create')
    const elicitId = elicit.id as number

    const cancelResponse = await sendRequestAndParse('session/cancel', { sessionId })
    expect(cancelResponse.error).toBeUndefined()
    expect(cancelResponse.result).toEqual({ success: true })

    // Exactly one -32800 for the elicitation — the question cancellation and the
    // session cancellation both settle the same pending request
    const cancelFrames = parseLines().filter(
      (line) =>
        line &&
        (line as Record<string, unknown>).id === elicitId &&
        (line as Record<string, unknown>).error !== undefined,
    )
    expect(cancelFrames).toEqual([
      {
        jsonrpc: '2.0',
        id: elicitId,
        error: { code: -32800, message: 'Request cancelled' },
      },
    ])
    // The blocked turn must not be left dangling
    await promptPromise
  })

  it('cancels the outstanding elicitation when a mid-turn prompt answers the question', async () => {
    await sendRequestAndParse('initialize', { clientCapabilities: { elicitation: { form: {} } } })
    const sessionId = await createSession('proj-1')

    const { promptPromise } = await startAskUserTurn(sessionId, 'call-mid-answer', 'text')
    const answerPromise = awaitAnswer('call-mid-answer')
    const elicit = await waitForLine((line) => line.method === 'elicitation/create')
    const elicitId = elicit.id as number

    // The user answers via a mid-turn prompt instead of the client's modal
    const prompt2Promise = (handler as (line: string) => Promise<void>)(
      JSON.stringify({
        jsonrpc: '2.0',
        id: ++requestCounter,
        method: 'session/prompt',
        params: { sessionId, content: 'The answer' },
      }),
    )
    await prompt2Promise
    await promptPromise
    await expect(answerPromise).resolves.toBe('The answer')

    const cancelFrames = parseLines().filter(
      (line) =>
        line &&
        (line as Record<string, unknown>).id === elicitId &&
        (line as Record<string, unknown>).error !== undefined,
    )
    expect(cancelFrames).toEqual([
      {
        jsonrpc: '2.0',
        id: elicitId,
        error: { code: -32800, message: 'Request cancelled' },
      },
    ])
  })

  it('cancels the outstanding elicitation when the question times out', async () => {
    await sendRequestAndParse('initialize', { clientCapabilities: { elicitation: { form: {} } } })
    const sessionId = await createSession('proj-1')

    const { promptId, promptPromise } = await startAskUserTurn(sessionId, 'call-timeout-elic', 'text')
    const answerPromise = awaitAnswer('call-timeout-elic')
    const elicit = await waitForLine((line) => line.method === 'elicitation/create')
    const elicitId = elicit.id as number

    // Simulate the 30-minute timeout in ask.ts (the timer wiring itself is
    // covered in ask.test.ts): the question rejects with the timeout message
    cancelQuestion('call-timeout-elic', 'Question timed out after 30 minutes without an answer')

    await promptPromise
    const response = parseLines().find((line) => line && (line as Record<string, unknown>).id === promptId)
    expect(response).toEqual({
      jsonrpc: '2.0',
      id: promptId,
      error: {
        code: -32603,
        message: 'Internal error',
        data: 'Question timed out after 30 minutes without an answer',
      },
    })
    await expect(answerPromise).rejects.toThrow(/timed out/)

    const cancelFrames = parseLines().filter(
      (line) =>
        line &&
        (line as Record<string, unknown>).id === elicitId &&
        (line as Record<string, unknown>).error !== undefined,
    )
    expect(cancelFrames).toEqual([
      {
        jsonrpc: '2.0',
        id: elicitId,
        error: { code: -32800, message: 'Request cancelled' },
      },
    ])
  })

  it('settles outstanding elicitations without writing to the dead pipe on disconnect', async () => {
    await sendRequestAndParse('initialize', { clientCapabilities: { elicitation: { form: {} } } })
    const sessionId = await createSession('proj-1')

    const { promptPromise } = await startAskUserTurn(sessionId, 'call-disconnect-elic', 'text')
    const elicit = await waitForLine((line) => line.method === 'elicitation/create')
    const elicitId = elicit.id as number

    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never)
    try {
      ;((globalThis as Record<string, unknown>).readlineCloseHandler as () => void)()
      await promptPromise

      // The client is already gone — no -32800 is written to the closed pipe;
      // the pending elicitation is only resolved so the blocked turn can settle
      const cancelFrames = parseLines().filter(
        (line) =>
          line &&
          (line as Record<string, unknown>).id === elicitId &&
          (line as Record<string, unknown>).error !== undefined,
      )
      expect(cancelFrames).toHaveLength(0)
      expect(exitSpy).toHaveBeenCalledWith(0)
    } finally {
      exitSpy.mockRestore()
    }
  })

  it('responds -32800 when the client cancels an outgoing elicitation via $/cancel_request', async () => {
    await sendRequestAndParse('initialize', { clientCapabilities: { elicitation: { form: {} } } })
    const sessionId = await createSession('proj-1')

    const { promptPromise } = await startAskUserTurn(sessionId, 'call-client-cancel', 'text')
    const elicit = await waitForLine((line) => line.method === 'elicitation/create')
    const elicitId = elicit.id as number

    const response = await sendRequestAndParse('$/cancel_request', { requestId: elicitId })
    expect(response.error).toBeUndefined()
    expect(response.result).toEqual({})

    const cancelFrame = parseLines().find(
      (line) =>
        line &&
        (line as Record<string, unknown>).id === elicitId &&
        (line as Record<string, unknown>).error !== undefined,
    )
    expect(cancelFrame).toEqual({
      jsonrpc: '2.0',
      id: elicitId,
      error: { code: -32800, message: 'Request cancelled' },
    })
    // The turn resolves the question with the cancelled outcome and settles
    await promptPromise
  })

  describe('path confirmations (session/request_permission)', () => {
    type ConfirmationReason = 'outside_workdir' | 'sensitive_file' | 'both' | 'dangerous_command' | 'git_no_verify'

    // Start a turn whose (mock) agent triggers a path confirmation: the turn
    // registers the pending confirmation (as the real flow does via
    // requestPathAccess), appends the path.confirmation_pending event and
    // blocks until it resolves. The prompt is fired (not awaited) because the
    // handler only resolves once the turn settles. Returns once the
    // session/request_permission frame has been written.
    const startPathConfirmationTurn = async (
      sessionId: string,
      callId: string,
      opts: { tool?: string; paths?: string[]; reason?: ConfirmationReason } = {},
    ) => {
      const tool = opts.tool ?? 'read_file'
      const paths = opts.paths ?? ['/etc/secret.env']
      const reason = opts.reason ?? 'sensitive_file'
      const confirmed: boolean[] = []
      mockOrchestrator.runChatTurn.mockImplementation(async () => {
        const confirmationPromise = registerPathConfirmation(callId, paths, sessionId, tool, '/tmp/test', reason)
        mockStore.append(sessionId, {
          type: 'path.confirmation_pending',
          data: { callId, tool, paths, workdir: '/tmp/test', reason },
        })
        try {
          confirmed.push(await confirmationPromise)
        } catch {
          // A denial unwinds the tool the same way as the real flow
        }
      })
      const promptId = ++requestCounter
      const promptPromise = (handler as (line: string) => Promise<void>)(
        JSON.stringify({
          jsonrpc: '2.0',
          id: promptId,
          method: 'session/prompt',
          params: { sessionId, content: 'Go' },
        }),
      )
      const request = await waitForLine((line) => line.method === 'session/request_permission')
      return { promptId, promptPromise, request, confirmed }
    }

    const respondToPermission = (requestId: number, optionId: string) =>
      (handler as (line: string) => Promise<void>)(
        JSON.stringify({
          jsonrpc: '2.0',
          id: requestId,
          result: { outcome: { outcome: 'selected', optionId } },
        }),
      )

    it('surfaces a pending confirmation as session/request_permission and resolves on allow_once', async () => {
      const sessionId = await createSession('proj-1')
      const { promptPromise, request, confirmed } = await startPathConfirmationTurn(sessionId, 'call-perm-once')

      expect(request).toEqual({
        jsonrpc: '2.0',
        id: expect.any(Number),
        method: 'session/request_permission',
        params: {
          sessionId,
          toolCall: {
            toolCallId: 'call-perm-once',
            title: 'read_file: sensitive file access: /etc/secret.env',
            kind: 'read',
          },
          options: [
            { optionId: 'allow_once', kind: 'allow_once', name: 'Allow once' },
            { optionId: 'allow_always', kind: 'allow_always', name: 'Always allow' },
            { optionId: 'reject_once', kind: 'reject_once', name: 'Reject' },
          ],
        },
      })

      await respondToPermission(request.id as number, 'allow_once')
      await promptPromise

      expect(confirmed).toEqual([true])
      // A one-time approval never persists to the allowlist
      expect(isPathAllowed(sessionId, '/etc/secret.env')).toBe(false)
    })

    it('persists the allowlist on allow_always', async () => {
      const sessionId = await createSession('proj-1')
      const { promptPromise, request, confirmed } = await startPathConfirmationTurn(sessionId, 'call-perm-always', {
        paths: ['/etc/secret-always.env'],
      })

      await respondToPermission(request.id as number, 'allow_always')
      await promptPromise

      expect(confirmed).toEqual([true])
      expect(isPathAllowed(sessionId, '/etc/secret-always.env')).toBe(true)
    })

    it('unwinds the turn on reject_once', async () => {
      const sessionId = await createSession('proj-1')
      const { promptPromise, request, confirmed } = await startPathConfirmationTurn(sessionId, 'call-perm-reject')

      await respondToPermission(request.id as number, 'reject_once')
      await promptPromise

      expect(confirmed).toEqual([false])
      expect(isPathAllowed(sessionId, '/etc/secret.env')).toBe(false)
    })

    it('dismisses the request when the web UI resolves the confirmation first', async () => {
      const sessionId = await createSession('proj-1')
      const { promptPromise, request, confirmed } = await startPathConfirmationTurn(sessionId, 'call-perm-race')

      // The web UI answers through the WebSocket handler — the responded
      // event reaches the consumer loop, which must settle the ACP request
      providePathConfirmation('call-perm-race', true, false)

      const cancelFrame = await waitForLine(
        (line) => line.id === request.id && (line as Record<string, unknown>).error !== undefined,
      )
      expect(cancelFrame).toEqual({
        jsonrpc: '2.0',
        id: request.id,
        error: { code: -32800, message: 'Request cancelled' },
      })

      // A late client answer to the already-settled request is a no-op
      await respondToPermission(request.id as number, 'allow_once')
      await promptPromise

      expect(confirmed).toEqual([true])
    })

    it('settles the request and unblocks the turn when session/cancel arrives', async () => {
      const sessionId = await createSession('proj-1')
      const { promptId, promptPromise, request, confirmed } = await startPathConfirmationTurn(
        sessionId,
        'call-perm-cancel',
      )

      const cancelResponse = await sendRequestAndParse('session/cancel', { sessionId })
      expect(cancelResponse.error).toBeUndefined()
      expect(cancelResponse.result).toEqual({ success: true })

      const cancelFrame = parseLines().find(
        (line) => line && line.id === request.id && (line as Record<string, unknown>).error !== undefined,
      )
      expect(cancelFrame).toEqual({
        jsonrpc: '2.0',
        id: request.id,
        error: { code: -32800, message: 'Request cancelled' },
      })

      await promptPromise
      const response = parseLines().find((line) => line && line.id === promptId)
      expect((response?.result as { stopReason?: string } | undefined)?.stopReason).toBe('cancelled')
      expect(confirmed).toEqual([])
    })

    it('settles the request when $/cancel_request arrives', async () => {
      const sessionId = await createSession('proj-1')
      const { promptPromise, request, confirmed } = await startPathConfirmationTurn(sessionId, 'call-perm-cancelreq')

      const response = await sendRequestAndParse('$/cancel_request', { requestId: request.id })
      expect(response.error).toBeUndefined()
      expect(response.result).toEqual({})

      const cancelFrame = parseLines().find(
        (line) => line && line.id === request.id && (line as Record<string, unknown>).error !== undefined,
      )
      expect(cancelFrame).toEqual({
        jsonrpc: '2.0',
        id: request.id,
        error: { code: -32800, message: 'Request cancelled' },
      })

      // The cancelled request settles the confirmation as denied so the turn
      // unwinds instead of hanging on a promise nobody will answer
      await promptPromise
      expect(confirmed).toEqual([false])
    })
  })

  describe('client filesystem capabilities', () => {
    const captureTurnOptions = () => {
      mockOrchestrator.runChatTurn.mockImplementation(async (turnOptions: unknown) => {
        lastTurnOptions = turnOptions
      })
    }

    const getClientFs = (): Record<string, unknown> | undefined =>
      (lastTurnOptions as { clientFs?: Record<string, unknown> }).clientFs

    const runPrompt = async (clientCapabilities: Record<string, unknown>) => {
      await sendRequestAndParse('initialize', { clientCapabilities })
      const id = await createSession('proj-1')
      captureTurnOptions()
      const response = await sendRequestAndParse('session/prompt', { sessionId: id, content: 'Hello' })
      expect(response.error).toBeUndefined()
      return id
    }

    it('passes a clientFs delegate when both fs capabilities are advertised', async () => {
      await runPrompt({ fs: { readTextFile: true, writeTextFile: true } })

      const clientFs = getClientFs()
      expect(clientFs).toBeDefined()
      expect(typeof clientFs?.['readTextFile']).toBe('function')
      expect(typeof clientFs?.['writeTextFile']).toBe('function')
    })

    it('routes readTextFile through fs/read_text_file and resolves the client response', async () => {
      const sessionId = await runPrompt({ fs: { readTextFile: true, writeTextFile: true } })

      const clientFs = getClientFs() as {
        readTextFile: (params: { sessionId: string; path: string }) => Promise<string>
      }
      const readPromise = clientFs.readTextFile({ sessionId, path: '/tmp/test/src/foo.ts' })

      const frame = await waitForLine((line) => line.method === 'fs/read_text_file')
      expect(frame).toEqual({
        jsonrpc: '2.0',
        id: expect.any(Number),
        method: 'fs/read_text_file',
        params: { sessionId, path: '/tmp/test/src/foo.ts' },
      })

      await (handler as (line: string) => Promise<void>)(
        JSON.stringify({ jsonrpc: '2.0', id: frame.id, result: { content: 'file body' } }),
      )
      await expect(readPromise).resolves.toBe('file body')
    })

    it('routes writeTextFile through fs/write_text_file and resolves the client response', async () => {
      const sessionId = await runPrompt({ fs: { readTextFile: true, writeTextFile: true } })

      const clientFs = getClientFs() as {
        writeTextFile: (params: { sessionId: string; path: string; content: string }) => Promise<void>
      }
      const writePromise = clientFs.writeTextFile({
        sessionId,
        path: '/tmp/test/src/foo.ts',
        content: 'new body',
      })

      const frame = await waitForLine((line) => line.method === 'fs/write_text_file')
      expect(frame).toEqual({
        jsonrpc: '2.0',
        id: expect.any(Number),
        method: 'fs/write_text_file',
        params: { sessionId, path: '/tmp/test/src/foo.ts', content: 'new body' },
      })

      await (handler as (line: string) => Promise<void>)(JSON.stringify({ jsonrpc: '2.0', id: frame.id, result: {} }))
      await expect(writePromise).resolves.toBeUndefined()
    })

    it('does not pass a delegate when the fs capability is absent', async () => {
      await runPrompt({ elicitation: { form: {} } })
      expect(getClientFs()).toBeUndefined()
    })

    it('does not pass a delegate when the fs capabilities are false', async () => {
      await runPrompt({ fs: { readTextFile: false, writeTextFile: false } })
      expect(getClientFs()).toBeUndefined()
    })

    it('does not pass a delegate when the fs capabilities are not strict booleans', async () => {
      await runPrompt({ fs: { readTextFile: 'yes', writeTextFile: 1 } })
      expect(getClientFs()).toBeUndefined()
    })

    it('passes only the advertised capability', async () => {
      await runPrompt({ fs: { readTextFile: true, writeTextFile: false } })

      const clientFs = getClientFs()
      expect(clientFs).toBeDefined()
      expect(typeof clientFs?.['readTextFile']).toBe('function')
      expect(clientFs?.['writeTextFile']).toBeUndefined()
    })
  })

  describe('stop reason mapping', () => {
    it.each([
      { reason: 'truncated', stopReason: 'max_tokens' },
      { reason: 'refusal', stopReason: 'refusal' },
      { reason: 'max_turn_requests', stopReason: 'max_turn_requests' },
      { reason: 'complete', stopReason: 'end_turn' },
    ])('maps chat.done reason "$reason" to $stopReason', async ({ reason, stopReason }) => {
      const sessionId = await createSession('proj-1')

      mockOrchestrator.runChatTurn.mockImplementation(async () => {
        mockStore.append(sessionId, { type: 'chat.done', data: { messageId: 'm1', reason } })
        await new Promise<void>((resolve) => setImmediate(resolve))
      })

      const response = await sendRequestAndParse('session/prompt', { sessionId, content: 'Hello' })
      expect(response.error).toBeUndefined()
      expect(response.result).toEqual({ stopReason })
    })
  })

  describe('prompt content blocks', () => {
    it('forwards image blocks as attachments to the stored user message', async () => {
      const sessionId = await createSession('proj-1')
      const imageData = Buffer.from('image-bytes').toString('base64')

      const response = await sendRequestAndParse('session/prompt', {
        sessionId,
        prompt: [
          { type: 'text', text: 'What is this?' },
          { type: 'image', mimeType: 'image/png', data: imageData },
        ],
      })
      expect(response.error).toBeUndefined()
      expect(response.result).toEqual({ stopReason: 'end_turn' })

      const stored = mockManagers()
        .at(-1)!
        .addMessageCalls.find((call) => call.sessionId === sessionId)
      expect(stored?.content).toBe('What is this?')
      expect(stored?.attachments).toHaveLength(1)
      expect(stored?.attachments?.[0]).toMatchObject({
        mimeType: 'image/png',
        data: `data:image/png;base64,${imageData}`,
      })
    })

    it('forwards audio blocks as attachments', async () => {
      const sessionId = await createSession('proj-1')
      const audioData = Buffer.from('audio-bytes').toString('base64')

      const response = await sendRequestAndParse('session/prompt', {
        sessionId,
        prompt: [{ type: 'audio', mimeType: 'audio/wav', data: audioData, uri: 'file:///note.wav' }],
      })
      expect(response.error).toBeUndefined()

      const stored = mockManagers()
        .at(-1)!
        .addMessageCalls.find((call) => call.sessionId === sessionId)
      expect(stored?.content).toBe('')
      expect(stored?.attachments).toHaveLength(1)
      expect(stored?.attachments?.[0]).toMatchObject({
        mimeType: 'audio/wav',
        filename: 'note.wav',
        data: `data:audio/wav;base64,${audioData}`,
      })
    })

    it('accepts a prompt with only embedded resource context', async () => {
      const sessionId = await createSession('proj-1')

      const response = await sendRequestAndParse('session/prompt', {
        sessionId,
        prompt: [
          { type: 'resource', resource: { uri: 'file:///notes.txt', mimeType: 'text/plain', text: 'embedded' } },
        ],
      })
      expect(response.error).toBeUndefined()

      const stored = mockManagers()
        .at(-1)!
        .addMessageCalls.find((call) => call.sessionId === sessionId)
      expect(stored?.content).toBe('[resource: file:///notes.txt (text/plain)]\nembedded')
      expect(stored?.attachments).toBeUndefined()
    })

    it('still rejects prompts with neither text nor attachments', async () => {
      const sessionId = await createSession('proj-1')

      const response = await sendRequestAndParse('session/prompt', {
        sessionId,
        prompt: [{ type: 'resource', resource: { uri: 'file:///a.zip', mimeType: 'application/zip', blob: 'AAA' } }],
      })
      expect(response.error).toMatchObject({ code: -32602, data: 'Content is required' })
      expect(mockOrchestrator.runChatTurn).not.toHaveBeenCalled()
    })
  })
})
