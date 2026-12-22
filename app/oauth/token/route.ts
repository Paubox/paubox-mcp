import { createHash } from 'crypto'
import * as Sentry from '@sentry/nextjs'
import {
  ACCESS_TOKEN_TTL_SECONDS,
  type ConnectionState,
  consumeRefreshToken,
  isAuthCodeConsumed,
  issueRefreshToken,
  markAuthCodeConsumed,
  nowSeconds,
  signAccessToken,
  verifyAuthCode,
} from '../../../lib/oauth-jwt'
import { refreshConnection } from '../../../lib/iam-connections'
import { checkApiKey } from '../../../lib/iam-keys'
import { allowlistedClient, signInConfig } from '../../../lib/paubox-sign-in'

// RFC 6749 §5.1 / OAuth 2.1: any response containing tokens (or token errors)
// must be uncacheable.
const NO_STORE_HEADERS = {
  'Cache-Control': 'no-store',
  'Pragma': 'no-cache',
} as const

function verifyPKCE(codeVerifier: string, codeChallenge: string): boolean {
  const digest = createHash('sha256').update(codeVerifier).digest()
  const computed = digest.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=/g, '')
  return computed === codeChallenge
}

const CONNECTION_ENDED = 'This Paubox connection was revoked or has expired. Connect again.'

function errorJson(error: string, description: string, status = 400): Response {
  return Response.json(
    { error, error_description: description },
    { status, headers: NO_STORE_HEADERS },
  )
}

function tokenResponse(accessToken: string, refreshToken: string, expiresIn: number): Response {
  return Response.json(
    {
      access_token: accessToken,
      token_type: 'bearer',
      expires_in: expiresIn,
      refresh_token: refreshToken,
    },
    { headers: NO_STORE_HEADERS },
  )
}

// ADR-054 §6: every grant asks IAM about the key, so a revoked app signs in
// again and its token lists only the tools its scopes can use.
async function issueTokens(
  apiKey: string,
  lastScopes?: string[],
  client?: string,
  connection?: ConnectionState,
): Promise<Response> {
  const check = await checkApiKey(apiKey)
  if (check.kind === 'revoked') {
    return errorJson('invalid_grant', connection ? CONNECTION_ENDED : 'The Paubox API key for this connection was revoked or deleted. Connect again.', 401)
  }
  // When IAM can't say, keep the scopes the connection already had, so its tool list holds steady.
  const scopes = check.kind === 'live' ? check.scopes : lastScopes
  const now = nowSeconds()
  const expiresAt = Math.min(now + ACCESS_TOKEN_TTL_SECONDS, connection?.accessExpiresAt ?? Infinity)
  return tokenResponse(
    await signAccessToken({ apiKey, scopes, client }, expiresAt),
    await issueRefreshToken(apiKey, scopes, client, connection),
    Math.max(0, expiresAt - now),
  )
}

async function refreshThroughIam(refreshToken: string, scopes?: string[], client?: string): Promise<Response> {
  const config = signInConfig()
  const result = config
    ? await refreshConnection(config, refreshToken)
    : ({ ok: false, error: 'unavailable', detail: 'PAUBOX_IAM_URL is not set' } as const)
  if (!result.ok && result.error === 'invalid_grant') return errorJson('invalid_grant', CONNECTION_ENDED, 401)
  if (!result.ok) {
    Sentry.captureMessage(result.detail, 'warning')
    return errorJson('temporarily_unavailable', 'Paubox could not refresh this connection. Try again.', 503)
  }
  const { accessToken, ...connection } = result.tokens
  return issueTokens(accessToken, scopes, client, connection)
}

export async function POST(request: Request) {
  let body: URLSearchParams
  try {
    body = new URLSearchParams(await request.text())
  } catch {
    return errorJson('invalid_request', 'Could not parse request body')
  }

  const grantType = body.get('grant_type')

  if (grantType === 'authorization_code') {
    const code = body.get('code')
    const codeVerifier = body.get('code_verifier')
    const redirectUri = body.get('redirect_uri')

    if (!code) return errorJson('invalid_request', 'Missing code')
    if (!codeVerifier) return errorJson('invalid_request', 'Missing code_verifier')
    if (!redirectUri) return errorJson('invalid_request', 'Missing redirect_uri')

    let authCodePayload
    try {
      authCodePayload = await verifyAuthCode(code)
    } catch {
      return errorJson('invalid_grant', 'Authorization code is invalid or expired', 401)
    }

    // OAuth 2.1 §4.1.2: authorization codes MUST be single-use.
    if (isAuthCodeConsumed(authCodePayload.jti)) {
      return errorJson('invalid_grant', 'Authorization code has already been used', 401)
    }

    if (!verifyPKCE(codeVerifier, authCodePayload.codeChallenge)) {
      return errorJson('invalid_grant', 'PKCE verification failed', 401)
    }

    if (redirectUri !== authCodePayload.redirectUri) {
      return errorJson('invalid_grant', 'redirect_uri mismatch', 401)
    }

    markAuthCodeConsumed(authCodePayload.jti)

    return issueTokens(
      authCodePayload.apiKey,
      authCodePayload.scopes,
      allowlistedClient(authCodePayload.redirectUri),
      authCodePayload.connection,
    )
  }

  if (grantType === 'refresh_token') {
    const refreshTokenParam = body.get('refresh_token')
    if (!refreshTokenParam) return errorJson('invalid_request', 'Missing refresh_token')

    const creds = await consumeRefreshToken(refreshTokenParam)
    if (!creds) {
      return errorJson('invalid_grant', 'Refresh token is invalid or expired', 401)
    }

    if (creds.connectionRefreshToken) {
      return refreshThroughIam(creds.connectionRefreshToken, creds.scopes, creds.client)
    }
    return issueTokens(creds.apiKey, creds.scopes, creds.client)
  }

  return errorJson(
    'unsupported_grant_type',
    'Only authorization_code and refresh_token are supported',
  )
}
