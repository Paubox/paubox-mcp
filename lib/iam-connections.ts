// OAuth connections: IAM issues a token for the user who approved, in place of
// an API key. This server redeems, refreshes and revokes them as `paubox-mcp`,
// proven by its STS identity. No token goes into an error or a log.
import { beginPauboxCall } from './client-identity'
import { stsAuthHeader, type SignInConfig } from './paubox-sign-in'

const CLIENT_ID = 'paubox-mcp'
// Ours stop a minute before IAM's, so a request in flight never carries an expired one.
const EXPIRY_MARGIN_SECONDS = 60
const TIMEOUT_MS = 10_000
const TOKEN_PREFIXES = ['pbca_', 'pbcr_']

/** Expiries are epoch seconds. */
export interface ConnectionTokens {
  accessToken: string
  accessExpiresAt: number
  refreshToken: string
  refreshExpiresAt: number
}

export type TokenResult =
  | { ok: true; tokens: ConnectionTokens }
  // invalid_grant: the connection is over, sign in again. unavailable: retry later.
  | { ok: false; error: 'invalid_grant' | 'unavailable'; detail: string }

export function isConnectionToken(credential: string): boolean {
  return TOKEN_PREFIXES.some((prefix) => credential.startsWith(prefix))
}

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
    body: new URLSearchParams({ client_id: CLIENT_ID, ...form }),
    redirect: 'error',
    signal: AbortSignal.timeout(TIMEOUT_MS),
  })
  return { res, requestId: call.requestId }
}

async function requestTokens(config: SignInConfig, form: Record<string, string>): Promise<TokenResult> {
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

export async function redeemConnection(
  config: SignInConfig,
  code: string,
  codeVerifier: string,
): Promise<ConnectionTokens> {
  const result = await requestTokens(config, {
    grant_type: 'authorization_code',
    code,
    code_verifier: codeVerifier,
  })
  if (!result.ok) throw new Error(result.detail)
  return result.tokens
}

/** IAM answers a retry within a minute with its own pair, whichever task asks. */
export function refreshConnection(config: SignInConfig, refreshToken: string): Promise<TokenResult> {
  return requestTokens(config, { grant_type: 'refresh_token', refresh_token: refreshToken })
}

/** Ends the whole connection, given either of its tokens. */
export async function revokeConnection(config: SignInConfig, token: string): Promise<'done' | 'failed'> {
  try {
    const { res } = await postToIam(config, '/oauth/revoke', { token })
    await res.body?.cancel()
    return res.ok ? 'done' : 'failed'
  } catch {
    return 'failed'
  }
}
