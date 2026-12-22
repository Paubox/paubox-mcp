import { createHash, randomUUID } from 'crypto'
import { compactDecrypt, EncryptJWT, jwtDecrypt } from 'jose'
import type { ConnectionTokens } from './iam-connections'

/** What a connection adds beside its access token, which rides as `apiKey`. */
export type ConnectionState = Omit<ConnectionTokens, 'accessToken'>

export interface AuthCodePayload {
  type: 'auth_code'
  jti: string
  apiKey: string
  connection?: ConnectionState
  codeChallenge: string
  redirectUri: string
  /** Scopes read at sign-in, kept if IAM can't answer at the exchange; `[]` when unread. Absent for a pasted key. */
  scopes?: string[]
}

export interface AccessTokenPayload {
  type: 'access_token'
  /** The API key, or a connection's access token: the Paubox APIs take either as Bearer. */
  apiKey: string
  /** The key's scopes from IAM when the token was issued; absent when unknown. */
  scopes?: string[]
  /** The MCP client its callback maps to (claude, chatgpt, ...); absent for a localhost callback or an older token. */
  client?: string
}

export const ACCESS_TOKEN_TTL_SECONDS = 60 * 60 // 1 hour
const REFRESH_TOKEN_TTL_SECONDS = 30 * 24 * 60 * 60 // 30 days
const CONSUMED_CODE_TTL_SECONDS = 600 // 10 min (> auth code 5m exp + slack)
export const nowSeconds = () => Math.floor(Date.now() / 1000)

// SHA-256 always emits 32 bytes, so jose's A256GCM key-length requirement
// is satisfied for any non-empty JWT_SECRET — but operator entropy is the
// real bottleneck. `.env.example` documents the 32-char minimum; enforce
// it as a hard error so a misconfigured secret manager doesn't silently
// produce a brute-forceable secret.
const MIN_SECRET_BYTES = 32

// A256GCM direct encryption requires a 32-byte key. Derive it from
// JWT_SECRET via SHA-256 so any operator-supplied length still produces
// a properly sized key, with domain separation from any future use.
function getEncryptionKey(): Uint8Array {
  const secret = process.env.JWT_SECRET
  if (!secret) throw new Error('JWT_SECRET environment variable is not set')
  if (Buffer.byteLength(secret, 'utf8') < MIN_SECRET_BYTES) {
    throw new Error(
      `JWT_SECRET must be at least ${MIN_SECRET_BYTES} bytes (256 bits)`,
    )
  }
  return createHash('sha256').update(`paubox-mcp-jwe:${secret}`).digest()
}

// Auth codes ride in the redirect URL (browser history, proxy logs).
// Encrypt the payload (JWE) instead of just signing it (JWS) so the
// apiKey is not base64-decodable from a leaked URL.
export async function signAuthCode(
  payload: Omit<AuthCodePayload, 'type' | 'jti'>
): Promise<string> {
  return new EncryptJWT({ ...payload, type: 'auth_code' } as Record<string, unknown>)
    .setProtectedHeader({ alg: 'dir', enc: 'A256GCM' })
    .setJti(randomUUID())
    .setIssuedAt()
    .setExpirationTime('5m')
    .encrypt(getEncryptionKey())
}

export async function verifyAuthCode(token: string): Promise<AuthCodePayload> {
  // Pin algorithms (RFC 8725 §3.1) so the verifier never broadens its
  // accepted set if jose defaults change or getEncryptionKey is refactored.
  const { payload } = await jwtDecrypt(token, getEncryptionKey(), {
    keyManagementAlgorithms: ['dir'],
    contentEncryptionAlgorithms: ['A256GCM'],
  })
  if (payload.type !== 'auth_code') throw new Error('Invalid token type')
  if (typeof payload.jti !== 'string' || !payload.jti) throw new Error('Missing jti')
  return payload as unknown as AuthCodePayload
}

// Access tokens are encrypted (JWE) rather than signed (JWS) so the
// apiKey is not base64-decodable from a leaked Bearer header
// (Sentry capture, HAR exports, MCP client debug logs, etc.). The 1h
// `exp` bounds the JWT itself; encryption bounds the embedded credential.
export async function signAccessToken(
  payload: Omit<AccessTokenPayload, 'type'>,
  expiresAt = nowSeconds() + ACCESS_TOKEN_TTL_SECONDS,
): Promise<string> {
  return new EncryptJWT({ ...payload, type: 'access_token' } as Record<string, unknown>)
    .setProtectedHeader({ alg: 'dir', enc: 'A256GCM' })
    .setJti(randomUUID())
    .setIssuedAt()
    .setExpirationTime(expiresAt)
    .encrypt(getEncryptionKey())
}

export async function verifyAccessToken(token: string): Promise<AccessTokenPayload> {
  const { payload } = await jwtDecrypt(token, getEncryptionKey(), {
    keyManagementAlgorithms: ['dir'],
    contentEncryptionAlgorithms: ['A256GCM'],
  })
  if (payload.type !== 'access_token') throw new Error('Invalid token type')
  return payload as unknown as AccessTokenPayload
}

/** What the sign-in cookie carries between the authorize page and /oauth/callback. */
export type SignInFlow = McpSignInFlow | VercelSignInFlow

interface SignInFlowBase {
  /** PKCE verifier for the IAM grant, never sent to the browser in the clear. */
  verifier: string
  /** Our state to next.paubox.com, checked on the way back. */
  state: string
}

/** A key for a Vercel installation's projects, which /oauth/callback writes as PAUBOX_API_KEY. */
export interface VercelSignInFlow extends SignInFlowBase {
  kind: 'vercel'
  installationId: string
  projectIds: string[]
  /** Vercel's URL to finish an install; null when Configure started the flow. */
  next: string | null
}

/** Absent `kind`: a cookie sealed before Vercel flows existed. */
export interface McpSignInFlow extends SignInFlowBase {
  kind?: 'mcp'
  redirectUri: string
  /** The MCP client's own state, echoed to its callback. */
  clientState: string
  /** The MCP client's PKCE challenge, bound into the auth code we issue. */
  codeChallenge: string
  /** The client the callback maps to (claude, chatgpt, ...), named on the page after an app-link callback. */
  client?: string
}

export const SIGN_IN_TTL_SECONDS = 10 * 60

async function seal(type: string, data: object): Promise<string> {
  return new EncryptJWT({ ...data, type } as Record<string, unknown>)
    .setProtectedHeader({ alg: 'dir', enc: 'A256GCM' })
    .setIssuedAt()
    .setExpirationTime(`${SIGN_IN_TTL_SECONDS}s`)
    .encrypt(getEncryptionKey())
}

/** null for anything that is not an unexpired cookie of ours of this type. */
async function unseal<T>(type: string, token: string): Promise<T | null> {
  try {
    const { payload } = await jwtDecrypt(token, getEncryptionKey(), {
      keyManagementAlgorithms: ['dir'],
      contentEncryptionAlgorithms: ['A256GCM'],
    })
    return payload.type === type ? (payload as unknown as T) : null
  } catch {
    return null
  }
}

export const sealSignIn = (flow: SignInFlow) => seal('sign_in', flow)
export const openSignIn = (token: string) => unseal<SignInFlow>('sign_in', token)

/**
 * A Vercel installation on its way to the project picker. `verified` once Sign in with
 * Vercel showed this browser's user manages it; before that the cookie also holds that
 * sign-in's PKCE verifier and state. Install and Configure both pass through it.
 */
export interface VercelSession {
  installationId: string
  verified: boolean
  mode: 'install' | 'configure'
  /** The Deploy button's new project, checked first on install. */
  preselect?: string
  /** From installationTeam, once verified: shown on the picker and the approval page. */
  team?: string
  next: string | null
  verifier?: string
  state?: string
}

export const sealVercelSession = (session: VercelSession) => seal('vercel', session)
export const openVercelSession = (token: string) => unseal<VercelSession>('vercel', token)

// Single-use enforcement for authorization codes (OAuth 2.1 §4.1.2).
// In-memory store works for a single Node process; for multi-instance
// serverless deployments this should be backed by a shared store
// (Redis/Upstash) so a code can't be redeemed once per worker.
const consumedAuthCodes = new Map<string, number>()

function pruneConsumed(now: number) {
  for (const [jti, expiry] of consumedAuthCodes) {
    if (expiry <= now) consumedAuthCodes.delete(jti)
  }
}

export function isAuthCodeConsumed(jti: string): boolean {
  const now = Date.now()
  pruneConsumed(now)
  const expiry = consumedAuthCodes.get(jti)
  return expiry !== undefined && expiry > now
}

export function markAuthCodeConsumed(jti: string, ttlSeconds = CONSUMED_CODE_TTL_SECONDS): void {
  consumedAuthCodes.set(jti, Date.now() + ttlSeconds * 1000)
}

// Refresh tokens are JWEs (same encryption as access tokens) with credentials
// embedded and a 30-day TTL. This makes them stateless — any instance can
// verify them without a shared store, which is required when running multiple
// ECS tasks. A token itself can't be revoked; revoking the key it holds (in
// Settings, or through /oauth/revoke) ends the connection, because every
// refresh asks IAM about the key.
// `scopes` carries the key's last known scopes to the next refresh, which keeps them when IAM can't answer.
export async function issueRefreshToken(
  apiKey: string,
  scopes?: string[],
  client?: string,
  connection?: ConnectionState,
): Promise<string> {
  const expiresAt = Math.min(nowSeconds() + REFRESH_TOKEN_TTL_SECONDS, connection?.refreshExpiresAt ?? Infinity)
  return new EncryptJWT({
    apiKey,
    scopes,
    client,
    connectionRefreshToken: connection?.refreshToken,
    type: 'refresh_token',
  } as Record<string, unknown>)
    .setProtectedHeader({ alg: 'dir', enc: 'A256GCM' })
    .setJti(randomUUID())
    .setIssuedAt()
    .setExpirationTime(expiresAt)
    .encrypt(getEncryptionKey())
}

export async function consumeRefreshToken(
  token: string,
): Promise<{ apiKey: string; scopes?: string[]; client?: string; connectionRefreshToken?: string } | null> {
  try {
    const { payload } = await jwtDecrypt(token, getEncryptionKey(), {
      keyManagementAlgorithms: ['dir'],
      contentEncryptionAlgorithms: ['A256GCM'],
    })
    if (payload.type !== 'refresh_token') return null
    // Older tokens may still carry an apiUser claim; only apiKey is
    // validated and read so they keep working.
    if (typeof payload.apiKey !== 'string') return null
    const scopes = Array.isArray(payload.scopes) ? payload.scopes.filter((s): s is string => typeof s === 'string') : undefined
    const client = typeof payload.client === 'string' ? payload.client : undefined
    const connectionRefreshToken =
      typeof payload.connectionRefreshToken === 'string' ? payload.connectionRefreshToken : undefined
    return { apiKey: payload.apiKey, scopes, client, connectionRefreshToken }
  } catch {
    return null
  }
}

/**
 * The credential inside one of our access or refresh tokens, expired or not, or null
 * for anything else: an API key, or a connection's token (its refresh token when held,
 * since IAM deletes expired access tokens). Only for revocation, which can only take access away.
 */
export async function keyInToken(token: string): Promise<string | null> {
  try {
    const { plaintext } = await compactDecrypt(token, getEncryptionKey(), {
      keyManagementAlgorithms: ['dir'],
      contentEncryptionAlgorithms: ['A256GCM'],
    })
    const payload = JSON.parse(new TextDecoder().decode(plaintext))
    const ours = payload?.type === 'access_token' || payload?.type === 'refresh_token'
    if (!ours || typeof payload.apiKey !== 'string') return null
    return typeof payload.connectionRefreshToken === 'string' ? payload.connectionRefreshToken : payload.apiKey
  } catch {
    return null
  }
}
