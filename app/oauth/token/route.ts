import { createHash } from 'crypto'
import {
  ACCESS_TOKEN_TTL_SECONDS,
  consumeRefreshToken,
  isAuthCodeConsumed,
  issueRefreshToken,
  markAuthCodeConsumed,
  signAccessToken,
  verifyAuthCode,
} from '../../../lib/oauth-jwt'
import { checkApiKey } from '../../../lib/iam-keys'
import { allowlistedClient } from '../../../lib/paubox-sign-in'
import { readCappedBody } from '../../../lib/read-capped-body'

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

// A token request is a handful of form fields: a code or refresh token, a PKCE
// verifier and a redirect URI. The endpoint is unauthenticated, so cap the body
// rather than buffer and parse whatever an anonymous caller sends.
const MAX_BODY_BYTES = 16 * 1024

function errorJson(error: string, description: string, status = 400): Response {
  return Response.json(
    { error, error_description: description },
    { status, headers: NO_STORE_HEADERS },
  )
}

function tokenResponse(accessToken: string, refreshToken: string): Response {
  return Response.json(
    {
      access_token: accessToken,
      token_type: 'bearer',
      expires_in: ACCESS_TOKEN_TTL_SECONDS,
      refresh_token: refreshToken,
    },
    { headers: NO_STORE_HEADERS },
  )
}

// ADR-054 §6: every grant asks IAM about the key, so a revoked app signs in
// again and its token lists only the tools its scopes can use.
async function issueTokens(apiKey: string, lastScopes?: string[], client?: string): Promise<Response> {
  const check = await checkApiKey(apiKey)
  if (check.kind === 'revoked') {
    return errorJson('invalid_grant', 'The Paubox API key for this connection was revoked or deleted. Connect again.', 401)
  }
  // When IAM can't say, keep the scopes the connection already had, so its tool list holds steady.
  const scopes = check.kind === 'live' ? check.scopes : lastScopes
  return tokenResponse(await signAccessToken({ apiKey, scopes, client }), await issueRefreshToken(apiKey, scopes, client))
}

export async function POST(request: Request) {
  let body: URLSearchParams
  try {
    const text = await readCappedBody(request, MAX_BODY_BYTES)
    if (text === null) return errorJson('invalid_request', 'Request body too large', 413)
    body = new URLSearchParams(text)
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

    return issueTokens(authCodePayload.apiKey, authCodePayload.scopes, allowlistedClient(authCodePayload.redirectUri))
  }

  if (grantType === 'refresh_token') {
    const refreshTokenParam = body.get('refresh_token')
    if (!refreshTokenParam) return errorJson('invalid_request', 'Missing refresh_token')

    const creds = await consumeRefreshToken(refreshTokenParam)
    if (!creds) {
      return errorJson('invalid_grant', 'Refresh token is invalid or expired', 401)
    }

    return issueTokens(creds.apiKey, creds.scopes, creds.client)
  }

  return errorJson(
    'unsupported_grant_type',
    'Only authorization_code and refresh_token are supported',
  )
}
