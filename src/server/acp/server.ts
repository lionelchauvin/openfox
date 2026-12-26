import type { Attachment, Config, Session, ToolCall } from '../../shared/types.js'
import { toClientPath, toWorkspacePath } from '../../shared/workspace-paths.js'
import { createProviderManager, parseDefaultModelSelection } from '../provider-manager.js'
import { ProviderRegistry } from '../providers/plugins/index.js'
import { SessionManager } from '../session/manager.js'
import { McpManager } from '../mcp/index.js'
import { setMcpManagerForTools } from '../tools/mcp-config.js'
import { initDatabase } from '../db/index.js'
import { initEventStore, getEventStore } from '../events/store.js'
import { getSessionState } from '../events/session.js'
import type { SessionSnapshot } from '../events/types.js'
import { toAcpMessages } from './messages.js'
import { extractPromptContent } from './prompt-content.js'
import { AcpEventNotifier, toolKind } from './notifications.js'
import type { AcpSessionUpdate, AskUserData, DangerZoneState } from './notifications.js'
import { ElicitationTracker, askUserRequestedSchema, elicitationContentToAnswer } from './elicitation.js'
import { ClientFsTracker, createOutboundIdAllocator } from './client-fs.js'
import { PermissionTracker, confirmationTitle } from './permissions.js'
import {
  providePathConfirmation,
  cancelPathConfirmationsForSession,
  getPendingConfirmationsBySession,
} from '../tools/path-security.js'
import type { ClientFsDelegate } from '../tools/types.js'
import { toAcpModeState, validateModeId } from './modes.js'
import type { AcpModeState } from './modes.js'
import { toAcpConfigOptions, resolveModelConfigValue } from './config-options.js'
import type { AcpConfigOption } from './config-options.js'
import { createSessionLLMResolver } from '../utils/session-llm.js'
import { normalizeSessionTitle } from '../utils/session-utils.js'
import { loadAllAgentsDefault, findAgentById } from '../agents/registry.js'
import type { AgentDefinition } from '../agents/types.js'
import { getGlobalConfigDir } from '../../cli/paths.js'
import { loadAllCommands } from '../commands/registry.js'
import { resolveSlashLaunch, type SlashLaunch } from '../tasks/slash.js'
import { toAcpAvailableCommands } from './commands.js'
import { AnnouncedSubAgents, SubAgentTracker } from './subagents.js'
import { getActiveSubAgentController } from '../sub-agents/manager.js'
import { setLoggerStream, setLogLevel, logger } from '../utils/logger.js'
import {
  awaitAnswer,
  cancelQuestion,
  cancelQuestionsForSession,
  getPendingQuestionsForSession,
  provideAnswer,
} from '../tools/ask.js'
import { serverT } from '../i18n.js'
import { setRuntimeConfig } from '../runtime-config.js'
import {
  loadServerAuthConfig,
  requiresAuth,
  hasPassword,
  verifyPassword,
  consumeLoginClaim,
  clearLoginClaim,
} from '../auth.js'
// Conversation events a turn snapshot absorbs — raw copies at or before the
// snapshot's seq must not be re-streamed, or history would be duplicated
// when stale snapshots and raw events coexist (e.g. a crash between the
// snapshot append and cleanupOldEvents)
const SNAPSHOT_ABSORBED_EVENT_TYPES = new Set([
  'message.start',
  'message.delta',
  'message.thinking',
  'message.done',
  'tool.call',
  'tool.result',
  // context.compacted is absorbed too: the snapshot's contextWindows are
  // cumulative, so a surviving pre-snapshot raw compaction would otherwise
  // be emitted twice (raw + snapshot expansion)
  'context.compacted',
])

// Auth method id advertised for the interactive terminal login flow. Clients
// MUST NOT pass terminal method ids to `authenticate` (ACP spec) — they run
// the flow by launching the agent program with the method's args instead.
const TERMINAL_AUTH_METHOD_ID = 'terminal-login'

type AcpStopReason = 'end_turn' | 'max_tokens' | 'max_turn_requests' | 'refusal' | 'cancelled'

function mapChatDoneToStopReason(reason: string | undefined): Exclude<AcpStopReason, 'cancelled'> {
  switch (reason) {
    case 'truncated':
      return 'max_tokens'
    case 'refusal':
      return 'refusal'
    case 'max_turn_requests':
      return 'max_turn_requests'
    default:
      return 'end_turn'
  }
}

function resolveActiveSession(
  activeSessions: Map<string, Session>,
  response: { error?: unknown },
  params: unknown,
): Session | undefined {
  const p = params as { sessionId?: unknown } | undefined
  if (!p || typeof p.sessionId !== 'string') {
    response.error = { code: -32602, message: 'Invalid parameters', data: 'sessionId is required' }
    return undefined
  }

  const session = activeSessions.get(p.sessionId)
  if (!session) {
    response.error = { code: -32002, message: 'Resource not found', data: { sessionId: p.sessionId } }
    return undefined
  }

  return session
}

export async function createAcpServer(config: Config): Promise<void> {
  // stdout is the JSON-RPC protocol channel — all diagnostics must go to stderr
  setLoggerStream(process.stderr)
  setLogLevel(config.logging?.level)

  setRuntimeConfig(config)

  // Auth reuses the web server's password auth — required only when a
  // password is configured (network strategy + stored encrypted password).
  // The credential arrives via OPENFOX_PASSWORD because the ACP authenticate
  // request carries no credentials field.
  await loadServerAuthConfig()

  // Initialize database
  const db = initDatabase(config)

  // Initialize EventStore
  initEventStore(db)

  // Global config dir holds user-scoped commands; project commands come from
  // the session's project workdir. Used to advertise available commands.
  const configDir = getGlobalConfigDir(config.mode ?? 'production')

  // Advertise the session's available slash commands to the client (ACP
  // `available_commands_update`). Emitted at session establishment so a
  // reconnecting client re-receives the list.
  const writeAvailableCommands = async (sessionId: string, projectDir: string): Promise<void> => {
    try {
      const commands = await loadAllCommands(configDir, projectDir)
      const availableCommands = toAcpAvailableCommands(commands)
      process.stdout.write(
        JSON.stringify({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId,
            update: { sessionUpdate: 'available_commands_update', availableCommands },
          },
        }) + '\n',
      )
    } catch {
      // Command advertisement is informational — a loading failure must not
      // fail session establishment
    }
  }

  // Set up stdio for JSON-RPC communication
  const readline = await import('node:readline')
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
    terminal: false,
  })

  // Session management
  const providerManager = createProviderManager(config, {
    adapters: new ProviderRegistry({ mode: 'production', configDirectory: config.workdir }),
  })
  const sessionManager = new SessionManager(providerManager)
  const sessionLLMResolver = createSessionLLMResolver({
    getLLMClient: () => providerManager.getLLMClient(),
    getActiveProvider: () => providerManager.getActiveProvider(),
    sessionManager,
    providerManager,
  })

  // Initialize MCP manager
  const mcpManager = new McpManager({ onToolsDiscovered: () => {} })
  setMcpManagerForTools(mcpManager)

  // Track active sessions
  const activeSessions = new Map<string, import('../../shared/types.js').Session>()
  const activeTurns = new Map<
    string,
    {
      controller: AbortController
      done: Promise<void>
      chatDoneReason: string | undefined
      consumerDone: Promise<void> | undefined
    }
  >()
  const cancelledSessions = new Set<string>()
  let initialized = false

  // Auth state: 'not_required' when no password is configured, otherwise the
  // connection starts unauthenticated and must authenticate before session
  // operations. OPENFOX_PASSWORD auto-authenticates the connection at startup
  // when it matches the stored password.
  const authRequired = requiresAuth() && hasPassword()
  let authState: 'authenticated' | 'unauthenticated' | 'not_required' = authRequired
    ? 'unauthenticated'
    : 'not_required'
  if (authRequired) {
    const envPassword = process.env['OPENFOX_PASSWORD']
    if (envPassword && (await verifyPassword(envPassword))) {
      authState = 'authenticated'
    } else if (await consumeLoginClaim()) {
      // A recent interactive `openfox --login` proves the user knows the
      // password — accept it for this connection (ACP terminal auth flow)
      authState = 'authenticated'
    }
  }

  // stdin closing means the client went away — cancel any pending ask_user
  // questions (a turn blocked on awaitAnswer does not observe the abort
  // signal, so aborting alone cannot unstick it), let the turns settle, then
  // exit so is_running is never left at 1 in the DB
  let shutdownStarted = false
  // After stdin closes, stdout is a dead pipe — late protocol writes would
  // throw EPIPE and crash the shutdown path, so they are swallowed once the
  // client is gone
  const writeProtocolLine = (line: string): void => {
    if (shutdownStarted) return
    process.stdout.write(line)
  }

  // Accounts the agent holds, for display only (ACP `auth/status`): one entry
  // per configured LLM provider. Never carries secrets — only the label, the
  // active flag, and whether an API key is configured.
  const getAuthAccounts = (): Array<{ label: string; active: boolean; description?: string }> =>
    providerManager.getProviders().map((p) => ({
      label: p.name,
      active: p.isActive,
      ...(p.apiKey ? { description: serverT({ en: 'API key', fr: 'Clé API' }) } : {}),
    }))

  // Auth state transitions notify the client with a full `auth/status_update`
  // snapshot (the ACP spec requires a notification only when the state
  // actually changes). The notification carries the same fields as the
  // `auth/status` response, so accounts ride along when there are any.
  const setAuthState = (next: 'authenticated' | 'unauthenticated' | 'not_required'): void => {
    if (authState === next) return
    authState = next
    const accounts = getAuthAccounts()
    writeProtocolLine(
      JSON.stringify({
        jsonrpc: '2.0',
        method: 'auth/status_update',
        params: accounts.length > 0 ? { state: authState, accounts } : { state: authState },
      }) + '\n',
    )
  }
  rl.on('close', async () => {
    if (shutdownStarted) return
    shutdownStarted = true
    const turnDonePromises: Promise<void>[] = []
    for (const [sessionId, turn] of activeTurns) {
      cancelQuestionsForSession(sessionId, serverT({ en: 'The client disconnected', fr: 'Le client a été déconnecté' }))
      // The client is gone — settle the pending elicitations, fs requests and
      // permission requests silently (a -32800 frame would land on the closed
      // pipe and EPIPE), and reject the blocked confirmations so the turns
      // unwind instead of hanging on promises nobody can answer
      elicitationTracker.cancelForSession(sessionId)
      clientFsTracker.cancelForSession(sessionId)
      permissionTracker.cancelForSession(sessionId)
      cancelPathConfirmationsForSession(sessionId, 'The client disconnected')
      turn.controller.abort()
      turnDonePromises.push(turn.done)
    }
    const graceTimer = setTimeout(() => process.exit(0), 10_000)
    await Promise.all(turnDonePromises)
    clearTimeout(graceTimer)
    process.exit(0)
  })
  // The client's session.compaction capability, captured at initialize —
  // compaction updates (live and replay) are only emitted when advertised.
  let clientCompactionCapable = false

  // The client's auth.terminal capability, captured at initialize — terminal
  // auth methods are only advertised when the client can run an interactive
  // terminal (ACP spec)
  let clientAuthTerminalCapable = false

  // The client's subagents capability, captured at initialize — sub-agent
  // frames are only emitted when advertised; otherwise sub-agent-internal
  // events are dropped from the parent stream.
  let clientSubAgentsCapable = false
  let clientPlanCapable = false
  let clientNoticesCapable = false
  // Registry of announced sub-agent sessions (child id → parent), shared by
  // live turns and load replays so cancellation and method guards can resolve
  // a child back to its parent.
  const announcedSubAgents = new AnnouncedSubAgents()
  // The live sub-agent tracker per parent session, so session/cancel can
  // cancel a single child while the parent turn keeps running.
  const activeSubAgentTrackers = new Map<string, SubAgentTracker>()
  const sessionDangerZones = new Map<string, DangerZoneState>()

  // The client's elicitation capabilities, captured at initialize — form
  // elicitation requests are only emitted when the form capability is
  // explicitly present (null or absent means unsupported).
  const clientElicitationCaps = { form: false }
  // The client's fs capabilities, captured at initialize — strict booleans
  // (absent or false means unsupported per the ACP spec)
  const clientFsCaps = { readTextFile: false, writeTextFile: false }
  // One outbound id allocator shared by both trackers so ids never collide
  // on the same protocol channel
  const outboundIdAllocator = createOutboundIdAllocator()
  const elicitationTracker = new ElicitationTracker({ idAllocator: outboundIdAllocator })
  const clientFsTracker = new ClientFsTracker({ idAllocator: outboundIdAllocator })
  const permissionTracker = new PermissionTracker({ idAllocator: outboundIdAllocator })

  // Surface a pending path confirmation to the client as a
  // session/request_permission request. The client's answer is fed back into
  // the confirmation machinery, which resolves the blocked tool (and
  // persists the allowlist when always-allow is picked). The callId guard
  // keeps a live event and a session/load replay from requesting twice.
  const requestPermissionForConfirmation = (
    sessionId: string,
    confirmation: {
      callId: string
      tool: string
      paths: string[]
      reason: 'outside_workdir' | 'sensitive_file' | 'both' | 'dangerous_command' | 'git_no_verify'
    },
  ): void => {
    if (permissionTracker.hasPendingCallId(confirmation.callId)) {
      return
    }
    void permissionTracker
      .requestPermission(writeProtocolLine, {
        sessionId,
        callId: confirmation.callId,
        title: confirmationTitle(confirmation.tool, confirmation.paths, confirmation.reason),
        kind: toolKind(confirmation.tool),
      })
      .then((decision) => {
        providePathConfirmation(confirmation.callId, decision.approved, decision.alwaysAllow)
      })
  }

  // A capability marker is present when it is a non-null, non-array object
  // (e.g. { elicitation: { form: {} } }); null or absent means unsupported.
  const isCapabilityObject = (value: unknown): boolean =>
    value !== null && typeof value === 'object' && Array.isArray(value) === false

  const handleAskUserElicitation = async (sessionId: string, data: AskUserData): Promise<void> => {
    const type = data.type ?? 'text'
    const questionPromise = awaitAnswer(data.callId)
    const elicitationPromise = elicitationTracker.requestElicitation(writeProtocolLine, {
      sessionId,
      toolCallId: data.callId,
      message: data.question,
      requestedSchema: askUserRequestedSchema(type, data.options),
    })

    // The question settles on its own when the client never answers the
    // modal (30-minute timeout) or answers via a mid-turn session/prompt —
    // in that case the elicitation has nothing left to settle: close it with
    // -32800 so the client's form modal goes away
    if (questionPromise === null) {
      elicitationTracker.cancelByToolCallId(data.callId, writeProtocolLine)
      return
    }

    const questionSettled = questionPromise.then(
      () => ({ side: 'question' as const }),
      () => ({ side: 'question' as const }),
    )
    const winner = await Promise.race([
      elicitationPromise.then((outcome) => ({ side: 'elicitation' as const, outcome })),
      questionSettled,
    ])
    if (winner.side === 'question') {
      // The question already has its own resolution — the elicitation is
      // only closed, no answer is provided
      elicitationTracker.cancelByToolCallId(data.callId, writeProtocolLine)
      return
    }

    const outcome = winner.outcome
    if (outcome.kind === 'accept') {
      const answer = elicitationContentToAnswer(type, outcome.content)
      if (answer !== null) {
        provideAnswer(data.callId, answer)
      } else {
        provideAnswer(data.callId, '', true)
      }
      return
    }
    // LLM-facing tool result — English by design
    provideAnswer(
      data.callId,
      outcome.kind === 'decline'
        ? 'The user declined to answer this question. Proceed with your best judgment.'
        : 'The user cancelled this question. Proceed with your best judgment.',
    )
  }

  type AcpResponse = { result?: unknown; error?: unknown }

  const writeSubAgentUpdate = (sessionId: string, update: AcpSessionUpdate): void => {
    writeProtocolLine(
      JSON.stringify({
        jsonrpc: '2.0',
        method: 'session/update',
        params: { sessionId, update },
      }) + '\n',
    )
  }

  const getSubAgentDefinition = async (
    sessionId: string,
    subAgentType: string,
  ): Promise<{ name: string; description?: string } | undefined> => {
    try {
      const agents = await loadAllAgentsDefault(sessionManager.getProjectWorkdir(sessionId))
      const def = findAgentById(subAgentType, agents)
      if (!def) return undefined
      return { name: def.metadata.name, description: def.metadata.description }
    } catch {
      return undefined
    }
  }

  // Sub-agent sessions are virtual (they exist only as ACP frames) — every
  // session-scoped method except session/cancel rejects them with -32602.
  const rejectSubAgentSession = (sessionId: unknown, response: AcpResponse): boolean => {
    if (typeof sessionId === 'string' && announcedSubAgents.isAnnounced(sessionId)) {
      response.error = {
        code: -32602,
        message: 'Invalid parameters',
        data: 'Sub-agent sessions do not support this method',
      }
      return true
    }
    return false
  }

  // session/close and session/delete both need a validated string sessionId;
  // on failure the -32602 error is written to the response and undefined returned.
  const resolveSessionId = (params: unknown, response: AcpResponse): string | undefined => {
    const p = params as { sessionId?: unknown } | undefined
    if (p && typeof p.sessionId === 'string') {
      return p.sessionId
    }
    response.error = { code: -32602, message: 'Invalid parameters', data: 'sessionId is required' }
    return undefined
  }

  // Shared title-setting core for session/set_title and _session/rename:
  // normalizes the title, validates it, persists it through the session
  // manager, and notifies subscribers with session_info_update. Returns the
  // stored title, or undefined after writing an error to the response.
  const setSessionTitle = (sessionId: string, rawTitle: string, response: AcpResponse): string | undefined => {
    const title = normalizeSessionTitle(rawTitle)
    if (!title) {
      response.error = { code: -32602, message: 'Invalid parameters', data: 'Title cannot be empty' }
      return undefined
    }
    // The session does not need to be active on this connection (ACP spec:
    // agentclientprotocol.com/protocol/v2/session-titles) — resolve it
    // against the database instead of the active-session registry
    if (!sessionManager.getSession(sessionId)) {
      response.error = { code: -32002, message: 'Resource not found', data: { sessionId } }
      return undefined
    }
    sessionManager.renameSession(sessionId, title)
    writeProtocolLine(
      JSON.stringify({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId,
          update: { sessionUpdate: 'session_info_update', title },
        },
      }) + '\n',
    )
    return title
  }

  // Shared teardown for an active session. hardDelete destroys the DB row
  // (session/delete); otherwise the row is preserved and in-flight work is
  // stopped (session/close) — both free the in-memory session resources.
  const terminateActiveSession = async (
    sessionId: string,
    hardDelete: boolean,
    response: AcpResponse,
  ): Promise<void> => {
    if (!hardDelete) {
      sessionManager.clearMessageQueue(sessionId)
    }
    const turn = activeTurns.get(sessionId)
    if (turn) {
      turn.controller.abort()
    }
    cancelQuestionsForSession(sessionId, serverT({ en: 'Session closed', fr: 'Session fermée' }))
    elicitationTracker.cancelForSession(sessionId, writeProtocolLine)
    clientFsTracker.cancelForSession(sessionId)
    permissionTracker.cancelForSession(sessionId, writeProtocolLine)
    cancelPathConfirmationsForSession(sessionId, hardDelete ? 'Session deleted' : 'Session closed')
    if (hardDelete) {
      sessionManager.deleteSession(sessionId)
    } else {
      const { stopSessionExecution } = await import('../session/chat-handler.js')
      stopSessionExecution(sessionId, sessionManager)
    }
    activeSessions.delete(sessionId)
    activeTurns.delete(sessionId)
    cancelledSessions.delete(sessionId)
    sessionDangerZones.delete(sessionId)
    sessionLLMResolver.dispose(sessionId)
    response.result = {}
  }

  // Shared SessionState result shape returned by session/load and session/resume.
  const buildModeState = (session: Session, agents: AgentDefinition[]): AcpModeState => toAcpModeState(session, agents)

  const buildConfigOptions = async (session: Session, agents?: AgentDefinition[]): Promise<AcpConfigOption[]> => {
    const loadedAgents = agents ?? (await loadAllAgentsDefault(sessionManager.getProjectWorkdir(session.id)))
    return toAcpConfigOptions(
      session,
      providerManager.getProviders(),
      loadedAgents,
      sessionManager.resolveEffectiveProviderModel(session.id),
      providerManager.getCurrentModel(),
    )
  }

  const toSessionState = async (session: Session) => {
    const agents = await loadAllAgentsDefault(sessionManager.getProjectWorkdir(session.id))
    return {
      sessionId: session.id,
      cwd: toClientPath(session.workdir, config.clientWorkspace, config.serverWorkspace),
      title: session.metadata?.title,
      updatedAt: session.updatedAt,
      _meta: {
        phase: session.phase,
        isRunning: session.isRunning,
        mode: session.mode,
        projectId: session.projectId,
      },
      modes: buildModeState(session, agents),
      configOptions: await buildConfigOptions(session, agents),
    }
  }

  const applyModeChange = async (
    sessionId: string,
    modeId: string,
  ): Promise<{ error?: string; session?: Session; agents?: AgentDefinition[] }> => {
    const agents = await loadAllAgentsDefault(sessionManager.getProjectWorkdir(sessionId))
    const invalidMode = validateModeId(agents, modeId)
    if (invalidMode) {
      return { error: invalidMode }
    }

    const updatedSession = sessionManager.setMode(sessionId, modeId)
    activeSessions.set(updatedSession.id, updatedSession)
    if (!activeTurns.has(sessionId)) {
      process.stdout.write(
        JSON.stringify({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId,
            update: { sessionUpdate: 'current_mode_update', currentModeId: updatedSession.mode },
          },
        }) + '\n',
      )
    }
    return { session: updatedSession, agents }
  }

  // JSON-RPC handler
  rl.on('line', async (line) => {
    try {
      const request = JSON.parse(line) as {
        jsonrpc: '2.0'
        id: number | string | null
        method?: string
        params?: unknown
        result?: { action?: unknown; content?: unknown; outcome?: unknown } | undefined
        error?: unknown
      }

      logger.debug(
        `[acp] <- ${request.method ?? 'unknown'} (id=${request.id ?? 'null'}) ${JSON.stringify(request.params ?? null)}`,
      )

      if (request.jsonrpc !== '2.0') {
        const error = {
          jsonrpc: '2.0' as const,
          id: request.id ?? null,
          error: { code: -32600, message: 'Invalid Request', data: 'jsonrpc must be 2.0' },
        }
        process.stdout.write(JSON.stringify(error) + '\n')
        return
      }

      if (typeof request.method !== 'string') {
        // A response to an outgoing request (elicitation/create, fs/*,
        // session/request_permission) — route it to the pending tracker
        // instead of treating it as a client request
        if (!elicitationTracker.handleResponse(request)) {
          if (!clientFsTracker.handleResponse(request)) {
            permissionTracker.handleResponse(request)
          }
        }
        return
      }

      if (request.id !== undefined && !initialized && request.method !== 'initialize') {
        process.stdout.write(
          JSON.stringify({
            jsonrpc: '2.0' as const,
            id: request.id,
            error: { code: -32600, message: 'Invalid Request', data: 'Connection is not initialized' },
          }) + '\n',
        )
        return
      }

      // Session-scoped methods require an authenticated connection when the
      // server has a password configured. Auth/authMethods discovery
      // (initialize, authenticate, auth/status, logout) stays reachable.
      if (
        authRequired &&
        authState !== 'authenticated' &&
        (request.method.startsWith('session/') || request.method.startsWith('_session/'))
      ) {
        if (request.id !== undefined) {
          writeProtocolLine(
            JSON.stringify({
              jsonrpc: '2.0' as const,
              id: request.id,
              error: {
                code: -32000,
                message: 'Authentication required',
                data: 'Set OPENFOX_PASSWORD to the server password and restart the agent to authenticate.',
              },
            }) + '\n',
          )
        }
        return
      }

      const response = {
        jsonrpc: '2.0' as const,
        id: request.id ?? null,
        result: undefined as unknown,
        error: undefined as unknown,
      }

      try {
        switch (request.method) {
          case 'initialize':
            {
              const params = request.params as
                | {
                    clientCapabilities?: {
                      session?: { compaction?: unknown; notices?: unknown }
                      elicitation?: { form?: unknown }
                      fs?: { readTextFile?: unknown; writeTextFile?: unknown }
                      subagents?: unknown
                      plan?: unknown
                      auth?: { terminal?: unknown }
                    }
                  }
                | undefined
              const compaction = params?.clientCapabilities?.session?.compaction
              clientCompactionCapable = isCapabilityObject(compaction)
              clientNoticesCapable = isCapabilityObject(params?.clientCapabilities?.session?.notices)
              clientPlanCapable = isCapabilityObject(params?.clientCapabilities?.plan)
              const elicitation = params?.clientCapabilities?.elicitation
              clientElicitationCaps.form = isCapabilityObject(elicitation?.form)
              const fsCaps = params?.clientCapabilities?.fs
              clientFsCaps.readTextFile = fsCaps?.readTextFile === true
              clientFsCaps.writeTextFile = fsCaps?.writeTextFile === true
              clientSubAgentsCapable = isCapabilityObject(params?.clientCapabilities?.subagents)
              clientAuthTerminalCapable = params?.clientCapabilities?.auth?.terminal === true

              // A recent interactive login (openfox --login) authenticates the
              // connection without a client round-trip — the terminal flow
              // ends with a reconnect/reinitialize, so pick the claim up here
              // too (state is set directly: no status_update before the
              // initialize response is sent)
              if (authRequired && authState === 'unauthenticated' && (await consumeLoginClaim())) {
                authState = 'authenticated'
              }

              const agentCapabilities: Record<string, unknown> = {
                loadSession: true,
                promptCapabilities: {
                  image: true,
                  audio: true,
                  embeddedContext: true,
                },
                sessionCapabilities: {
                  list: {},
                  close: {},
                  delete: {},
                  resume: {},
                  fork: {},
                  title: {},
                },
              }
              const initializeResult: Record<string, unknown> = {
                protocolVersion: 1,
                agentInfo: {
                  name: 'OpenFox',
                  version: '2.0.0',
                },
                agentCapabilities,
              }
              // Auth capabilities are static: advertise them whenever a
              // password is configured, regardless of the current auth state,
              // so clients can always discover auth methods (e.g. to
              // re-authenticate after a logout) and call auth/status/logout
              if (authRequired) {
                const authMethods: Array<Record<string, unknown>> = [
                  {
                    id: 'password',
                    name: serverT({ en: 'Password', fr: 'Mot de passe' }),
                    description: serverT({
                      en: 'Sign in with the server password from the OPENFOX_PASSWORD environment variable',
                      fr: 'Se connecter avec le mot de passe du serveur via la variable OPENFOX_PASSWORD',
                    }),
                  },
                ]
                // Terminal methods require the client to reproduce the agent
                // invocation in an interactive terminal (ACP spec)
                if (clientAuthTerminalCapable) {
                  authMethods.push({
                    id: TERMINAL_AUTH_METHOD_ID,
                    name: serverT({ en: 'Log in from the terminal', fr: 'Se connecter depuis le terminal' }),
                    type: 'terminal',
                    args: ['--login'],
                    env: {},
                    description: serverT({
                      en: 'Open an interactive terminal to verify or set the server password',
                      fr: 'Ouvrir un terminal interactif pour vérifier ou définir le mot de passe du serveur',
                    }),
                  })
                }
                initializeResult['authMethods'] = authMethods
                agentCapabilities['auth'] = { status: {}, logout: {} }
              }
              response.result = initializeResult
            }
            initialized = true
            break

          case 'authenticate':
            {
              if (!authRequired) {
                response.error = {
                  code: -32600,
                  message: 'Invalid Request',
                  data: 'Authentication is not required',
                }
                break
              }
              const params = request.params as { methodId?: unknown } | undefined
              const methodId = typeof params?.methodId === 'string' ? params.methodId : undefined
              if (!methodId) {
                response.error = { code: -32602, message: 'Invalid parameters', data: 'methodId is required' }
                break
              }
              if (methodId === TERMINAL_AUTH_METHOD_ID) {
                // Terminal methods are run by the client as a separate
                // interactive process — they must never be sent here (ACP spec)
                response.error = {
                  code: -32602,
                  message: 'Invalid parameters',
                  data: 'Terminal authentication methods must not be passed to authenticate — run the terminal login flow instead',
                }
                break
              }
              if (methodId !== 'password') {
                response.error = {
                  code: -32602,
                  message: 'Invalid parameters',
                  data: `Unknown auth method: ${methodId}`,
                }
                break
              }
              // The ACP authenticate request carries no credentials field —
              // the password is supplied via the OPENFOX_PASSWORD env var, or
              // proven out-of-band by the interactive `openfox --login` flow
              const password = process.env['OPENFOX_PASSWORD']
              if (password) {
                if (!(await verifyPassword(password))) {
                  response.error = {
                    code: -32000,
                    message: 'Authentication required',
                    data: 'Invalid password. Set OPENFOX_PASSWORD to the correct server password and restart the agent to authenticate.',
                  }
                  break
                }
                setAuthState('authenticated')
                response.result = {}
                break
              }
              if (await consumeLoginClaim()) {
                setAuthState('authenticated')
                response.result = {}
                break
              }
              response.error = {
                code: -32000,
                message: 'Authentication required',
                data: 'OPENFOX_PASSWORD is not set. Set OPENFOX_PASSWORD to the server password and restart the agent to authenticate, or run `openfox --login` in a terminal to authenticate.',
              }
            }
            break

          case 'auth/status': {
            // Never rejected with -32000 and never changes state (ACP spec)
            const accounts = getAuthAccounts()
            response.result = accounts.length > 0 ? { state: authState, accounts } : { state: authState }
            break
          }

          case 'logout':
            if (authRequired && authState === 'authenticated') {
              setAuthState('unauthenticated')
            }
            // Drop any pending login claim so a reconnecting client cannot
            // silently re-authenticate right after the user logged out
            await clearLoginClaim()
            response.result = {}
            break

          case 'session/list':
            {
              // Get all sessions from database, not just active ones
              const allSessions = sessionManager.listSessions()

              // Map to the expected ACP SessionInfo response format
              const sessions = allSessions.map((s) => {
                const cwd = toClientPath(s.workdir, config.clientWorkspace, config.serverWorkspace)
                return {
                  sessionId: s.id,
                  cwd,
                  title: s.title,
                  updatedAt: s.updatedAt,
                  _meta: {
                    projectId: s.projectId,
                    providerId: s.providerId,
                    providerModel: s.providerModel,
                    isRunning: s.isRunning,
                    phase: s.phase,
                  },
                }
              })
              response.result = { sessions }
            }
            break

          case 'session/new':
            {
              const params = request.params as {
                cwd?: string
                mcpServers?: string[]
                projectId?: string
                title?: string
                providerId?: string
                model?: string
                modeId?: string
              }

              // Try to get projectId from params, or derive from cwd if available
              let projectId: string
              if (params && typeof params.projectId === 'string') {
                projectId = params.projectId
              } else if (params && typeof params.cwd === 'string') {
                // Derive projectId from cwd
                const path = await import('node:path')
                const fs = await import('node:fs/promises')
                const { getProjectByWorkdir } = await import('../db/projects.js')

                const cwd = params.cwd

                // IMPORTANT: The cwd parameter in session/new should NOT be mapped
                // It should be the actual filesystem path for project lookup
                // The prefix mapping is only for the workdir in config, not for cwd

                try {
                  // Check if cwd contains .openfox directory
                  const openfoxPath = path.join(cwd, '.openfox')
                  const exists = await fs.access(openfoxPath).then(
                    () => true,
                    () => false,
                  )

                  if (exists) {
                    // If .openfox exists, look up the project by workdir
                    const project = getProjectByWorkdir(cwd)
                    if (project) {
                      projectId = project.id
                    } else {
                      // Project not found in database, use cwd as projectId
                      // The session manager will handle this
                      projectId = cwd
                    }
                  } else {
                    // If .openfox doesn't exist, try to map cwd using clientWorkspace
                    // This handles cases where the client sends a path that needs to be remapped
                    const mappedPath = toWorkspacePath(cwd, config.clientWorkspace, config.serverWorkspace)
                    if (mappedPath !== cwd) {
                      const mappedOpenfoxPath = path.join(mappedPath, '.openfox')
                      const mappedExists = await fs.access(mappedOpenfoxPath).then(
                        () => true,
                        () => false,
                      )

                      if (mappedExists) {
                        const project = getProjectByWorkdir(mappedPath)
                        if (project) {
                          projectId = project.id
                        } else {
                          projectId = mappedPath
                        }
                      } else {
                        // Still not found, use the original cwd
                        projectId = cwd
                      }
                    } else {
                      // If .openfox doesn't exist, use cwd as projectId anyway
                      // The session manager will handle invalid projects
                      projectId = cwd
                    }
                  }
                } catch {
                  // If we can't check, try to use cwd as projectId anyway
                  projectId = cwd
                }
              } else {
                response.error = { code: -32602, message: 'Invalid parameters', data: 'projectId or cwd is required' }
                break
              }

              const project = sessionManager.getProject(projectId)
              if (!project) {
                response.error = { code: -32602, message: 'Invalid parameters', data: 'Project not found' }
                break
              }

              const agents = await loadAllAgentsDefault(project.workdir)
              let modeId: string | undefined
              if (params.modeId !== undefined) {
                if (typeof params.modeId !== 'string') {
                  response.error = { code: -32602, message: 'Invalid parameters', data: 'modeId must be a string' }
                  break
                }
                const invalidMode = validateModeId(agents, params.modeId)
                if (invalidMode) {
                  response.error = { code: -32602, message: 'Invalid parameters', data: invalidMode }
                  break
                }
                modeId = params.modeId
              }

              const defaults = parseDefaultModelSelection(providerManager.getDefaultModelSelection())
              const providerId = params.providerId ?? defaults.providerId ?? null
              const model =
                params.model ??
                (params.providerId !== undefined ? providerManager.resolveModel(params.providerId) : undefined) ??
                defaults.model ??
                null
              let session = sessionManager.createSession(projectId, params.title || 'New Session', providerId, model)
              if (modeId !== undefined) {
                session = sessionManager.setMode(session.id, modeId)
              }
              activeSessions.set(session.id, session)
              await writeAvailableCommands(session.id, session.workdir)
              response.result = {
                sessionId: session.id,
                modes: toAcpModeState(session, agents),
                configOptions: await buildConfigOptions(session, agents),
              }
            }
            break

          case 'session/fork':
            {
              // Fork creates a new session copying the source's full history
              // without replaying it — clients should call session/load on the
              // returned id if they need the history replayed.
              const params = request.params as { sessionId?: unknown; cursorId?: unknown } | undefined
              const sessionId = resolveSessionId(params, response)
              if (!sessionId) {
                break
              }
              if (rejectSubAgentSession(sessionId, response)) {
                break
              }
              if (params && params.cursorId !== undefined && params.cursorId !== null) {
                response.error = {
                  code: -32602,
                  message: 'Invalid parameters',
                  data: 'cursorId is not supported; sessions can only be forked at the end of their history',
                }
                break
              }

              const session = sessionManager.getSession(sessionId)
              if (!session) {
                response.error = {
                  code: -32002,
                  message: 'Resource not found',
                  data: { sessionId },
                }
                break
              }

              const forkedSession = sessionManager.forkSession(sessionId)
              activeSessions.set(forkedSession.id, forkedSession)
              await writeAvailableCommands(forkedSession.id, forkedSession.workdir)

              const agents = await loadAllAgentsDefault(sessionManager.getProjectWorkdir(forkedSession.id))
              response.result = {
                sessionId: forkedSession.id,
                modes: toAcpModeState(forkedSession, agents),
                configOptions: await buildConfigOptions(forkedSession, agents),
              }
            }
            break

          case 'session/load':
            {
              const params = request.params as { sessionId?: string } | undefined
              if (!params || typeof params.sessionId !== 'string') {
                response.error = { code: -32602, message: 'Invalid parameters', data: 'sessionId is required' }
                break
              }
              if (rejectSubAgentSession(params.sessionId, response)) {
                break
              }

              const session = sessionManager.getSession(params.sessionId)
              if (!session) {
                response.error = {
                  code: -32002,
                  message: 'Resource not found',
                  data: { sessionId: params.sessionId },
                }
                break
              }

              activeSessions.set(session.id, session)
              await writeAvailableCommands(session.id, session.workdir)

              // Replay the conversation history as session/update notifications
              const { getEventStore } = await import('../events/store.js')
              const { toAcpSessionUpdate, toAcpSessionUpdatesForSnapshot } = await import('./notifications.js')
              const events = getEventStore().getEvents(session.id)
              // Snapshots are cumulative — the last one is a superset of all
              // previous snapshots and of every raw event before it
              const snapshotEvent = [...events].reverse().find((event) => event.type === 'turn.snapshot')
              const snapshotSeq = snapshotEvent?.seq ?? -1
              // ask_user is never a tool_call — its tool_call/tool_result frames
              // are dropped from the replay (tool.result carries no tool name, so
              // suppression is matched against the ask_user ids seen in tool.call)
              const askUserToolCallIds = new Set<string>()
              const writeUpdate = (update: AcpSessionUpdate) => {
                process.stdout.write(
                  JSON.stringify({
                    jsonrpc: '2.0',
                    method: 'session/update',
                    params: { sessionId: session.id, update },
                  }) + '\n',
                )
              }
              // With the subagents capability the snapshot replay routes
              // sub-agent history under the child session ids (ancestors
              // first) instead of dropping it; raw events after the snapshot
              // are routed through the same tracker.
              let replayTracker: SubAgentTracker | undefined
              if (clientSubAgentsCapable && snapshotEvent) {
                replayTracker = new SubAgentTracker({
                  capable: true,
                  parentSessionId: session.id,
                  compactionCapable: clientCompactionCapable,
                  cwd: toClientPath(
                    sessionManager.getProjectWorkdir(session.id),
                    config.clientWorkspace,
                    config.serverWorkspace,
                  ),
                  announced: announcedSubAgents,
                  write: writeSubAgentUpdate,
                  getAgentDef: (subAgentType) => getSubAgentDefinition(session.id, subAgentType),
                })
                await replayTracker.replaySnapshot(snapshotEvent.data as SessionSnapshot)
              }
              for (const event of events) {
                if (event.type === 'turn.snapshot') {
                  // Only the last snapshot is expanded — expanding a stale one
                  // would duplicate history already covered by the last one.
                  // The replay tracker already emitted the snapshot's frames.
                  if (event === snapshotEvent && !replayTracker) {
                    for (const update of toAcpSessionUpdatesForSnapshot(event.data as SessionSnapshot, {
                      compactionCapable: clientCompactionCapable,
                      planCapable: clientPlanCapable,
                    })) {
                      writeUpdate(update)
                    }
                  }
                  continue
                }
                if (event.type === 'mode.changed') {
                  continue
                }
                // The compaction lifecycle's in_progress frame is transient:
                // replay emits only terminal statuses (compacted / failed /
                // cancelled), so a replayed in_progress could dangle forever
                // for a compaction that already ended before the load.
                if (event.type === 'context.compaction_started') {
                  continue
                }
                if (event.seq <= snapshotSeq && SNAPSHOT_ABSORBED_EVENT_TYPES.has(event.type)) {
                  continue
                }
                if (replayTracker && (await replayTracker.handle(event))) {
                  continue
                }
                if (event.type === 'tool.call') {
                  const toolCall = (event.data as { toolCall: ToolCall }).toolCall
                  if (toolCall.name === 'ask_user') {
                    askUserToolCallIds.add(toolCall.id)
                    continue
                  }
                } else if (
                  event.type === 'tool.result' &&
                  askUserToolCallIds.has((event.data as { toolCallId: string }).toolCallId)
                ) {
                  continue
                } else if (event.type === 'chat.ask_user') {
                  continue
                }
                let update = toAcpSessionUpdate(event, {
                  compactionCapable: clientCompactionCapable,
                  planCapable: clientPlanCapable,
                })
                if (event.type === 'message.start') {
                  const data = event.data as {
                    messageId: string
                    role: string
                    content?: string
                    isSystemGenerated?: boolean
                    subAgentId?: string
                    subAgentType?: string
                  }
                  if (data.role === 'user' && !data.isSystemGenerated && !data.subAgentId && !data.subAgentType) {
                    update = {
                      sessionUpdate: 'user_message_chunk',
                      messageId: data.messageId,
                      content: { type: 'text', text: data.content ?? '' },
                    }
                  }
                }
                if (update) {
                  writeUpdate(update)
                }
              }

              // Re-surface confirmations that are still pending in memory —
              // the replayed events carry no update frame for them, so the
              // request itself is what makes them visible to the client
              for (const confirmation of getPendingConfirmationsBySession()[session.id] ?? []) {
                requestPermissionForConfirmation(session.id, confirmation)
              }

              response.result = await toSessionState(session)
            }
            break

          case 'session/resume':
            {
              // Resume reconnects to an existing session without replaying
              // conversation history — the defining difference from session/load.
              // Accepts the full lifecycle params (cwd, mcpServers) for spec
              // compatibility; like session/load only sessionId is required.
              const params = request.params as { sessionId?: string; cwd?: string; mcpServers?: unknown }
              const sessionId = resolveSessionId(params, response)
              if (!sessionId) {
                break
              }
              if (rejectSubAgentSession(sessionId, response)) {
                break
              }

              const session = sessionManager.getSession(sessionId)
              if (!session) {
                response.error = {
                  code: -32002,
                  message: 'Resource not found',
                  data: { sessionId },
                }
                break
              }

              // Register the session so the client can continue prompting
              activeSessions.set(session.id, session)
              await writeAvailableCommands(session.id, session.workdir)

              // No session/update replay — the client already holds the history.
              // Return the session's configuration state (allowed by the spec).
              response.result = await toSessionState(session)
            }
            break

          case 'session/set_mode':
            {
              const params = request.params as { sessionId?: unknown; modeId?: unknown }
              if (!params || typeof params.sessionId !== 'string') {
                response.error = { code: -32602, message: 'Invalid parameters', data: 'sessionId is required' }
                break
              }
              if (rejectSubAgentSession(params.sessionId, response)) {
                break
              }
              if (params.modeId === undefined) {
                response.error = { code: -32602, message: 'Invalid parameters', data: 'modeId is required' }
                break
              }
              if (typeof params.modeId !== 'string') {
                response.error = { code: -32602, message: 'Invalid parameters', data: 'modeId must be a string' }
                break
              }

              const session = activeSessions.get(params.sessionId)
              if (!session) {
                response.error = {
                  code: -32002,
                  message: 'Resource not found',
                  data: { sessionId: params.sessionId },
                }
                break
              }

              const modeChange = await applyModeChange(session.id, params.modeId)
              if (modeChange.error) {
                response.error = { code: -32602, message: 'Invalid parameters', data: modeChange.error }
                break
              }
              response.result = {}
            }
            break

          case 'session/set_config_option':
            {
              const params = request.params as {
                sessionId?: unknown
                configId?: unknown
                value?: unknown
              }
              if (!params || typeof params.sessionId !== 'string') {
                response.error = { code: -32602, message: 'Invalid parameters', data: 'sessionId is required' }
                break
              }
              if (rejectSubAgentSession(params.sessionId, response)) {
                break
              }
              if (params.configId === undefined) {
                response.error = { code: -32602, message: 'Invalid parameters', data: 'configId is required' }
                break
              }
              if (typeof params.configId !== 'string') {
                response.error = { code: -32602, message: 'Invalid parameters', data: 'configId must be a string' }
                break
              }
              if (params.value === undefined) {
                response.error = { code: -32602, message: 'Invalid parameters', data: 'value is required' }
                break
              }
              if (typeof params.value !== 'string') {
                response.error = { code: -32602, message: 'Invalid parameters', data: 'value must be a string' }
                break
              }

              const session = activeSessions.get(params.sessionId)
              if (!session) {
                response.error = {
                  code: -32002,
                  message: 'Resource not found',
                  data: { sessionId: params.sessionId },
                }
                break
              }

              let modeAgents: AgentDefinition[] | undefined
              if (params.configId === 'mode') {
                const modeChange = await applyModeChange(session.id, params.value)
                if (modeChange.error) {
                  response.error = { code: -32602, message: 'Invalid parameters', data: modeChange.error }
                  break
                }
                modeAgents = modeChange.agents
              } else if (params.configId === 'model') {
                const resolved = resolveModelConfigValue(
                  providerManager.getProviders(),
                  session.providerId,
                  params.value,
                )
                if (!resolved) {
                  response.error = {
                    code: -32602,
                    message: 'Invalid parameters',
                    data: `Unknown model: ${params.value}`,
                  }
                  break
                }
                // An explicit client pick: mark manual AND active so it suppresses
                // any agent override for this session (mirrors POST /api/sessions/:id/provider,
                // including the context-drift announcement).
                sessionManager.setSessionProvider(session.id, resolved.providerId, resolved.model, true)
                sessionManager.setSessionProviderActive(session.id, true)
                const { injectContextDriftRemindersForSessions } = await import('../chat/dynamic-context.js')
                await injectContextDriftRemindersForSessions(sessionManager, [session.id])
              } else {
                response.error = {
                  code: -32602,
                  message: 'Invalid parameters',
                  data: `Unknown config option: ${params.configId}`,
                }
                break
              }

              const updatedSession = sessionManager.getSession(params.sessionId) ?? session
              response.result = { configOptions: await buildConfigOptions(updatedSession, modeAgents) }
            }
            break

          case 'session/set_title':
            {
              const params = request.params as {
                sessionId?: unknown
                title?: unknown
              }
              if (!params || typeof params.sessionId !== 'string' || typeof params.title !== 'string') {
                response.error = {
                  code: -32602,
                  message: 'Invalid parameters',
                  data: 'sessionId and title are required',
                }
                break
              }
              if (rejectSubAgentSession(params.sessionId, response)) {
                break
              }
              const storedTitle = setSessionTitle(params.sessionId, params.title, response)
              if (storedTitle !== undefined) {
                response.result = { title: storedTitle }
              }
            }
            break

          case 'session/prompt':
            {
              const params = request.params as {
                sessionId: string
                content?: string
                prompt?: unknown[]
              }
              if (rejectSubAgentSession(params.sessionId, response)) {
                break
              }
              const session = resolveActiveSession(activeSessions, response, params)
              if (!session) {
                break
              }

              // Extract content from either content (string) or prompt (array) parameter
              let messageContent = ''
              let promptAttachments: Attachment[] = []
              if (typeof params.content === 'string' && params.content) {
                messageContent = params.content
              } else if (Array.isArray(params.prompt)) {
                const parsed = extractPromptContent(params.prompt)
                messageContent = parsed.content
                promptAttachments = parsed.attachments
              }

              if (!messageContent && promptAttachments.length === 0) {
                response.error = {
                  code: -32602,
                  message: 'Invalid parameters',
                  data: 'Content is required',
                }
                break
              }

              // Resolve a slash command invocation (e.g. "/commit-push")
              // against the project's commands. On a match the expanded
              // prompt template is used and the turn is marked as a command;
              // otherwise the raw content is used unchanged (plain text, an
              // unknown id, a workflow, or unfilled placeholders all degrade
              // to a regular chat turn).
              const resolveSlashCommand = async (
                content: string,
              ): Promise<{ content: string; kind: 'chat' | 'command' }> => {
                let launch: SlashLaunch
                try {
                  launch = await resolveSlashLaunch(configDir, session.workdir, content)
                } catch {
                  // A corrupt/missing slash config must not block a turn —
                  // degrade to the raw content
                  launch = null
                }
                if (launch && launch.kind === 'command') {
                  // Apply the command's agent mode like task seeding does (tasks/service.ts);
                  // an unknown agent keeps the session's current mode
                  if (launch.agentMode) {
                    try {
                      const updated = sessionManager.setMode(params.sessionId, launch.agentMode)
                      activeSessions.set(updated.id, updated)
                    } catch {
                      // Unknown agent — keep the session's current mode
                    }
                  }
                  return { content: launch.prompt, kind: 'command' }
                }
                return { content, kind: 'chat' }
              }

              // A prompt starts a new turn only when the session is idle; the
              // check reads synchronous state only, so it is taken before any
              // await below
              const willStartTurn =
                !sessionManager.getSession(params.sessionId)?.isRunning && !activeTurns.has(params.sessionId)

              let stopReason: AcpStopReason = 'end_turn'

              const pendingQuestion = getPendingQuestionsForSession(params.sessionId)[0]
              if (pendingQuestion) {
                const turn = activeTurns.get(params.sessionId)
                if (turn && provideAnswer(pendingQuestion.callId, messageContent)) {
                  await turn.done
                  await turn.consumerDone
                  stopReason = turn.controller.signal.aborted
                    ? 'cancelled'
                    : mapChatDoneToStopReason(turn.chatDoneReason)
                  response.result = { stopReason }
                  break
                }
                cancelQuestion(
                  pendingQuestion.callId,
                  serverT({ en: 'Question is no longer active', fr: 'La question n’est plus active' }),
                )
              }

              if (willStartTurn) {
                // Register the abort controller synchronously, before any await,
                // so a session/cancel arriving while the turn is being set up can still abort it
                const controller = new AbortController()
                let resolveTurnDone: (() => void) | undefined
                const turnDone = new Promise<void>((resolve) => {
                  resolveTurnDone = resolve
                })
                const turnRecord: {
                  controller: AbortController
                  done: Promise<void>
                  chatDoneReason: string | undefined
                  consumerDone: Promise<void> | undefined
                } = { controller, done: turnDone, chatDoneReason: undefined, consumerDone: undefined }
                activeTurns.set(params.sessionId, turnRecord)

                // Per-turn sub-agent router: announces children on the parent
                // session, routes their frames to the child session ids (or
                // drops them when the capability is absent), and settles any
                // still-running child at turn end
                const subAgentTracker = new SubAgentTracker({
                  capable: clientSubAgentsCapable,
                  parentSessionId: params.sessionId,
                  cwd: toClientPath(
                    sessionManager.getProjectWorkdir(params.sessionId),
                    config.clientWorkspace,
                    config.serverWorkspace,
                  ),
                  announced: announcedSubAgents,
                  write: writeSubAgentUpdate,
                  getAgentDef: (subAgentType) => getSubAgentDefinition(params.sessionId, subAgentType),
                })
                activeSubAgentTrackers.set(params.sessionId, subAgentTracker)

                try {
                  const resolved = await resolveSlashCommand(messageContent)
                  messageContent = resolved.content

                  // Queue the message
                  sessionManager.queueMessage(
                    params.sessionId,
                    'asap',
                    messageContent,
                    promptAttachments.length > 0 ? promptAttachments : undefined,
                    resolved.kind,
                  )

                  sessionManager.addMessage(params.sessionId, {
                    role: 'user',
                    content: messageContent,
                    ...(promptAttachments.length > 0 ? { attachments: promptAttachments } : {}),
                  })

                  // Drain the ASAP queue
                  const queuedMessages = sessionManager.drainAsapMessages(params.sessionId)
                  const firstMessage = queuedMessages[0]

                  if (firstMessage) {
                    // Re-queue any remaining messages
                    for (const remaining of queuedMessages.slice(1)) {
                      sessionManager.queueMessage(
                        params.sessionId,
                        'asap',
                        remaining.content,
                        remaining.attachments,
                        remaining.messageKind as 'command' | undefined,
                      )
                    }

                    // Resolve the session-scoped LLM client (session's provider/model pick
                    // wins over the global default) and its stats identity.
                    const llmClient = sessionLLMResolver.getSessionLLMClient(params.sessionId)
                    const statsIdentity = sessionLLMResolver.getSessionStatsIdentity(params.sessionId)

                    // Import and call runChatTurn directly
                    const { runChatTurn } = await import('../chat/orchestrator.js')
                    const { buildRunChatTurnParams } = await import('../utils/session-utils.js')

                    if (controller.signal.aborted) {
                      // A session/cancel arrived while the turn was being set up
                      activeTurns.delete(params.sessionId)
                      resolveTurnDone?.()
                      stopReason = 'cancelled'
                    } else {
                      // Subscribe before starting the turn so every turn event is streamed
                      const { iterator, unsubscribe } = getEventStore().subscribe(params.sessionId)
                      let dangerZoneState = sessionDangerZones.get(params.sessionId)
                      if (!dangerZoneState) {
                        dangerZoneState = { active: false }
                        sessionDangerZones.set(params.sessionId, dangerZoneState)
                      }
                      const notifier = new AcpEventNotifier({
                        write: (line) => process.stdout.write(line),
                        getCriteria: () => getSessionState(params.sessionId)?.criteria,
                        compactionCapable: clientCompactionCapable,
                        planCapable: clientPlanCapable,
                        noticesCapable: clientNoticesCapable,
                        dangerZoneState,
                        getConfigOptions: () =>
                          buildConfigOptions(sessionManager.getSession(params.sessionId) ?? session),
                        // Form elicitation replaces the session/prompt answer
                        // round-trip only when the client advertised the capability
                        ...(clientElicitationCaps.form
                          ? { onAskUser: (data: AskUserData) => handleAskUserElicitation(params.sessionId, data) }
                          : {}),
                        subAgentTracker,
                      })
                      const consumerDone = (async () => {
                        for await (const event of iterator) {
                          if (event.type === 'path.confirmation_pending') {
                            const data = event.data as {
                              callId: string
                              tool: string
                              paths: string[]
                              reason:
                                'outside_workdir' | 'sensitive_file' | 'both' | 'dangerous_command' | 'git_no_verify'
                            }
                            requestPermissionForConfirmation(params.sessionId, data)
                          } else if (event.type === 'path.confirmation_responded') {
                            // Resolved elsewhere (e.g. the web UI) — settle
                            // the ACP request so the client's prompt goes away
                            permissionTracker.cancelByCallId(
                              (event.data as { callId: string }).callId,
                              writeProtocolLine,
                            )
                          }
                          if (event.type === 'chat.done') {
                            turnRecord.chatDoneReason = (event.data as { reason: string }).reason
                          }
                          await notifier.handle(event)
                        }
                      })().catch(() => {})
                      turnRecord.consumerDone = consumerDone

                      // Route file tools through the client's filesystem when
                      // advertised; paths are mapped server→client at the
                      // delegate boundary so tools stay workspace-agnostic
                      const clientFsDelegate: ClientFsDelegate | undefined =
                        clientFsCaps.readTextFile || clientFsCaps.writeTextFile
                          ? {
                              ...(clientFsCaps.readTextFile
                                ? {
                                    readTextFile: (fsParams: { sessionId: string; path: string }) =>
                                      clientFsTracker.readTextFile(writeProtocolLine, {
                                        sessionId: fsParams.sessionId,
                                        path: toClientPath(
                                          fsParams.path,
                                          config.clientWorkspace,
                                          config.serverWorkspace,
                                        ),
                                      }),
                                  }
                                : {}),
                              ...(clientFsCaps.writeTextFile
                                ? {
                                    writeTextFile: (fsParams: { sessionId: string; path: string; content: string }) =>
                                      clientFsTracker.writeTextFile(writeProtocolLine, {
                                        sessionId: fsParams.sessionId,
                                        path: toClientPath(
                                          fsParams.path,
                                          config.clientWorkspace,
                                          config.serverWorkspace,
                                        ),
                                        content: fsParams.content,
                                      }),
                                  }
                                : {}),
                            }
                          : undefined

                      // Start the turn using runChatTurn
                      const runTurn = runChatTurn(
                        buildRunChatTurnParams({
                          sessionManager,
                          sessionId: params.sessionId,
                          llmClient,
                          statsIdentity,
                          signal: controller.signal,
                          onMessage: () => {},
                          getSessionLLMClient: () => sessionLLMResolver.getSessionLLMClient(params.sessionId),
                          // The client cannot answer a modal question — ask_user
                          // resolves a plain-text instruction instead of blocking
                          ...(!clientElicitationCaps.form ? { askUserPlainText: true } : {}),
                          ...(clientFsDelegate ? { clientFs: clientFsDelegate } : {}),
                        }),
                      )
                        .catch((error: unknown) => {
                          if (error instanceof Error && error.message === 'Aborted') {
                            return
                          }
                          throw error
                        })
                        .finally(() => {
                          activeTurns.delete(params.sessionId)
                          sessionManager.clearMessageQueue(params.sessionId)
                          // runChatTurn does not reset the running state in its finally — each
                          // caller owns the reset (the queue is cleared first so a
                          // running.changed subscriber sees no queued follow-up turn)
                          sessionManager.setRunning(params.sessionId, false)
                        })
                      try {
                        await runTurn
                      } finally {
                        resolveTurnDone?.()
                        unsubscribe()
                        await consumerDone
                      }
                      stopReason = controller.signal.aborted
                        ? 'cancelled'
                        : mapChatDoneToStopReason(turnRecord.chatDoneReason)
                    }
                  } else if (cancelledSessions.has(params.sessionId)) {
                    // A session/cancel cleared the queue before the drain
                    cancelledSessions.delete(params.sessionId)
                    activeTurns.delete(params.sessionId)
                    resolveTurnDone?.()
                    stopReason = 'cancelled'
                  }
                } catch (error) {
                  // Turn setup failed after registration — release the turn so a
                  // later prompt does not wait on a dead turnDone
                  activeTurns.delete(params.sessionId)
                  resolveTurnDone?.()
                  throw error
                } finally {
                  // The consumer has drained (or the turn never started) — any
                  // child still running is no longer observable
                  subAgentTracker.sweep()
                  activeSubAgentTrackers.delete(params.sessionId)
                }
              } else {
                // Mid-turn prompt: queue the (slash-resolved) message for the
                // active turn and wait for it to finish
                const resolved = await resolveSlashCommand(messageContent)
                messageContent = resolved.content
                sessionManager.queueMessage(
                  params.sessionId,
                  'asap',
                  messageContent,
                  promptAttachments.length > 0 ? promptAttachments : undefined,
                  resolved.kind,
                )
                sessionManager.addMessage(params.sessionId, {
                  role: 'user',
                  content: messageContent,
                  ...(promptAttachments.length > 0 ? { attachments: promptAttachments } : {}),
                })

                const turn = activeTurns.get(params.sessionId)
                if (turn) {
                  await turn.done
                  await turn.consumerDone
                  stopReason = turn.controller.signal.aborted
                    ? 'cancelled'
                    : mapChatDoneToStopReason(turn.chatDoneReason)
                }
              }
              const updatedSession = sessionManager.getSession(params.sessionId)
              if (updatedSession && typeof updatedSession.updatedAt === 'string' && updatedSession.updatedAt) {
                writeProtocolLine(
                  JSON.stringify({
                    jsonrpc: '2.0',
                    method: 'session/update',
                    params: {
                      sessionId: params.sessionId,
                      update: { sessionUpdate: 'session_info_update', updatedAt: updatedSession.updatedAt },
                    },
                  }) + '\n',
                )
              }
              response.result = { stopReason }
            }
            break

          case 'session/cancel':
            {
              const params = request.params as { sessionId?: unknown }
              const cancelSessionId = typeof params?.sessionId === 'string' ? params.sessionId : undefined
              if (cancelSessionId && announcedSubAgents.isAnnounced(cancelSessionId)) {
                // A child session id cancels only that sub-agent — the parent
                // turn keeps running. The child's own controller is aborted so
                // its agent loop unwinds; the tracker settles its state.
                const record = announcedSubAgents.getRecord(cancelSessionId)
                getActiveSubAgentController(cancelSessionId)?.abort()
                const tracker = record ? activeSubAgentTrackers.get(record.parentSessionId) : undefined
                if (tracker) {
                  tracker.cancelChild(cancelSessionId)
                } else if (record && !record.finished) {
                  writeSubAgentUpdate(record.parentSessionId, {
                    sessionUpdate: 'subagent_update',
                    sessionId: cancelSessionId,
                    state: { state: 'idle', stopReason: 'cancelled' },
                  })
                  announcedSubAgents.markFinished(cancelSessionId)
                }
                response.result = { success: true }
                break
              }
              if (!resolveActiveSession(activeSessions, response, params)) {
                break
              }
              const sessionId = params.sessionId as string

              // Stop the session
              sessionManager.clearMessageQueue(sessionId)
              cancelQuestionsForSession(
                sessionId,
                serverT({ en: 'Session cancelled by user', fr: 'Session annulée par l’utilisateur' }),
              )
              elicitationTracker.cancelForSession(sessionId, writeProtocolLine)
              clientFsTracker.cancelForSession(sessionId)
              permissionTracker.cancelForSession(sessionId, writeProtocolLine)
              cancelPathConfirmationsForSession(sessionId, 'Session cancelled by user')
              const turn = activeTurns.get(sessionId)
              if (turn) {
                turn.controller.abort()
              }
              cancelledSessions.add(sessionId)
              const { stopSessionExecution } = await import('../session/chat-handler.js')
              stopSessionExecution(sessionId, sessionManager)
              response.result = { success: true }
            }
            break

          case 'session/close':
            {
              const sessionId = resolveSessionId(request.params, response)
              if (!sessionId) {
                break
              }
              if (rejectSubAgentSession(sessionId, response)) {
                break
              }
              // Close = cancel ongoing work (as if session/cancel) then free
              // the in-memory resources for this active session. The session
              // row is preserved, so it stays in session/list and remains
              // loadable via session/load — session/delete is the hard-delete.
              await terminateActiveSession(sessionId, false, response)
            }
            break

          case 'session/delete':
            {
              const sessionId = resolveSessionId(request.params, response)
              if (!sessionId) {
                break
              }
              if (rejectSubAgentSession(sessionId, response)) {
                break
              }
              // Hard delete: destroys events + DB row (idempotent on missing)
              await terminateActiveSession(sessionId, true, response)
            }
            break

          case '_session/rename':
            {
              const params = request.params as {
                sessionId?: unknown
                title?: unknown
              }
              if (!params || typeof params.sessionId !== 'string' || typeof params.title !== 'string') {
                response.error = {
                  code: -32602,
                  message: 'Invalid parameters',
                  data: 'sessionId and title are required',
                }
                break
              }
              if (rejectSubAgentSession(params.sessionId, response)) {
                break
              }
              const storedTitle = setSessionTitle(params.sessionId, params.title, response)
              if (storedTitle !== undefined) {
                response.result = { success: true, title: storedTitle }
              }
            }
            break

          case '_session/messages':
            {
              const params = request.params as {
                sessionId: string
                limit?: number
                offset?: number
              }
              if (!resolveActiveSession(activeSessions, response, params)) {
                break
              }

              // Get events from EventStore
              const { getEventStore } = await import('../events/store.js')
              const eventStore = getEventStore()
              const events = eventStore.getEvents(params.sessionId)

              // Apply pagination
              const limit = params.limit || 100
              const offset = params.offset || 0
              const paginatedMessages = toAcpMessages(events, limit, offset)

              response.result = { messages: paginatedMessages }
            }
            break

          case '_mcp/servers':
            response.result = {
              servers: Object.keys(mcpManager.getAllServers()).map((name) => ({
                name,
                status: 'running', // TODO: track actual status
              })),
            }
            break

          case '$/cancel_request':
            {
              // The client cancels one of our outgoing requests (elicitation/create,
              // fs/*, session/request_permission) — respond -32800 for that id and
              // settle the outcome as cancelled
              const params = request.params as { requestId?: unknown } | undefined
              const requestId = typeof params?.requestId === 'number' ? params.requestId : undefined
              if (requestId !== undefined) {
                elicitationTracker.cancelByRequestId(requestId, writeProtocolLine)
                clientFsTracker.cancelByRequestId(requestId)
                permissionTracker.cancelByRequestId(requestId, writeProtocolLine)
              }
              response.result = {}
            }
            break

          default:
            response.error = { code: -32601, message: 'Method not found' }
        }
      } catch (error) {
        response.error = {
          code: -32603,
          message: 'Internal error',
          data: error instanceof Error ? error.message : String(error),
        }
      }

      // Notifications carry no id and must not receive a response
      if (request.id !== undefined) {
        const finalResponse = {
          jsonrpc: '2.0' as const,
          id: request.id ?? null,
          ...(response.error ? { error: response.error } : { result: response.result }),
        }
        process.stdout.write(JSON.stringify(finalResponse) + '\n')
      }
    } catch (error) {
      const errorResponse = {
        jsonrpc: '2.0' as const,
        id: null,
        error: { code: -32700, message: 'Parse error', data: error instanceof Error ? error.message : String(error) },
      }
      process.stdout.write(JSON.stringify(errorResponse) + '\n')
    }
  })

  // Handle process termination — rl.close() fires the 'close' handler, which
  // cancels pending questions, lets the turns settle and then exits
  process.on('SIGINT', () => {
    if (shutdownStarted) {
      process.exit(0)
    }
    rl.close()
  })

  process.on('SIGTERM', () => {
    rl.close()
  })
}
