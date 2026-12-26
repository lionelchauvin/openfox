import { createServer } from '../server/index.js'
import { loadConfig } from '../server/config.js'
import { logger } from '../server/utils/logger.js'
import { displayStartupBanner } from '../server/utils/network.js'
import { detectProviderDefaultsFromUrl } from '../server/llm/backend.js'
import { loadGlobalConfig, getActiveProvider, getDefaultModel } from './config.js'
import { getDatabasePath, getGlobalConfigPath, ensureDataDirExists } from './paths.js'
import { createAcpServer } from '../server/acp/server.js'
import { toWorkspacePath } from '../shared/workspace-paths.js'
import open from 'open'
import type { Mode } from './main.js'
import type { LlmBackend } from '../shared/types.js'
import type { Config } from '../shared/types.js'

export interface ServeOptions {
  mode: Mode
  port?: number
  openBrowser?: boolean
  clientWorkspace?: string
  serverWorkspace?: string
}

export async function runServe(options: ServeOptions): Promise<void> {
  const { mode, port, openBrowser, clientWorkspace, serverWorkspace } = options

  // Ensure data directory exists before starting server
  await ensureDataDirExists(mode)

  const globalConfig = await loadGlobalConfig(mode)
  const activeProvider = getActiveProvider(globalConfig)
  const env = loadConfig()

  // Environment variables take precedence over global config file
  // This allows CLI overrides and e2e test configuration to work properly
  const envBackend = env.llm.backend
  const envModel = env.llm.model
  const envUrl = env.llm.baseUrl

  // Only use env values if they're not the defaults (meaning they were explicitly set)
  const isEnvBackendExplicit = envBackend !== 'unknown'
  const isEnvModelExplicit = !!envModel // empty default means not explicitly set
  const isEnvUrlExplicit = envUrl !== 'http://localhost:8000/v1' // default in config.ts
  const isEnvTimeoutExplicit = env.llm.timeout !== 300_000
  const isEnvIdleTimeoutExplicit = env.llm.idleTimeout !== 300_000

  // Get provider values with fallbacks
  const providerUrl = activeProvider?.url ?? envUrl
  const defaultModel = getDefaultModel(globalConfig) ?? envModel
  const providerBackend = (activeProvider?.backend ?? envBackend) as LlmBackend
  // The active provider's reasoning echo field: explicit config first, then the
  // URL-derived default (e.g. reasoning_content for the DeepSeek API).
  const envThinkingField = env.llm.thinkingField
  const providerThinkingField =
    activeProvider?.thinkingField ?? detectProviderDefaultsFromUrl(activeProvider?.url ?? '')?.thinkingField

  // Compute workdir with optional client-workspace mapping
  const workdir = toWorkspacePath(
    (process.env['OPENFOX_WORKDIR'] ?? globalConfig.workspace?.workdir ?? process.cwd()).replace(/\/$/, ''),
    clientWorkspace,
    serverWorkspace,
  )

  const merged = {
    ...env,
    llm: {
      ...env.llm,
      baseUrl: isEnvUrlExplicit ? envUrl : providerUrl,
      model: isEnvModelExplicit ? envModel : defaultModel,
      backend: isEnvBackendExplicit ? envBackend : providerBackend,
      timeout: isEnvTimeoutExplicit ? env.llm.timeout : (globalConfig.llm?.timeout ?? env.llm.timeout),
      idleTimeout: isEnvIdleTimeoutExplicit
        ? env.llm.idleTimeout
        : (globalConfig.llm?.idleTimeout ?? env.llm.idleTimeout),
      ...(envThinkingField !== undefined
        ? { thinkingField: envThinkingField }
        : providerThinkingField
          ? { thinkingField: providerThinkingField }
          : {}),
    },
    server: {
      ...env.server,
      port: port ?? env.server.port,
      host: env.server.host ?? globalConfig.server.host ?? '127.0.0.1',
      openBrowser: openBrowser ?? globalConfig.server.openBrowser,
    },
    database: {
      // Use env OPENFOX_DB_PATH if explicitly set (e.g., ":memory:" for tests), otherwise use standard path
      path: env.database.path !== './openfox.db' ? env.database.path : getDatabasePath(mode),
    },
    logging: {
      level: resolveLogLevel(process.env['OPENFOX_LOG_LEVEL'], globalConfig.logging?.level ?? 'error'),
    },
    mode,
    // Pass providers for the server to use
    providers: globalConfig.providers,
    activeProviderId: globalConfig.activeProviderId,
    activeWorkflowId: globalConfig.activeWorkflowId,
    defaultModelSelection: globalConfig.defaultModelSelection,
    mcpServers: globalConfig.mcpServers as
      | Record<
          string,
          {
            transport: 'stdio' | 'http'
            command?: string
            args?: string[]
            env?: Record<string, string>
            url?: string
            disabledTools?: string[]
          }
        >
      | undefined,
    workdir,
    ...((env.disableAutoSessionTitle ?? globalConfig.disableAutoSessionTitle) !== undefined
      ? { disableAutoSessionTitle: env.disableAutoSessionTitle ?? globalConfig.disableAutoSessionTitle }
      : {}),
  }

  await createServer(merged)

  // Display startup banner
  displayStartupBanner({
    host: merged.server.host,
    port: merged.server.port,
    databasePath: merged.database.path,
    configPath: getGlobalConfigPath(mode),
  })

  if (merged.server.openBrowser) {
    open(`http://${merged.server.host === '127.0.0.1' ? 'localhost' : merged.server.host}:${merged.server.port}`).catch(
      () => {
        logger.warn('Could not open browser automatically')
      },
    )
  }
}

function resolveLogLevel(
  envLevel: string | undefined,
  configLevel: 'debug' | 'info' | 'warn' | 'error' | undefined,
): 'debug' | 'info' | 'warn' | 'error' {
  if (envLevel === 'debug' || envLevel === 'info' || envLevel === 'warn' || envLevel === 'error') {
    return envLevel
  }
  return configLevel ?? 'error'
}

export async function runAcpServe(options: ServeOptions): Promise<void> {
  const { mode, port, openBrowser, clientWorkspace, serverWorkspace } = options

  // Ensure data directory exists before starting server
  await ensureDataDirExists(mode)

  const globalConfig = await loadGlobalConfig(mode)
  const activeProvider = getActiveProvider(globalConfig)
  const env = loadConfig()

  // Environment variables take precedence over global config file
  const envBackend = env.llm.backend
  const envModel = env.llm.model
  const envUrl = env.llm.baseUrl

  // Only use env values if they're not the defaults
  const isEnvBackendExplicit = envBackend !== 'unknown'
  const isEnvModelExplicit = !!envModel
  const isEnvUrlExplicit = envUrl !== 'http://localhost:8000/v1'
  const isEnvTimeoutExplicit = env.llm.timeout !== 300_000
  const isEnvIdleTimeoutExplicit = env.llm.idleTimeout !== 300_000

  // Get provider values with fallbacks
  const providerUrl = activeProvider?.url ?? envUrl
  const defaultModel = getDefaultModel(globalConfig) ?? envModel
  const providerBackend = (activeProvider?.backend ?? envBackend) as LlmBackend
  const envThinkingField = env.llm.thinkingField
  const providerThinkingField =
    activeProvider?.thinkingField ?? detectProviderDefaultsFromUrl(activeProvider?.url ?? '')?.thinkingField

  // Compute workdir with optional client-workspace mapping
  const workdir = toWorkspacePath(
    (process.env['OPENFOX_WORKDIR'] ?? globalConfig.workspace?.workdir ?? process.cwd()).replace(/\/$/, ''),
    clientWorkspace,
    serverWorkspace,
  )

  const config: Config = {
    ...env,
    llm: {
      ...env.llm,
      baseUrl: isEnvUrlExplicit ? envUrl : providerUrl,
      model: isEnvModelExplicit ? envModel : defaultModel,
      backend: isEnvBackendExplicit ? envBackend : providerBackend,
      timeout: isEnvTimeoutExplicit ? env.llm.timeout : (globalConfig.llm?.timeout ?? env.llm.timeout),
      idleTimeout: isEnvIdleTimeoutExplicit
        ? env.llm.idleTimeout
        : (globalConfig.llm?.idleTimeout ?? env.llm.idleTimeout),
      ...(envThinkingField !== undefined
        ? { thinkingField: envThinkingField }
        : providerThinkingField
          ? { thinkingField: providerThinkingField }
          : {}),
    },
    server: {
      ...env.server,
      port: port ?? env.server.port,
      host: env.server.host ?? globalConfig.server.host ?? '127.0.0.1',
      openBrowser: openBrowser ?? globalConfig.server.openBrowser,
    },
    database: {
      path: env.database.path !== './openfox.db' ? env.database.path : getDatabasePath(mode),
    },
    logging: {
      level: resolveLogLevel(process.env['OPENFOX_LOG_LEVEL'], globalConfig.logging?.level),
    },
    mode,
    providers: globalConfig.providers,
    activeProviderId: globalConfig.activeProviderId,
    activeWorkflowId: globalConfig.activeWorkflowId,
    defaultModelSelection: globalConfig.defaultModelSelection,
    mcpServers: globalConfig.mcpServers as
      | Record<
          string,
          {
            transport: 'stdio' | 'http'
            command?: string
            args?: string[]
            env?: Record<string, string>
            url?: string
            disabledTools?: string[]
          }
        >
      | undefined,
    workdir,
    ...((env.disableAutoSessionTitle ?? globalConfig.disableAutoSessionTitle) !== undefined
      ? { disableAutoSessionTitle: env.disableAutoSessionTitle ?? globalConfig.disableAutoSessionTitle }
      : {}),
    // Pass client-workspace to ACP server for session path normalization
    ...(clientWorkspace ? { clientWorkspace: clientWorkspace } : {}),
    ...(serverWorkspace ? { serverWorkspace: serverWorkspace } : {}),
  }

  await createAcpServer(config)
}
