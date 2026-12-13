import { createHash, randomUUID } from 'crypto'
import { EncryptJWT, jwtDecrypt } from 'jose'

/**
 * An IAM connection's tokens (ADR-054 §8), sealed inside our own so the MCP
 * client never sees them. Expiries are epoch seconds.
 */
export interface ConnectionTokens {
  accessToken: string
  accessExpiresAt: number
  refreshToken: string
  refreshExpiresAt: number
}

export interface AuthCodePayload {
  type: 'auth_code'
  jti: string
  apiKey?: string
  connection?: ConnectionTokens
  codeChallenge: string
  redirectUri: string
}

export interface AccessTokenPayload {
  type: 'access_token'
  apiKey?: string
  /** The connection's `pbca_` access token. */
  connectionToken?: string
}

export const ACCESS_TOKEN_TTL_SECONDS = 60 * 60 // 1 hour
const REFRESH_TOKEN_TTL_SECONDS = 30 * 24 * 60 * 60 // 30 days
const CONSUMED_CODE_TTL_SECONDS = 600 // 10 min (> auth code 5m exp + slack)
const nowSeconds = () => Math.floor(Date.now() / 1000)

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
export interface SignInFlow {
  /** PKCE verifier for the IAM grant, never sent to the browser in the clear. */
  verifier: string
  /** Our state to next.paubox.com, checked on the way back. */
  state: string
  redirectUri: string
  /** The MCP client's own state, echoed to its callback. */
  clientState: string
  /** The MCP client's PKCE challenge, bound into the auth code we issue. */
  codeChallenge: string
}

export const SIGN_IN_TTL_SECONDS = 10 * 60

export async function sealSignIn(flow: SignInFlow): Promise<string> {
  return new EncryptJWT({ ...flow, type: 'sign_in' } as Record<string, unknown>)
    .setProtectedHeader({ alg: 'dir', enc: 'A256GCM' })
    .setIssuedAt()
    .setExpirationTime(`${SIGN_IN_TTL_SECONDS}s`)
    .encrypt(getEncryptionKey())
}

/** null for anything that is not an unexpired sign-in cookie of ours. */
export async function openSignIn(token: string): Promise<SignInFlow | null> {
  try {
    const { payload } = await jwtDecrypt(token, getEncryptionKey(), {
      keyManagementAlgorithms: ['dir'],
      contentEncryptionAlgorithms: ['A256GCM'],
    })
    if (payload.type !== 'sign_in') return null
    return payload as unknown as SignInFlow
  } catch {
    return null
  }
}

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
// ECS tasks. The trade-off vs opaque tokens is that individual refresh tokens
// cannot be revoked before expiry; users can revoke access by rotating their
// Paubox API key, or a connection in Connected Apps.
export interface RefreshCredentials {
  apiKey?: string
  /** The connection's single-use `pbcr_` refresh token. */
  connectionRefreshToken?: string
  /** This refresh token's own expiry, epoch seconds. */
  expiresAt: number
}

/**
 * Our access and refresh tokens, which never outlive the IAM tokens sealed
 * inside them. A connection without its access token keeps only its refresh
 * token, for the next refresh.
 */
export async function issueTokens(
  apiKey: string | undefined,
  connection?: Partial<ConnectionTokens> & Pick<ConnectionTokens, 'refreshToken' | 'refreshExpiresAt'>,
): Promise<{ accessToken: string; refreshToken: string; expiresIn: number }> {
  const now = nowSeconds()
  const accessExpiresAt = Math.min(now + ACCESS_TOKEN_TTL_SECONDS, connection?.accessExpiresAt ?? Infinity)
  const refreshExpiresAt = Math.min(now + REFRESH_TOKEN_TTL_SECONDS, connection?.refreshExpiresAt ?? Infinity)
  const refresh: Omit<RefreshCredentials, 'expiresAt'> = { apiKey, connectionRefreshToken: connection?.refreshToken }
  return {
    accessToken: await signAccessToken({ apiKey, connectionToken: connection?.accessToken }, accessExpiresAt),
    refreshToken: await new EncryptJWT({ ...refresh, type: 'refresh_token' } as Record<string, unknown>)
      .setProtectedHeader({ alg: 'dir', enc: 'A256GCM' })
      .setJti(randomUUID())
      .setIssuedAt()
      .setExpirationTime(refreshExpiresAt)
      .encrypt(getEncryptionKey()),
    expiresIn: Math.max(0, accessExpiresAt - now),
  }
}

export async function consumeRefreshToken(token: string): Promise<RefreshCredentials | null> {
  try {
    const { payload } = await jwtDecrypt(token, getEncryptionKey(), {
      keyManagementAlgorithms: ['dir'],
      contentEncryptionAlgorithms: ['A256GCM'],
    })
    if (payload.type !== 'refresh_token') return null
    // Older tokens may still carry an apiUser claim; only apiKey and the
    // connection are read so they keep working.
    const apiKey = typeof payload.apiKey === 'string' ? payload.apiKey : undefined
    const connectionRefreshToken =
      typeof payload.connectionRefreshToken === 'string' ? payload.connectionRefreshToken : undefined
    if (!apiKey && !connectionRefreshToken) return null
    return { apiKey, connectionRefreshToken, expiresAt: payload.exp as number }
  } catch {
    return null
  }
}
