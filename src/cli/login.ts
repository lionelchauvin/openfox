import { readFile, writeFile, mkdir } from 'node:fs/promises'
import { dirname } from 'node:path'
import { createPublicKey, generateKeyPairSync } from 'node:crypto'
import { password, isCancel, cancel } from '@clack/prompts'
import type { Mode } from './main.js'
import { loadAuthConfig, saveAuthConfig, encryptPassword } from './auth.js'
import { getAuthKeyPath, getAcpLoginClaimPath } from './paths.js'
import { verifyPassword, signSessionToken } from './mcp.js'
import { ACP_LOGIN_CLAIM_TTL_MS } from '../server/auth.js'
import { cliT } from './i18n.js'

async function loadOrCreateKeyPair(mode: Mode): Promise<{ privateKey: string; publicKey: string }> {
  try {
    const privateKey = await readFile(getAuthKeyPath(mode), 'utf-8')
    const publicKey = createPublicKey(privateKey).export({ type: 'spki', format: 'pem' })
    return { privateKey, publicKey: publicKey as string }
  } catch {
    const { privateKey, publicKey } = generateKeyPairSync('rsa', {
      modulusLength: 2048,
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
      publicKeyEncoding: { type: 'spki', format: 'pem' },
    })
    await mkdir(dirname(getAuthKeyPath(mode)), { recursive: true })
    await writeFile(getAuthKeyPath(mode), privateKey, { mode: 0o600 })
    return { privateKey, publicKey }
  }
}

/**
 * Interactive login flow for ACP terminal authentication: verify (or set) the
 * server password, then write a short-lived claim file that the ACP server
 * reads to authenticate the connection — the ACP authenticate request carries
 * no credentials field, so the proof of knowledge happens here, out-of-band.
 */
export async function runLoginCommand(mode: Mode): Promise<void> {
  const auth = await loadAuthConfig(mode)
  const { privateKey, publicKey } = await loadOrCreateKeyPair(mode)

  const pwd = await password({
    message: auth?.encryptedPassword
      ? cliT({ en: 'OpenFox password:', fr: 'Mot de passe OpenFox :' })
      : cliT({ en: 'Set the OpenFox password:', fr: 'Définissez le mot de passe OpenFox :' }),
  })
  if (isCancel(pwd)) {
    cancel()
    process.exit(1)
  }
  const passwordValue = typeof pwd === 'string' ? pwd : ''

  if (auth?.encryptedPassword) {
    if (!verifyPassword(auth.encryptedPassword, privateKey, passwordValue)) {
      console.error(cliT({ en: 'Invalid password', fr: 'Mot de passe invalide' }))
      process.exit(1)
    }
  } else {
    if (!passwordValue) {
      console.error(cliT({ en: 'Password cannot be empty', fr: 'Le mot de passe ne peut pas être vide' }))
      process.exit(1)
    }
    await saveAuthConfig(mode, {
      strategy: 'network',
      encryptedPassword: encryptPassword(passwordValue, publicKey),
    })
  }

  const token = signSessionToken(privateKey, passwordValue)
  const claim = { token, expiresAt: Date.now() + ACP_LOGIN_CLAIM_TTL_MS }
  await writeFile(getAcpLoginClaimPath(mode), JSON.stringify(claim, null, 2), { mode: 0o600 })

  const minutes = Math.round(ACP_LOGIN_CLAIM_TTL_MS / 60_000)
  console.log(
    cliT({
      en: `✓ Logged in — ACP connections are authenticated for the next ${minutes} minutes`,
      fr: `✓ Connecté — les connexions ACP sont authentifiées pendant les ${minutes} prochaines minutes`,
    }),
  )
}
