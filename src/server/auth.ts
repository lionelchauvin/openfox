import { readFile, writeFile, mkdir, rm } from 'node:fs/promises'
import { dirname } from 'node:path'
import { createHash, privateDecrypt, createPublicKey, constants } from 'node:crypto'
import {
  getAuthConfigPath as getSharedAuthConfigPath,
  getAuthKeyPath as getSharedAuthKeyPath,
  getAcpLoginClaimPath,
} from '../cli/paths.js'
import { getRuntimeConfig } from './runtime-config.js'
import type { Mode } from '../cli/main.js'

function getAuthMode(): Mode {
  const configDir = getRuntimeConfig()
  return configDir.mode === 'development' ? 'development' : configDir.mode === 'test' ? 'test' : 'production'
}

function getAuthConfigPath(): string {
  return getSharedAuthConfigPath(getAuthMode())
}

function getKeyPath(): string {
  return getSharedAuthKeyPath(getAuthMode())
}

export interface AuthConfig {
  strategy: 'local' | 'network'
  encryptedPassword: string | null
  sessionKey?: string
}

let cachedAuth: AuthConfig | null = null
let cachedPrivateKey: string | null = null

export function resetAuthCache(): void {
  cachedAuth = null
  cachedPrivateKey = null
}

async function loadPrivateKey(): Promise<string> {
  if (cachedPrivateKey) {
    return cachedPrivateKey
  }

  const keyPath = getKeyPath()
  const keyDir = dirname(keyPath)

  try {
    cachedPrivateKey = await readFile(keyPath, 'utf-8')
    return cachedPrivateKey
  } catch {
    const { privateKey } = await import('node:crypto').then((c) =>
      c.generateKeyPairSync('rsa', {
        modulusLength: 2048,
        privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
        publicKeyEncoding: { type: 'spki', format: 'pem' },
      }),
    )

    await mkdir(keyDir, { recursive: true })
    await writeFile(keyPath, privateKey, { mode: 0o600 })

    cachedPrivateKey = privateKey
    return privateKey
  }
}

export async function loadServerAuthConfig(): Promise<AuthConfig | null> {
  const configDir = getRuntimeConfig()
  const isTestMode = configDir.mode === 'test'

  if (!isTestMode) {
    if (cachedAuth) {
      return cachedAuth
    }
  }

  try {
    const authPath = getAuthConfigPath()
    const data = await readFile(authPath, 'utf-8')
    const authConfig = JSON.parse(data)
    cachedAuth = authConfig
    return authConfig
  } catch {
    return null
  }
}

export function getAuthConfig(): AuthConfig | null {
  return cachedAuth
}

export function hashPassword(password: string): string {
  return createHash('sha256').update(password).digest('hex')
}

function decryptPassword(privateKey: string, encryptedPassword: string): Buffer | null {
  const data = Buffer.from(encryptedPassword, 'base64')
  try {
    return privateDecrypt({ key: privateKey, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' }, data)
  } catch {
    try {
      return privateDecrypt({ key: privateKey, padding: constants.RSA_PKCS1_PADDING }, data)
    } catch {
      try {
        const raw = privateDecrypt({ key: privateKey, padding: constants.RSA_NO_PADDING }, data)
        const start = raw[0] === 0 ? 2 : raw[0] === 2 ? 1 : -1
        if (start === -1) return null
        for (let i = start; i < raw.length; i++) {
          if (raw[i] === 0) {
            return raw.subarray(i + 1)
          }
        }
        return null
      } catch {
        return null
      }
    }
  }
}

export function requiresAuth(): boolean {
  return cachedAuth?.strategy === 'network'
}

export function hasPassword(): boolean {
  return cachedAuth?.encryptedPassword != null && cachedAuth.encryptedPassword.length > 0
}

export async function verifyPassword(password: string): Promise<boolean> {
  const encryptedPassword = cachedAuth?.encryptedPassword
  if (!encryptedPassword) return false

  const privateKey = await loadPrivateKey()

  const decrypted = decryptPassword(privateKey, encryptedPassword)
  return decrypted?.toString() === password
}

export async function tokenFromPassword(password: string): Promise<string> {
  const privateKey = await loadPrivateKey()
  const passwordHash = hashPassword(password)

  const sign = await import('node:crypto').then((c) => {
    const s = c.createSign('SHA256')
    s.update(passwordHash)
    s.end()
    return s.sign(privateKey, 'base64')
  })

  return sign
}

/**
 * Compute a fresh valid session token for the currently configured password,
 * or null when no password is configured (local mode). Used by the MCP
 * self-bootstrap so a session can connect to this very server.
 */
export async function currentSessionToken(): Promise<string | null> {
  const auth = getAuthConfig()
  if (!auth?.encryptedPassword) return null

  const privateKey = await loadPrivateKey()

  const decrypted = decryptPassword(privateKey, auth.encryptedPassword)
  if (!decrypted) return null
  return await tokenFromPassword(decrypted.toString())
}

export const ACP_LOGIN_CLAIM_TTL_MS = 10 * 60 * 1000

export interface AcpLoginClaim {
  token: string
  expiresAt: number
}

function getLoginClaimPath(): string {
  return getAcpLoginClaimPath(getAuthMode())
}

/**
 * Validate the claim written by the interactive `openfox --login` flow: the
 * token must be a valid session token for the stored password and the claim
 * must not be expired. Used to authenticate ACP connections after a terminal
 * login, since the ACP authenticate request carries no credentials field.
 */
export async function isValidLoginClaim(): Promise<boolean> {
  try {
    const raw = await readFile(getLoginClaimPath(), 'utf-8')
    const claim = JSON.parse(raw) as Partial<AcpLoginClaim>
    if (typeof claim.token !== 'string' || typeof claim.expiresAt !== 'number') {
      return false
    }
    if (claim.expiresAt < Date.now()) {
      return false
    }
    return await isValidToken(claim.token)
  } catch {
    return false
  }
}

/**
 * Delete the claim file. Called on logout so a still-valid claim cannot
 * silently re-authenticate a reconnecting client.
 */
export async function clearLoginClaim(): Promise<void> {
  try {
    await rm(getLoginClaimPath(), { force: true })
  } catch {
    // Best effort — a missing or unreadable claim is already inert
  }
}

/**
 * Validate and delete the claim in one step: a login claim is single-use, so
 * a logout followed by a reconnect cannot pick the same claim up again.
 */
export async function consumeLoginClaim(): Promise<boolean> {
  if (!(await isValidLoginClaim())) {
    return false
  }
  await clearLoginClaim()
  return true
}

export async function isValidToken(token: string): Promise<boolean> {
  if (!cachedAuth?.encryptedPassword) return false

  const privateKey = await loadPrivateKey()

  const decrypted = decryptPassword(privateKey, cachedAuth.encryptedPassword)
  if (!decrypted) return false
  const storedPassword = decrypted.toString()
  const storedHash = hashPassword(storedPassword)

  const verify = await import('node:crypto').then((c) => {
    const v = c.createVerify('SHA256')
    v.update(storedHash)
    v.end()
    return v
  })

  const publicKey = createPublicKey(privateKey).export({ type: 'spki', format: 'pem' })
  return verify.verify(publicKey, token, 'base64')
}
