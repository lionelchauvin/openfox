import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { rm, readFile, writeFile, mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { generateKeyPairSync, createHash, createVerify, publicEncrypt, constants } from 'node:crypto'

const TEST_DIR = join(tmpdir(), `openfox-login-test-${Date.now()}`)

const passwordMock = vi.hoisted(() => vi.fn())

vi.mock('./paths.js', () => ({
  getGlobalConfigDir: () => TEST_DIR,
  getGlobalConfigPath: () => join(TEST_DIR, 'config.json'),
  getAuthConfigPath: () => join(TEST_DIR, 'auth.json'),
  getAuthKeyPath: () => join(TEST_DIR, 'auth.key'),
  getAcpLoginClaimPath: () => join(TEST_DIR, 'acp-login-claim.json'),
}))

vi.mock('@clack/prompts', () => ({
  password: (...args: unknown[]) => passwordMock(...args),
  isCancel: () => false,
  cancel: vi.fn(),
}))

const { publicKey, privateKey } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' },
})

function encryptPassword(password: string): string {
  return publicEncrypt(
    { key: publicKey, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' },
    Buffer.from(password),
  ).toString('base64')
}

function verifyTokenAgainstPassword(token: string, passwordValue: string, key: string): boolean {
  const passwordHash = createHash('sha256').update(passwordValue).digest('hex')
  const verifier = createVerify('SHA256')
  verifier.update(passwordHash)
  verifier.end()
  return verifier.verify(key, token, 'base64')
}

async function readClaim(): Promise<{ token: string; expiresAt: number }> {
  const raw = await readFile(join(TEST_DIR, 'acp-login-claim.json'), 'utf-8')
  return JSON.parse(raw) as { token: string; expiresAt: number }
}

describe('cli/login', () => {
  beforeEach(async () => {
    vi.resetModules()
    passwordMock.mockReset()
    await rm(TEST_DIR, { recursive: true, force: true })
    await mkdir(TEST_DIR, { recursive: true })
  })

  afterEach(async () => {
    vi.restoreAllMocks()
    await rm(TEST_DIR, { recursive: true, force: true })
  })

  it('sets a password and writes a verifiable login claim when none is configured', async () => {
    passwordMock.mockResolvedValue('secret')
    const { runLoginCommand } = await import('./login.js')

    await runLoginCommand('production')

    const authRaw = await readFile(join(TEST_DIR, 'auth.json'), 'utf-8')
    const auth = JSON.parse(authRaw) as { strategy: string; encryptedPassword: string | null }
    expect(auth.strategy).toBe('network')
    expect(auth.encryptedPassword).toBeTruthy()

    const storedKey = await readFile(join(TEST_DIR, 'auth.key'), 'utf-8')
    const claim = await readClaim()
    expect(claim.expiresAt).toBeGreaterThan(Date.now())
    expect(verifyTokenAgainstPassword(claim.token, 'secret', storedKey)).toBe(true)
  })

  it('verifies the stored password and writes a claim on success', async () => {
    await writeFile(
      join(TEST_DIR, 'auth.json'),
      JSON.stringify({ strategy: 'network', encryptedPassword: encryptPassword('secret') }),
    )
    await writeFile(join(TEST_DIR, 'auth.key'), privateKey)
    passwordMock.mockResolvedValue('secret')
    const { runLoginCommand } = await import('./login.js')

    await runLoginCommand('production')

    const claim = await readClaim()
    expect(verifyTokenAgainstPassword(claim.token, 'secret', privateKey)).toBe(true)
  })

  it('exits without writing a claim when the password is wrong', async () => {
    await writeFile(
      join(TEST_DIR, 'auth.json'),
      JSON.stringify({ strategy: 'network', encryptedPassword: encryptPassword('secret') }),
    )
    await writeFile(join(TEST_DIR, 'auth.key'), privateKey)
    passwordMock.mockResolvedValue('wrong')
    vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
      throw new Error(`process.exit(${code})`)
    }) as never)
    const { runLoginCommand } = await import('./login.js')

    await expect(runLoginCommand('production')).rejects.toThrow('process.exit(1)')

    await expect(readFile(join(TEST_DIR, 'acp-login-claim.json'))).rejects.toThrow()
  })
})
