// Vercel REST calls for the Paubox connectable-account integration, which puts a Paubox
// key in a Vercel team's projects as PAUBOX_API_KEY. No Vercel token is ever stored:
// each call gets a short-lived installation token from our client credentials.
import { createHmac, timingSafeEqual } from 'crypto'

export const ENV_KEY = 'PAUBOX_API_KEY'
export const INSTALLATION_ID = /^icfg_[A-Za-z0-9]{1,64}$/
const TIMEOUT_MS = 10_000
// Vercel team roles that can install and configure integrations.
const MANAGING_ROLES = new Set(['OWNER', 'MEMBER'])
// ponytail: 20 pages of 100 projects; a team past 2,000 projects sees only the newest.
const MAX_PROJECT_PAGES = 20
const MAX_MEMBER_PAGES = 20

const ENV_NAMES = ['VERCEL_CLIENT_ID', 'VERCEL_CLIENT_SECRET', 'VERCEL_APP_CLIENT_ID', 'VERCEL_APP_CLIENT_SECRET'] as const

export interface VercelConfig {
  /** The integration's own credentials. */
  clientId: string
  clientSecret: string
  /** The Sign in with Vercel app that proves who opened Configure. */
  appClientId: string
  appClientSecret: string
}

/** Called at startup: a partial set, or one without Sign in with Paubox, would offer an install that can't finish. */
export function checkVercelEnv(env: Record<string, string | undefined> = process.env): void {
  const set = ENV_NAMES.filter((name) => env[name])
  if (!set.length) return
  if (set.length !== ENV_NAMES.length) throw new Error(`Set all of ${ENV_NAMES.join(', ')}, or none`)
  if (!env.PAUBOX_SIGN_IN_APPROVAL_URL) throw new Error('The Vercel integration needs PAUBOX_SIGN_IN_APPROVAL_URL and PAUBOX_IAM_URL')
}

export function vercelConfig(): VercelConfig | null {
  const [clientId, clientSecret, appClientId, appClientSecret] = ENV_NAMES.map((name) => process.env[name])
  if (!clientId || !clientSecret || !appClientId || !appClientSecret) return null
  return { clientId, clientSecret, appClientId, appClientSecret }
}

// VERCEL_API_URL exists so tests can stand in for Vercel.
const apiBase = () => (process.env.VERCEL_API_URL ?? 'https://api.vercel.com').replace(/\/+$/, '')

function vercel(path: string, init: RequestInit = {}): Promise<Response> {
  return fetch(`${apiBase()}${path}`, { ...init, redirect: 'error', signal: AbortSignal.timeout(TIMEOUT_MS) })
}

/** Thrown for a non-2xx answer; `status` tells a refusal (4xx) from an outage. */
export class VercelError extends Error {
  constructor(what: string, readonly status: number) {
    super(`Vercel ${what} failed with ${status}`)
  }
}

/**
 * One log line per failed Vercel step, because pauboxlab can't reach Sentry. A JSON parse
 * error's message quotes the body, which may hold a token, so only its name is logged.
 */
export function logVercelFailure(step: string, err: unknown): void {
  if (!(err instanceof Error)) return console.error(`[vercel] ${step} failed error=non-error`)
  const message = err instanceof SyntaxError ? '' : ` message=${JSON.stringify(err.message)}`
  const cause = (err.cause as { code?: unknown } | undefined)?.code
  console.error(`[vercel] ${step} failed error=${err.name}${message}${typeof cause === 'string' ? ` cause=${cause}` : ''}`)
}

async function readJson<T>(res: Response, what: string): Promise<T> {
  if (!res.ok) {
    await res.body?.cancel()
    throw new VercelError(what, res.status)
  }
  return (await res.json()) as T
}

const postForm = (fields: Record<string, string>, headers: Record<string, string> = {}): RequestInit => ({
  method: 'POST',
  headers: { ...headers, 'content-type': 'application/x-www-form-urlencoded' },
  body: new URLSearchParams(fields).toString(),
})

const bearer = (token: string) => ({ headers: { authorization: `Bearer ${token}` } })

const teamPath = (path: string, teamId: string | null) =>
  teamId ? `${path}${path.includes('?') ? '&' : '?'}teamId=${encodeURIComponent(teamId)}` : path

const projectPath = (projectId: string) => `/v10/projects/${encodeURIComponent(projectId)}`

/** Trade an install's one-time code for its installation ID. The token it also returns goes unused. */
export async function exchangeInstallCode(config: VercelConfig, code: string, redirectUri: string): Promise<string> {
  const res = await vercel(
    '/v2/oauth/access_token',
    postForm({ client_id: config.clientId, client_secret: config.clientSecret, code, redirect_uri: redirectUri }),
  )
  const body = await readJson<{ installation_id?: unknown }>(res, 'install code exchange')
  if (typeof body.installation_id !== 'string' || !INSTALLATION_ID.test(body.installation_id)) {
    throw new Error('Vercel install code exchange returned no installation_id')
  }
  return body.installation_id
}

export interface InstallationAccess {
  token: string
  teamId: string | null
}

/** A one-hour token for the installation, and the team it belongs to. */
export async function installationAccess(config: VercelConfig, installationId: string): Promise<InstallationAccess> {
  const basic = Buffer.from(`${config.clientId}:${config.clientSecret}`).toString('base64')
  const res = await vercel(
    '/v2/oauth/access_token',
    postForm({ grant_type: 'client_credentials', installation_id: installationId }, { authorization: `Basic ${basic}` }),
  )
  const body = await readJson<{ access_token?: unknown; team_id?: unknown }>(res, 'installation token')
  if (typeof body.access_token !== 'string' || !body.access_token) throw new Error('Vercel returned no installation token')
  return { token: body.access_token, teamId: typeof body.team_id === 'string' && body.team_id ? body.team_id : null }
}

export interface Project {
  id: string
  name: string
}

/**
 * Who installed it, as "Name (slug)", so the person approving sees whose projects get their key.
 * Throws rather than return nothing: a picker without it is how a stolen install link fools someone.
 */
export async function installationTeam(access: InstallationAccess): Promise<string> {
  if (!access.teamId) throw new Error('Vercel returned no team for the installation')
  const { name, slug } = await readJson<{ name?: unknown; slug?: unknown }>(
    await vercel(`/v2/teams/${encodeURIComponent(access.teamId)}`, bearer(access.token)),
    'team lookup',
  )
  if (typeof slug !== 'string' || !TEAM_SLUG.test(slug)) throw new Error('Vercel returned no usable team slug')
  // The name is the team's own text, so it is cleaned, and it is cut rather than the slug.
  const clean = typeof name === 'string' ? name.replace(FORMAT_CHARS, '').replace(BREAKS, ' ').trim() : ''
  if (!clean || clean === slug) return slug
  const room = MAX_TEAM_LABEL - ` (${slug})`.length
  const shown = clean.length > room ? `${clean.slice(0, room - 1).replace(/[\uD800-\uDBFF]$/, '')}…` : clean
  return `${shown} (${slug})`
}

const MAX_TEAM_LABEL = 120
const TEAM_SLUG = /^[A-Za-z0-9._-]{1,64}$/
// Zero-width and bidi controls are dropped, and so are unassigned code points: a browser with
// newer Unicode data than this server may class one as Cf, which the approval page refuses.
// Control characters and line breaks become one space.
const FORMAT_CHARS = /[\p{Cf}\p{Cn}]/gu
const BREAKS = /[\s\p{Cc}\p{Zl}\p{Zp}]+/gu

/** The projects the installation can reach, newest first. */
export async function listProjects(access: InstallationAccess): Promise<Project[]> {
  const projects: Project[] = []
  let cursor: string | number | null = null
  for (let page = 0; page < MAX_PROJECT_PAGES; page++) {
    const params = new URLSearchParams({ limit: '100' })
    // Vercel paginates by timestamp (`until`) or by continuation token (`from`).
    if (cursor !== null) params.set(typeof cursor === 'number' ? 'until' : 'from', String(cursor))
    const body = await readJson<{ projects?: Array<{ id?: unknown; name?: unknown }>; pagination?: { next?: unknown } }>(
      await vercel(teamPath(`/v10/projects?${params}`, access.teamId), bearer(access.token)),
      'project list',
    )
    for (const p of body.projects ?? []) {
      if (typeof p.id === 'string' && typeof p.name === 'string') projects.push({ id: p.id, name: p.name })
    }
    const next = body.pagination?.next
    if (typeof next !== 'number' && typeof next !== 'string') break
    cursor = next
  }
  return projects
}

/** The ID of the PAUBOX_API_KEY this installation created in the project, if any. Never one the team added. */
async function ourEnvVar(access: InstallationAccess, projectId: string, installationId: string): Promise<string | null> {
  const body = await readJson<{ envs?: Array<{ id?: unknown; key?: unknown; configurationId?: unknown }> }>(
    await vercel(teamPath(`${projectPath(projectId)}/env`, access.teamId), bearer(access.token)),
    'env list',
  )
  const env = body.envs?.find((e) => e.key === ENV_KEY && e.configurationId === installationId)
  return typeof env?.id === 'string' ? env.id : null
}

// One env list per project, a few at a time so a large team doesn't hit Vercel's rate limit.
const ENV_LIST_CONCURRENCY = 10

export async function projectsWithOurKey(
  access: InstallationAccess,
  projects: Project[],
  installationId: string,
): Promise<Set<string>> {
  const found = new Set<string>()
  for (let i = 0; i < projects.length; i += ENV_LIST_CONCURRENCY) {
    const batch = projects.slice(i, i + ENV_LIST_CONCURRENCY)
    const ours = await Promise.all(batch.map((p) => ourEnvVar(access, p.id, installationId)))
    batch.forEach((p, j) => ours[j] && found.add(p.id))
  }
  return found
}

/**
 * `refused` is Vercel turning the variable down (400/409), as for a project that already has
 * its own PAUBOX_API_KEY: without `upsert` we never overwrite a key the team set.
 * `failed` is anything that might go through on a retry, including a timeout that Vercel may
 * have completed.
 */
export async function addApiKeyEnv(
  access: InstallationAccess,
  projectId: string,
  apiKey: string,
): Promise<'added' | 'refused' | 'failed'> {
  try {
    const res = await vercel(teamPath(`${projectPath(projectId)}/env`, access.teamId), {
      method: 'POST',
      headers: { authorization: `Bearer ${access.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        key: ENV_KEY,
        value: apiKey,
        type: 'encrypted',
        target: ['production', 'preview', 'development'],
        comment: 'Paubox API key from the Paubox integration. Revoke it in Paubox under Settings, Authorized Apps.',
      }),
    })
    if (!res.ok) {
      await res.body?.cancel()
      return res.status === 400 || res.status === 409 ? 'refused' : 'failed'
    }
    // A 201 can still list the variable under `failed`.
    const body = (await res.json().catch(() => null)) as { failed?: unknown[] } | null
    return body?.failed?.length ? 'refused' : 'added'
  } catch {
    return 'failed'
  }
}

/** true when the project no longer has this installation's PAUBOX_API_KEY. */
export async function removeApiKeyEnv(access: InstallationAccess, projectId: string, installationId: string): Promise<boolean> {
  try {
    const envId = await ourEnvVar(access, projectId, installationId)
    if (!envId) return true
    const res = await vercel(teamPath(`${projectPath(projectId)}/env/${encodeURIComponent(envId)}`, access.teamId), {
      method: 'DELETE',
      ...bearer(access.token),
    })
    await res.body?.cancel()
    return res.ok
  } catch {
    return false
  }
}

export function vercelSignInUrl(config: VercelConfig, redirectUri: string, codeChallenge: string, state: string): string {
  const url = new URL('https://vercel.com/oauth/authorize')
  url.searchParams.set('client_id', config.appClientId)
  url.searchParams.set('redirect_uri', redirectUri)
  url.searchParams.set('response_type', 'code')
  url.searchParams.set('scope', 'openid')
  url.searchParams.set('state', state)
  url.searchParams.set('code_challenge', codeChallenge)
  url.searchParams.set('code_challenge_method', 'S256')
  return url.toString()
}

/** The user's access token from Sign in with Vercel. */
export async function exchangeUserCode(
  config: VercelConfig,
  code: string,
  codeVerifier: string,
  redirectUri: string,
): Promise<string> {
  const res = await vercel(
    '/login/oauth/token',
    postForm({
      grant_type: 'authorization_code',
      client_id: config.appClientId,
      client_secret: config.appClientSecret,
      code,
      code_verifier: codeVerifier,
      redirect_uri: redirectUri,
    }),
  )
  const body = await readJson<{ access_token?: unknown }>(res, 'sign-in code exchange')
  if (typeof body.access_token !== 'string' || !body.access_token) throw new Error('Sign in with Vercel returned no access token')
  return body.access_token
}

/** Vercel's user ID for whoever signed in. Needs only the `openid` scope. */
export async function signedInUser(userToken: string): Promise<string> {
  const { sub } = await readJson<{ sub?: unknown }>(
    await vercel('/login/oauth/userinfo', { method: 'POST', ...bearer(userToken) }),
    'user info',
  )
  if (typeof sub !== 'string' || !sub) throw new Error('Sign in with Vercel returned no user')
  return sub
}

/**
 * Whether this Vercel user may pick the installation's projects: a confirmed owner or member of
 * its team. Asked with the installation's own token, because Sign in with Vercel's team
 * permissions are a private beta. Every Vercel account has been a team since 2024, so no team
 * means something is off, and that refuses.
 */
export async function canManageInstallation(access: InstallationAccess, userId: string): Promise<boolean> {
  if (!access.teamId || !userId) return false
  let until: string | null = null
  // ponytail: 2,000 members at most; past that, find the user by username (the `profile` scope).
  for (let page = 0; page < MAX_MEMBER_PAGES; page++) {
    const query: string = `limit=100${until ? `&until=${encodeURIComponent(until)}` : ''}`
    const body: { members?: unknown; pagination?: { next?: unknown } } = await readJson(
      await vercel(`/v3/teams/${encodeURIComponent(access.teamId)}/members?${query}`, bearer(access.token)),
      'team members',
    )
    const members = (Array.isArray(body.members) ? body.members : []) as Array<{ uid?: unknown; role?: unknown; confirmed?: unknown }>
    const member = members.find((m) => m?.uid === userId)
    if (member) return member.confirmed === true && MANAGING_ROLES.has(String(member.role))
    const next: unknown = body.pagination?.next
    if (typeof next !== 'number' || String(next) === until) return false
    until = String(next)
  }
  return false
}

/** Best effort: the token expires within the hour anyway. */
export async function revokeUserToken(config: VercelConfig, token: string): Promise<void> {
  try {
    const res = await vercel(
      '/login/oauth/token/revoke',
      postForm({ token, client_id: config.appClientId, client_secret: config.appClientSecret }),
    )
    await res.body?.cancel()
  } catch {
    // Nothing to do: it expires on its own.
  }
}

/** Vercel signs integration webhooks with HMAC-SHA1 of the raw body, keyed by the client secret. */
export function validWebhookSignature(config: VercelConfig, rawBody: Buffer, signature: string | null): boolean {
  if (!signature) return false
  const expected = Buffer.from(createHmac('sha1', config.clientSecret).update(rawBody).digest('hex'))
  const given = Buffer.from(signature)
  return given.length === expected.length && timingSafeEqual(given, expected)
}
