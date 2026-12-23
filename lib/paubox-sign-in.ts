// "Sign in with Paubox": the MCP server sends the user to the approval page on
// next.paubox.com, then redeems the one-time code IAM returns for a new API key.
import { createHash, randomBytes } from 'crypto'
import { defaultProvider } from '@aws-sdk/credential-provider-node'
import { Hash } from '@smithy/hash-node'
import { SignatureV4 } from '@smithy/signature-v4'
import { beginPauboxCall } from './client-identity'

// `vercel` is never a callback: it names the approval page for the Vercel integration's own flow.
export type SignInClient = 'claude' | 'chatgpt' | 'cursor' | 'perplexity' | 'gemini' | 'local' | 'vercel'

// Exact matches, plus one pattern pinned to chatgpt.com: /register accepts any client,
// so an open pattern here would let anyone point a real Paubox consent flow at their own callback.
// The client named on the approval page comes from here, never from /register.
const ALLOWED_REDIRECT_URIS = new Map<string, SignInClient>([
  ['https://claude.ai/api/mcp/auth_callback', 'claude'],
  // Claude Code in the Claude desktop app.
  ['claude://claude.ai/mcp-auth-callback/sdk', 'claude'],
  // ChatGPT's fixed callback; the OpenAI plugin portal sends the per-connector one below.
  ['https://chatgpt.com/connector_platform_oauth_redirect', 'chatgpt'],
  ['https://www.cursor.com/agents/mcp/oauth/callback', 'cursor'],
  // Every callback Perplexity lists at https://www.perplexity.ai/.well-known/mcp-client.json.
  ['https://www.perplexity.ai/rest/connections/oauth_callback', 'perplexity'],
  ['https://www.perplexity.com/rest/connections/oauth_callback', 'perplexity'],
  ['https://enterprise.perplexity.ai/rest/connections/oauth_callback', 'perplexity'],
  ['https://enterprise.perplexity.com/rest/connections/oauth_callback', 'perplexity'],
  ['https://staging.perplexity.ai/rest/connections/oauth_callback', 'perplexity'],
  ['https://staging.perplexity.com/rest/connections/oauth_callback', 'perplexity'],
  ['https://testing.perplexity.ai/rest/connections/oauth_callback', 'perplexity'],
  ['https://testing.perplexity.com/rest/connections/oauth_callback', 'perplexity'],
  // Gemini Enterprise's custom MCP server connector.
  ['https://vertexaisearch.cloud.google.com/oauth-redirect', 'gemini'],
])

// Matched on the raw string, so a port, user info, query, dot segment or percent-encoding never passes.
const CHATGPT_CONNECTOR_REDIRECT = /^https:\/\/chatgpt\.com\/connector\/oauth\/[A-Za-z0-9_-]{1,64}$/

export function allowlistedClient(uri: string): SignInClient | undefined {
  return ALLOWED_REDIRECT_URIS.get(uri) ?? (CHATGPT_CONNECTOR_REDIRECT.test(uri) ? 'chatgpt' : undefined)
}

export interface SignInConfig {
  approvalUrl: string
  iamUrl: string
}

export const SIGN_IN_COOKIE = '__Host-paubox-mcp-sign-in'

/**
 * Called at startup: with one alone, the paste-a-key form comes back and no key
 * is checked or revoked, so a half-configured deploy must not serve.
 */
export function checkSignInEnv(env: NodeJS.ProcessEnv = process.env): void {
  if (!env.PAUBOX_SIGN_IN_APPROVAL_URL !== !env.PAUBOX_IAM_URL) {
    throw new Error('Set both PAUBOX_SIGN_IN_APPROVAL_URL and PAUBOX_IAM_URL, or neither')
  }
}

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

export function buildApprovalUrl(
  config: SignInConfig,
  client: SignInClient,
  codeChallenge: string,
  state: string,
  vercelTeam?: string,
): string {
  const url = new URL(config.approvalUrl)
  url.searchParams.set('client', client)
  url.searchParams.set('code_challenge', codeChallenge)
  url.searchParams.set('state', state)
  if (vercelTeam) url.searchParams.set('vercel_team', vercelTeam)
  // An approval page that doesn't know this ignores it and returns an API key's code.
  // Vercel always gets a key: the deployed app holds it.
  if (client !== 'vercel' && process.env.PAUBOX_OAUTH_CONNECTIONS === 'true') {
    url.searchParams.set('grant', 'connection')
  }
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
  /** The Vercel installation the key is for, so uninstalling can revoke it. */
  externalRef?: string,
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
    body: JSON.stringify({ code, code_verifier: codeVerifier, ...(externalRef ? { external_ref: externalRef } : {}) }),
    redirect: 'error',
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

/**
 * Revoke every authorized app IAM created for this Vercel installation. IAM answers
 * 204 whether or not one matched, so Vercel's webhook retries are harmless.
 */
export async function revokeVercelInstallation(config: SignInConfig, installationId: string): Promise<void> {
  const url = `${config.iamUrl}/v2/authorized_apps/revoke`
  const { headers: identity, call } = beginPauboxCall('http', 'POST', url)
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      ...identity,
      'content-type': 'application/json',
      'x-aws-auth': await stsAuthHeader(),
    },
    body: JSON.stringify({ client: 'vercel', external_ref: installationId }),
    redirect: 'error',
    signal: AbortSignal.timeout(REDEEM_TIMEOUT_MS),
  })
  await res.body?.cancel()
  if (!res.ok) throw new Error(`IAM revoke failed with ${res.status} (request ${call.requestId})`)
}
