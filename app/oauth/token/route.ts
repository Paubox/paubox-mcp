import { createHash } from 'crypto'
import * as Sentry from '@sentry/nextjs'
import { connectionsConfig, refreshConnection } from '../../../lib/iam-connections'
import {
  consumeRefreshToken,
  isAuthCodeConsumed,
  issueTokens,
  markAuthCodeConsumed,
  verifyAuthCode,
} from '../../../lib/oauth-jwt'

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

function errorJson(error: string, description: string, status = 400): Response {
  return Response.json(
    { error, error_description: description },
    { status, headers: NO_STORE_HEADERS },
  )
}

function tokenResponse(tokens: Awaited<ReturnType<typeof issueTokens>>): Response {
  return Response.json(
    {
      access_token: tokens.accessToken,
      token_type: 'bearer',
      expires_in: tokens.expiresIn,
      refresh_token: tokens.refreshToken,
    },
    { headers: NO_STORE_HEADERS },
  )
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

    return tokenResponse(await issueTokens(authCodePayload.apiKey, authCodePayload.connection))
  }

  if (grantType === 'refresh_token') {
    const refreshTokenParam = body.get('refresh_token')
    if (!refreshTokenParam) return errorJson('invalid_request', 'Missing refresh_token')

    const creds = await consumeRefreshToken(refreshTokenParam)
    if (!creds) {
      return errorJson('invalid_grant', 'Refresh token is invalid or expired', 401)
    }

    // With connection tokens off, the key alone, as before they existed.
    const iamRefreshToken = creds.connectionRefreshToken
    const config = iamRefreshToken ? connectionsConfig() : null
    if (!iamRefreshToken || !config) {
      if (!creds.apiKey) return errorJson('invalid_grant', 'Refresh token is invalid or expired', 401)
      return tokenResponse(await issueTokens(creds.apiKey))
    }

    // Our refresh tokens are stateless, so the IAM refresh happens here, once
    // per client refresh; never during a tool call, which would use up the
    // single-use token the client still holds.
    const result = await refreshConnection(config, iamRefreshToken)
    if (!result.ok) {
      if (result.error === 'invalid_grant') {
        return errorJson('invalid_grant', 'Your Paubox connection was revoked or has expired. Connect again.', 401)
      }
      Sentry.captureMessage(result.detail, 'warning')
      // Unless IAM's answer was lost after it committed, the refresh token is
      // unused: keep it for the next refresh, and keep the key's tools, which
      // never needed IAM, working meanwhile.
      if (creds.apiKey) {
        return tokenResponse(
          await issueTokens(creds.apiKey, { refreshToken: iamRefreshToken, refreshExpiresAt: creds.expiresAt }),
        )
      }
      return errorJson('temporarily_unavailable', 'Paubox could not refresh your connection. Try again shortly.', 503)
    }
    return tokenResponse(await issueTokens(creds.apiKey, result.tokens))
  }

  return errorJson(
    'unsupported_grant_type',
    'Only authorization_code and refresh_token are supported',
  )
}
