// IAM connection tokens (ADR-054 §8): redeem, refresh and revoke at IAM's
// /oauth/token and /oauth/revoke as the confidential client `paubox-mcp`,
// proven by this task's STS identity. No token goes into an error or a log.
import { beginPauboxCall } from './client-identity'
import type { ConnectionTokens } from './oauth-jwt'
import { MCP_CLIENT_ID, signInConfig, stsAuthHeader, type SignInConfig } from './paubox-sign-in'

/** Sign-in's config while connection tokens are on; off unless PAUBOX_CONNECTION_TOKENS=true. */
export function connectionsConfig(): SignInConfig | null {
  return process.env.PAUBOX_CONNECTION_TOKENS === 'true' ? signInConfig() : null
}

// Ours stop a minute before IAM's, so a request in flight never carries an expired one.
const EXPIRY_MARGIN_SECONDS = 60
const TIMEOUT_MS = 10_000
// IAM answers a second use of a refresh token within this window with
// invalid_grant and keeps the connection; later reuse revokes it.
export const REFRESH_REUSE_WINDOW_MS = 60_000

export type TokenResult =
  | { ok: true; tokens: ConnectionTokens }
  // invalid_grant: the connection is gone, sign in again. unavailable: retry later.
  | { ok: false; error: 'invalid_grant' | 'unavailable'; detail: string }

async function postToIam(
  config: SignInConfig,
  path: '/oauth/token' | '/oauth/revoke',
  form: Record<string, string>,
): Promise<{ res: Response; requestId: string }> {
  const url = `${config.iamUrl}${path}`
  const { headers: identity, call } = beginPauboxCall('http', 'POST', url)
  const res = await fetch(url, {
    method: 'POST',
    headers: { ...identity, 'x-aws-auth': await stsAuthHeader() },
    body: new URLSearchParams({ client_id: MCP_CLIENT_ID, ...form }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  })
  return { res, requestId: call.requestId }
}

async function tokenRequest(config: SignInConfig, form: Record<string, string>): Promise<TokenResult> {
  let res: Response
  let requestId: string
  try {
    ;({ res, requestId } = await postToIam(config, '/oauth/token', form))
  } catch (err) {
    return { ok: false, error: 'unavailable', detail: `IAM /oauth/token unreachable: ${(err as Error).message}` }
  }
  const body = (await res.json().catch(() => null)) as Record<string, unknown> | null
  const { access_token, refresh_token, expires_in, refresh_token_expires_in } = body ?? {}
  if (
    res.ok &&
    typeof access_token === 'string' &&
    typeof refresh_token === 'string' &&
    typeof expires_in === 'number' &&
    typeof refresh_token_expires_in === 'number'
  ) {
    // IAM caps both at the connection's end: one that ends within the margin is over.
    if (refresh_token_expires_in <= EXPIRY_MARGIN_SECONDS) {
      return { ok: false, error: 'invalid_grant', detail: `IAM connection ends in ${refresh_token_expires_in}s` }
    }
    const now = Math.floor(Date.now() / 1000)
    return {
      ok: true,
      tokens: {
        accessToken: access_token,
        accessExpiresAt: now + expires_in - EXPIRY_MARGIN_SECONDS,
        refreshToken: refresh_token,
        refreshExpiresAt: now + refresh_token_expires_in - EXPIRY_MARGIN_SECONDS,
      },
    }
  }
  const code = typeof body?.error === 'string' ? body.error : 'no error code'
  return {
    ok: false,
    // invalid_client (our role isn't allowed, or STS failed) is ours to fix, not a sign-out.
    error: res.status === 400 && code === 'invalid_grant' ? 'invalid_grant' : 'unavailable',
    detail: `IAM /oauth/token answered ${res.status} ${code} (request ${requestId})`,
  }
}

/** Trade the approval page's `connection_code` for the connection's first token pair. */
export async function redeemConnection(
  config: SignInConfig,
  code: string,
  codeVerifier: string,
): Promise<ConnectionTokens> {
  const result = await tokenRequest(config, {
    grant_type: 'authorization_code',
    code,
    code_verifier: codeVerifier,
  })
  if (!result.ok) throw new Error(result.detail)
  return result.tokens
}

// ponytail: per process. A client retrying or racing a refresh on this task gets
// the first answer again; on another ECS task it gets IAM's invalid_grant and
// signs in again. A shared store (or sticky sessions) if that bites.
const refreshes = new Map<string, { result: Promise<TokenResult>; until: number }>()

/** A new pair for a single-use refresh token, asked of IAM at most once per window. */
export function refreshConnection(config: SignInConfig, refreshToken: string): Promise<TokenResult> {
  const now = Date.now()
  for (const [token, entry] of refreshes) if (entry.until <= now) refreshes.delete(token)
  const cached = refreshes.get(refreshToken)
  if (cached) return cached.result

  const entry = {
    result: tokenRequest(config, { grant_type: 'refresh_token', refresh_token: refreshToken }),
    until: Infinity,
  }
  refreshes.set(refreshToken, entry)
  // Only a success is kept: IAM didn't use up the token on a failure, so a retry may ask again.
  void entry.result.then((result) => {
    if (result.ok) entry.until = Date.now() + REFRESH_REUSE_WINDOW_MS
    else refreshes.delete(refreshToken)
  })
  return entry.result
}

/** Ends the whole connection at IAM, given either of its tokens. */
export async function revokeConnection(config: SignInConfig, token: string): Promise<void> {
  const { res, requestId } = await postToIam(config, '/oauth/revoke', { token })
  await res.body?.cancel()
  if (!res.ok) throw new Error(`IAM /oauth/revoke answered ${res.status} (request ${requestId})`)
}
