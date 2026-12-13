// "Sign in with Paubox": the MCP server sends the user to the approval page on
// next.paubox.com, then redeems the one-time code IAM returns for a new API key.
import { createHash, randomBytes } from 'crypto'
import { defaultProvider } from '@aws-sdk/credential-provider-node'
import { Hash } from '@smithy/hash-node'
import { SignatureV4 } from '@smithy/signature-v4'
import { beginPauboxCall } from './client-identity'

export type SignInClient = 'claude' | 'chatgpt' | 'cursor' | 'local'

export interface SignInConfig {
  approvalUrl: string
  iamUrl: string
}

export const SIGN_IN_COOKIE = '__Host-paubox-mcp-sign-in'
export const MCP_CLIENT_ID = 'paubox-mcp'

// Offered only when both are set, so the code can ship before IAM and the
// approval page are live.
export function signInConfig(): SignInConfig | null {
  const approvalUrl = process.env.PAUBOX_SIGN_IN_APPROVAL_URL
  const iamUrl = process.env.PAUBOX_IAM_URL
  if (!approvalUrl || !iamUrl) return null
  return { approvalUrl, iamUrl: iamUrl.replace(/\/+$/, '') }
}

export function newPkcePair(): { verifier: string; challenge: string } {
  const verifier = randomBytes(32).toString('base64url')
  return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') }
}

export function newState(): string {
  return randomBytes(32).toString('base64url')
}

/**
 * With `callbackUrl`, ADR-054's standard request, which non-admins can approve
 * too; the approval page refuses it unless the URL is exactly its configured
 * MCP callback. `client` goes either way: a page whose own flag is off (or
 * whose Flagr is down) reads today's request from it and still issues a key.
 */
export function buildApprovalUrl(
  config: SignInConfig,
  client: SignInClient,
  codeChallenge: string,
  state: string,
  callbackUrl?: string,
): string {
  const url = new URL(config.approvalUrl)
  url.searchParams.set('client', client)
  if (callbackUrl) {
    url.searchParams.set('client_id', MCP_CLIENT_ID)
    url.searchParams.set('mcp_host', client)
    url.searchParams.set('redirect_uri', callbackUrl)
    url.searchParams.set('response_type', 'code')
    url.searchParams.set('code_challenge_method', 'S256')
  }
  url.searchParams.set('code_challenge', codeChallenge)
  url.searchParams.set('state', state)
  return url.toString()
}

export function signInCookie(value: string, maxAgeSeconds: number): string {
  return `${SIGN_IN_COOKIE}=${value}; Path=/; Max-Age=${maxAgeSeconds}; HttpOnly; Secure; SameSite=Lax`
}

// IAM's service-caller check verifies this region, as adminAPI's ServiceAuth does.
const STS_REGION = 'us-west-2'
type Credentials = ConstructorParameters<typeof SignatureV4>[0]['credentials']
let defaultCredentials: Credentials | undefined

/**
 * The `x-aws-auth` value IAM's service routes accept: a presigned STS
 * GetCallerIdentity URL, which IAM calls to learn this task's role.
 */
export async function stsAuthHeader(
  credentials: Credentials = (defaultCredentials ??= defaultProvider()),
): Promise<string> {
  const hostname = `sts.${STS_REGION}.amazonaws.com`
  const signer = new SignatureV4({
    service: 'sts',
    region: STS_REGION,
    credentials,
    sha256: Hash.bind(null, 'sha256'),
  })
  const signed = await signer.presign(
    {
      method: 'GET',
      protocol: 'https:',
      hostname,
      path: '/',
      query: { Action: 'GetCallerIdentity', Version: '2011-06-15' },
      headers: { host: hostname },
    },
    { expiresIn: 300 },
  )
  const query = new URLSearchParams()
  for (const [name, value] of Object.entries(signed.query ?? {})) {
    for (const one of [value].flat()) if (one != null) query.append(name, one)
  }
  return `https://${hostname}/?${query}`
}

const REDEEM_TIMEOUT_MS = 10_000

/**
 * Trade a one-time code from the approval page for the API key IAM creates.
 * Every failure is ours to report: state and the cookie already stop stale or
 * replayed codes, so even IAM's invalid_grant points at a bug.
 */
export async function redeemGrant(
  config: SignInConfig,
  code: string,
  codeVerifier: string,
): Promise<string> {
  const url = `${config.iamUrl}/v2/api_key_grants/redeem`
  const { headers: identity, call } = beginPauboxCall('http', 'POST', url)
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      ...identity,
      'content-type': 'application/json',
      'x-aws-auth': await stsAuthHeader(),
    },
    body: JSON.stringify({ code, code_verifier: codeVerifier }),
    signal: AbortSignal.timeout(REDEEM_TIMEOUT_MS),
  })
  if (!res.ok) {
    await res.body?.cancel()
    throw new Error(`IAM redeem failed with ${res.status} (request ${call.requestId})`)
  }
  const body = (await res.json().catch(() => null)) as { api_key?: unknown } | null
  if (typeof body?.api_key !== 'string' || !body.api_key) {
    throw new Error('IAM redeem response has no api_key')
  }
  return body.api_key
}
