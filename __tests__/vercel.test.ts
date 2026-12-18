// The Vercel connectable-account integration: lib/vercel.ts against a mock Vercel API,
// then install, Configure, the OAuth callback and the uninstall webhook through the real
// routes, with Vercel and IAM as local mocks.

process.env.JWT_SECRET = 'test-jwt-secret-for-vercel-tests-32-chars!'
process.env.PAUBOX_SIGN_IN_APPROVAL_URL = 'https://next.paubox.test/mcp/approval'
process.env.VERCEL_CLIENT_ID = 'oac_integration'
process.env.VERCEL_CLIENT_SECRET = 'integration-secret'
process.env.VERCEL_APP_CLIENT_ID = 'cl_sign_in_app'
process.env.VERCEL_APP_CLIENT_SECRET = 'sign-in-app-secret'
process.env.AWS_ACCESS_KEY_ID = 'AKIDEXAMPLE'
process.env.AWS_SECRET_ACCESS_KEY = 'wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY'
delete process.env.AWS_SESSION_TOKEN
delete process.env.AWS_PROFILE

import { jest } from '@jest/globals'
import { createHash, createHmac } from 'crypto'
import http from 'http'
import type { AddressInfo } from 'net'
import request from 'supertest'
import {
  addApiKeyEnv,
  canManageInstallation,
  checkVercelEnv,
  exchangeInstallCode,
  installationAccess,
  installationTeam,
  listProjects,
  logVercelFailure,
  projectsWithOurKey,
  removeApiKeyEnv,
  signedInUser,
  validWebhookSignature,
  vercelConfig,
  vercelSignInUrl,
  type InstallationAccess,
} from '../lib/vercel'
import { sealVercelSession } from '../lib/oauth-jwt'
import { closeTestServer, createTestServer, type TestServer } from './test-helpers'

const INSTALLATION = 'icfg_abc123'
const TEAM = 'team_1'
const INSTALL_TOKEN = 'installation-token'
const NEXT = 'https://vercel.com/acme/~/integrations/paubox/icfg_abc123'
const VERCEL_COOKIE = '__Host-paubox-vercel'
const SIGN_IN_COOKIE = '__Host-paubox-mcp-sign-in'
const challengeOf = (verifier: string) => createHash('sha256').update(verifier).digest('base64url')

// ---- Mock Vercel ----
interface Env { id: string; key: string; value: string; configurationId?: string }
let projects: Array<{ id: string; name: string }>
let envs: Map<string, Env[]>
// The signed-in member's entry in the team's member list, after `otherMembers` others.
let teamRole: string
let memberConfirmed: boolean
let otherMembers: number
let membersStatus: number | null
let memberRequests: number
let userinfoStatus: number | null
let userinfoSub: unknown
// Replaces the members list's pagination when set, to test odd cursors.
let membersPagination: unknown
// Small by default so the pagination test needs several pages.
let pageSize: number
let installTokenStatus: number
let envPostStatus: number | null
let team: { name?: string; slug?: string } | null
let envCreates: Array<{ projectId: string; query: string }>
const revokedUserTokens: string[] = []
const userCodeExchanges: Array<Record<string, string>> = []
const installExchanges: Array<Record<string, string>> = []
let envSeq = 0

function vercelHandler(req: http.IncomingMessage, res: http.ServerResponse, raw: string) {
  const url = new URL(req.url ?? '/', 'http://vercel.mock')
  const path = url.pathname
  const auth = req.headers.authorization ?? ''
  const json = (status: number, body?: unknown) =>
    res.writeHead(status, { 'content-type': 'application/json' }).end(body === undefined ? '' : JSON.stringify(body))
  const form = Object.fromEntries(new URLSearchParams(raw))

  if (req.method === 'POST' && path === '/v2/oauth/access_token') {
    if (form.grant_type === 'client_credentials') {
      const basic = `Basic ${Buffer.from('oac_integration:integration-secret').toString('base64')}`
      if (auth !== basic || form.installation_id !== INSTALLATION) return json(401, { error: 'invalid_client' })
      if (installTokenStatus !== 200) return json(installTokenStatus, {})
      return json(200, { access_token: INSTALL_TOKEN, token_type: 'Bearer', expires_in: 3600, team_id: TEAM, installation_id: INSTALLATION })
    }
    installExchanges.push(form)
    if (form.code === 'install-code' && form.client_secret === 'integration-secret') {
      return json(200, { access_token: 'long-lived-unused', installation_id: INSTALLATION, team_id: TEAM })
    }
    if (form.code === 'odd-code') return json(200, { access_token: 'x', installation_id: 'not-an-icfg' })
    return json(400, { error: 'invalid_grant' })
  }
  if (req.method === 'POST' && path === '/login/oauth/token') {
    userCodeExchanges.push(form)
    const tokens: Record<string, string> = { 'member-code': 'user-member', 'outsider-code': 'user-outsider' }
    return tokens[form.code] ? json(200, { access_token: tokens[form.code], token_type: 'Bearer' }) : json(400, { error: 'invalid_grant' })
  }
  if (req.method === 'POST' && path === '/login/oauth/userinfo') {
    if (userinfoStatus) return json(userinfoStatus, {})
    const subs: Record<string, unknown> = { 'Bearer user-member': userinfoSub, 'Bearer user-outsider': 'uid_outsider' }
    return auth in subs ? json(200, subs[auth] === undefined ? {} : { sub: subs[auth] }) : json(401, { error: 'invalid_token' })
  }
  if (req.method === 'GET' && path === `/v3/teams/${TEAM}/members` && auth === `Bearer ${INSTALL_TOKEN}`) {
    memberRequests++
    if (membersStatus) return json(membersStatus, {})
    const all = [
      ...Array.from({ length: otherMembers }, (_, i) => ({ uid: `uid_other_${i}`, role: 'OWNER', confirmed: true })),
      { uid: 'uid_member', role: teamRole, confirmed: memberConfirmed },
    ]
    // Two a page, whatever `limit` asks, so the member is found on a later page.
    const start = Number(url.searchParams.get('until') ?? 0)
    const next = start + 2 < all.length ? start + 2 : null
    return json(200, { members: all.slice(start, start + 2), pagination: membersPagination ?? { count: 2, next } })
  }
  if (req.method === 'POST' && path === '/login/oauth/token/revoke') {
    revokedUserTokens.push(form.token)
    return json(200, {})
  }
  if (req.method === 'GET' && path === `/v2/teams/${TEAM}` && auth === `Bearer ${INSTALL_TOKEN}`) {
    return team ? json(200, { id: TEAM, ...team }) : json(500, {})
  }
  // Everything below is the installation's own API access.
  if (auth !== `Bearer ${INSTALL_TOKEN}` || url.searchParams.get('teamId') !== TEAM) return json(403, { error: 'forbidden' })
  if (req.method === 'GET' && path === '/v10/projects') {
    // Paginated by a number in `until`, as Vercel's timestamp pagination is.
    const start = Number(url.searchParams.get('until') ?? 0)
    const page = projects.slice(start, start + pageSize)
    const next = start + pageSize < projects.length ? start + pageSize : null
    return json(200, { projects: page, pagination: { count: page.length, next } })
  }
  const envPath = /^\/v10\/projects\/([^/]+)\/env(?:\/([^/]+))?$/.exec(path)
  if (envPath) {
    const [, projectId, envId] = envPath
    const list = envs.get(projectId) ?? []
    if (req.method === 'GET' && !envId) return json(200, { envs: list.map((e) => ({ id: e.id, key: e.key, configurationId: e.configurationId })) })
    if (req.method === 'POST' && !envId) {
      envCreates.push({ projectId, query: url.search })
      if (envPostStatus) return json(envPostStatus, {})
      const body = JSON.parse(raw)
      if (list.some((e) => e.key === body.key)) return json(400, { error: { code: 'ENV_ALREADY_EXISTS' } })
      list.push({ id: `env_${++envSeq}`, key: body.key, value: body.value, configurationId: INSTALLATION })
      envs.set(projectId, list)
      return json(201, { created: { key: body.key }, failed: [] })
    }
    if (req.method === 'DELETE' && envId) {
      envs.set(projectId, list.filter((e) => e.id !== envId))
      return json(200, {})
    }
  }
  return json(404, { error: 'not_found' })
}

// ---- Mock IAM ----
const grants = new Map<string, string>()
const redeems: Array<Record<string, unknown>> = []
const revokes: Array<{ body: Record<string, unknown>; awsAuth: boolean }> = []
const revokedKeys: string[] = []
let revokeStatus = 204
let revokeKeyStatus = 204
let redeemStatus: number | null = null

function iamHandler(req: http.IncomingMessage, res: http.ServerResponse, raw: string) {
  const body = JSON.parse(raw || '{}')
  res.setHeader('content-type', 'application/json')
  if (req.url === '/v2/api_key_grants/redeem') {
    redeems.push(body)
    if (redeemStatus) return res.writeHead(redeemStatus).end('{}')
    if (grants.get(body.code) !== challengeOf(body.code_verifier ?? '')) return res.writeHead(400).end('{"error":"invalid_grant"}')
    grants.delete(body.code)
    return res.writeHead(201).end(JSON.stringify({ api_key: `pk_vercel_${body.code}` }))
  }
  if (req.url === '/v2/authorized_apps/revoke') {
    revokes.push({ body, awsAuth: String(req.headers['x-aws-auth'] ?? '').startsWith('https://sts.us-west-2.amazonaws.com/') })
    return res.writeHead(revokeStatus).end()
  }
  if (req.method === 'DELETE' && req.url === '/v2/authorized_apps/current') {
    revokedKeys.push(String(req.headers.authorization).replace(/^Bearer /, ''))
    return res.writeHead(revokeKeyStatus).end()
  }
  res.writeHead(404).end('{}')
}

function mockServer(handler: (req: http.IncomingMessage, res: http.ServerResponse, raw: string) => void): Promise<http.Server> {
  const server = http.createServer((req, res) => {
    let raw = ''
    req.on('data', (chunk) => (raw += chunk))
    req.on('end', () => handler(req, res, raw))
  })
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)))
}

const origin = (server: http.Server) => `http://127.0.0.1:${(server.address() as AddressInfo).port}`

let vercelApi: http.Server
let iam: http.Server
let testServer: TestServer
const access: InstallationAccess = { token: INSTALL_TOKEN, teamId: TEAM }

beforeAll(async () => {
  vercelApi = await mockServer(vercelHandler)
  iam = await mockServer(iamHandler)
  process.env.VERCEL_API_URL = origin(vercelApi)
  process.env.PAUBOX_IAM_URL = origin(iam)
  testServer = await createTestServer()
}, 30000)

afterAll(async () => {
  await closeTestServer(testServer)
  for (const server of [vercelApi, iam]) {
    server.closeAllConnections()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
})

let errorLog: string[] = []

beforeEach(() => {
  errorLog = []
  jest.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
    errorLog.push(args.map(String).join(' '))
  })
  projects = [
    { id: 'prj_web', name: 'web' },
    { id: 'prj_api', name: 'api' },
    { id: 'prj_docs', name: 'docs' },
  ]
  envs = new Map()
  teamRole = 'MEMBER'
  memberConfirmed = true
  otherMembers = 3
  membersStatus = null
  memberRequests = 0
  userinfoStatus = null
  userinfoSub = 'uid_member'
  membersPagination = undefined
  pageSize = 2
  installTokenStatus = 200
  team = { name: 'Acme Health', slug: 'acme' }
  revokedKeys.length = 0
  envCreates = []
  revokedUserTokens.length = 0
  userCodeExchanges.length = 0
  installExchanges.length = 0
  grants.clear()
  redeems.length = 0
  revokes.length = 0
  revokeStatus = 204
  revokeKeyStatus = 204
  envPostStatus = null
  redeemStatus = null
})

afterEach(() => {
  jest.restoreAllMocks()
  expect(errorLog.join('\n')).not.toContain('pk_vercel_')
})

const ours = (projectId: string) => (envs.get(projectId) ?? []).find((e) => e.configurationId === INSTALLATION)
const setCookies = (res: request.Response): string[] => ([] as string[]).concat(res.headers['set-cookie'] ?? [])
const cookieValue = (res: request.Response, name: string) =>
  setCookies(res).find((c) => c.startsWith(`${name}=`))?.split(';')[0]
const unescapeHtml = (s: string) =>
  s.replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&')

describe('lib/vercel', () => {
  describe('checkVercelEnv', () => {
    const all = { VERCEL_CLIENT_ID: 'a', VERCEL_CLIENT_SECRET: 'b', VERCEL_APP_CLIENT_ID: 'c', VERCEL_APP_CLIENT_SECRET: 'd' }

    it('accepts none of the Vercel settings', () => {
      expect(() => checkVercelEnv({})).not.toThrow()
    })

    it('accepts all four with Sign in with Paubox configured', () => {
      expect(() => checkVercelEnv({ ...all, PAUBOX_SIGN_IN_APPROVAL_URL: 'https://next.paubox.com/mcp/approval' })).not.toThrow()
    })

    it('refuses a partial set', () => {
      expect(() => checkVercelEnv({ VERCEL_CLIENT_ID: 'a', VERCEL_CLIENT_SECRET: 'b', PAUBOX_SIGN_IN_APPROVAL_URL: 'x' })).toThrow(
        'Set all of VERCEL_CLIENT_ID, VERCEL_CLIENT_SECRET, VERCEL_APP_CLIENT_ID, VERCEL_APP_CLIENT_SECRET, or none',
      )
    })

    it('refuses the integration without Sign in with Paubox', () => {
      expect(() => checkVercelEnv(all)).toThrow('The Vercel integration needs PAUBOX_SIGN_IN_APPROVAL_URL and PAUBOX_IAM_URL')
    })
  })

  it('exchanges an install code for its installation ID, sending our redirect URL', async () => {
    await expect(exchangeInstallCode(vercelConfig()!, 'install-code', 'https://mcp.paubox.test/vercel/install')).resolves.toBe(INSTALLATION)
    expect(installExchanges[0]).toMatchObject({ client_id: 'oac_integration', redirect_uri: 'https://mcp.paubox.test/vercel/install' })
  })

  it.each([
    ['a spent or unknown code', 'spent-code'],
    ['a response without a real installation ID', 'odd-code'],
  ])('throws on %s', async (_: string, code: string) => {
    await expect(exchangeInstallCode(vercelConfig()!, code, 'https://mcp.paubox.test/vercel/install')).rejects.toThrow()
  })

  it('gets a short-lived installation token with our client credentials, and the team it belongs to', async () => {
    await expect(installationAccess(vercelConfig()!, INSTALLATION)).resolves.toEqual({ token: INSTALL_TOKEN, teamId: TEAM })
    await expect(installationAccess(vercelConfig()!, 'icfg_someone_else')).rejects.toThrow('Vercel installation token failed with 401')
  })

  describe('installationTeam', () => {
    it("names the installing team by name and slug", async () => {
      await expect(installationTeam(access)).resolves.toBe('Acme Health (acme)')
    })

    it('throws for an installation without a team', async () => {
      await expect(installationTeam({ token: INSTALL_TOKEN, teamId: null })).rejects.toThrow('no team')
    })

    it('shows the slug once when the name is the same', async () => {
      team = { name: 'acme', slug: 'acme' }
      await expect(installationTeam(access)).resolves.toBe('acme')
    })

    it('always keeps the whole slug, cutting a long name instead', async () => {
      team = { name: `Acme Health (acme)${' '.repeat(10)}${'x'.repeat(200)}`, slug: 'evil-team' }
      const label = await installationTeam(access)
      expect(label).toMatch(/^Acme Health \(acme\) x+… \(evil-team\)$/)
      expect(label.length).toBeLessThanOrEqual(120)
    })

    it('drops characters that could hide or reorder text', async () => {
      team = { name: '\u202eAcme\u200b Health\n\u2028Inc', slug: 'acme' }
      await expect(installationTeam(access)).resolves.toBe('Acme Health Inc (acme)')
    })

    it('drops unassigned code points, which a newer browser may class as invisible', async () => {
      team = { name: 'Acme\uffff Health\u0378', slug: 'acme' }
      await expect(installationTeam(access)).resolves.toBe('Acme Health (acme)')
    })

    it('shows only the slug when the name is nothing but invisible characters', async () => {
      team = { name: '\u200b\u202e', slug: 'acme' }
      await expect(installationTeam(access)).resolves.toBe('acme')
    })

    it.each([
      ['Vercel fails', null],
      ['the team has no slug', { name: 'Acme Health' }],
      ['the slug is not a slug', { name: 'Acme Health', slug: 'acme health' }],
    ])('throws when %s, rather than show no team', async (_: string, answer: typeof team) => {
      team = answer
      await expect(installationTeam(access)).rejects.toThrow()
    })
  })

  it('lists every page of projects', async () => {
    projects.push({ id: 'prj_blog', name: 'blog' }, { id: 'prj_shop', name: 'shop' })
    expect((await listProjects(access)).map((p) => p.id)).toEqual(['prj_web', 'prj_api', 'prj_docs', 'prj_blog', 'prj_shop'])
  })

  it("finds only this installation's PAUBOX_API_KEY, not one the team added", async () => {
    envs.set('prj_web', [{ id: 'env_ours', key: 'PAUBOX_API_KEY', value: 'pk', configurationId: INSTALLATION }])
    envs.set('prj_api', [{ id: 'env_theirs', key: 'PAUBOX_API_KEY', value: 'pk_their_own' }])
    envs.set('prj_docs', [{ id: 'env_old', key: 'PAUBOX_API_KEY', value: 'pk', configurationId: 'icfg_uninstalled' }])
    expect(await projectsWithOurKey(access, projects, INSTALLATION)).toEqual(new Set(['prj_web']))
  })

  it('adds the key as an encrypted variable for every environment, never overwriting one the team set', async () => {
    envs.set('prj_api', [{ id: 'env_theirs', key: 'PAUBOX_API_KEY', value: 'pk_their_own' }])
    await expect(addApiKeyEnv(access, 'prj_web', 'pk_new')).resolves.toBe('added')
    await expect(addApiKeyEnv(access, 'prj_api', 'pk_new')).resolves.toBe('refused')
    expect(ours('prj_web')?.value).toBe('pk_new')
    expect(envs.get('prj_api')).toEqual([{ id: 'env_theirs', key: 'PAUBOX_API_KEY', value: 'pk_their_own' }])
    expect(envCreates.every((c) => !c.query.includes('upsert'))).toBe(true)
  })

  it.each([
    [409, 'refused'],
    [429, 'failed'],
    [403, 'failed'],
    [503, 'failed'],
  ])('reads a %i from Vercel as %s', async (status: number, outcome: string) => {
    envPostStatus = status
    await expect(addApiKeyEnv(access, 'prj_web', 'pk_new')).resolves.toBe(outcome)
  })

  it("removes only this installation's key", async () => {
    envs.set('prj_web', [
      { id: 'env_ours', key: 'PAUBOX_API_KEY', value: 'pk', configurationId: INSTALLATION },
      { id: 'env_other', key: 'DATABASE_URL', value: 'postgres://' },
    ])
    envs.set('prj_api', [{ id: 'env_theirs', key: 'PAUBOX_API_KEY', value: 'pk_their_own' }])
    await expect(removeApiKeyEnv(access, 'prj_web', INSTALLATION)).resolves.toBe(true)
    await expect(removeApiKeyEnv(access, 'prj_api', INSTALLATION)).resolves.toBe(true)
    expect(envs.get('prj_web')!.map((e) => e.id)).toEqual(['env_other'])
    expect(envs.get('prj_api')!.map((e) => e.id)).toEqual(['env_theirs'])
  })

  describe('signedInUser', () => {
    it("returns the Vercel user ID behind the sign-in token", async () => {
      await expect(signedInUser('user-member')).resolves.toBe('uid_member')
    })

    it('throws when Vercel refuses the token', async () => {
      await expect(signedInUser('user-unknown')).rejects.toThrow('user info failed with 401')
    })

    it.each([undefined, '', 123])('throws when the user ID is %p, so an empty ID can never match', async (sub: unknown) => {
      userinfoSub = sub
      await expect(signedInUser('user-member')).rejects.toThrow('returned no user')
    })
  })

  describe('canManageInstallation', () => {
    const access: InstallationAccess = { token: INSTALL_TOKEN, teamId: TEAM }

    it.each(['OWNER', 'MEMBER'])('allows a team %s, found on a later page of members', async (role: string) => {
      teamRole = role
      await expect(canManageInstallation(access, 'uid_member')).resolves.toBe(true)
      expect(memberRequests).toBe(2)
    })

    it.each(['DEVELOPER', 'VIEWER', 'BILLING', 'CONTRIBUTOR', 'SECURITY'])('refuses a team %s', async (role: string) => {
      teamRole = role
      await expect(canManageInstallation(access, 'uid_member')).resolves.toBe(false)
    })

    it('refuses a member who has not confirmed joining', async () => {
      memberConfirmed = false
      await expect(canManageInstallation(access, 'uid_member')).resolves.toBe(false)
    })

    it('refuses someone who is not on the team', async () => {
      await expect(canManageInstallation(access, 'uid_outsider')).resolves.toBe(false)
    })

    it('stops after 20 pages of members', async () => {
      otherMembers = 100
      await expect(canManageInstallation(access, 'uid_member')).resolves.toBe(false)
      expect(memberRequests).toBe(20)
    })

    it.each([503, 429, 403])('throws on a %i, so a failure reads as "try again", not "not allowed"', async (status: number) => {
      membersStatus = status
      await expect(canManageInstallation(access, 'uid_member')).rejects.toThrow(`team members failed with ${status}`)
    })

    it('refuses an installation without a team, or an empty user ID', async () => {
      await expect(canManageInstallation({ token: INSTALL_TOKEN, teamId: null }, 'uid_member')).resolves.toBe(false)
      await expect(canManageInstallation(access, '')).resolves.toBe(false)
      expect(memberRequests).toBe(0)
    })

    it.each([
      ['repeats its cursor', { count: 2, next: 0 }],
      ['has no cursor', { count: 2, next: null }],
      ['gives a cursor that is not a number', { count: 2, next: '2' }],
    ])('stops, refusing, when the member list %s', async (_: string, pagination: unknown) => {
      membersPagination = pagination
      await expect(canManageInstallation(access, 'uid_member')).resolves.toBe(false)
    })
  })

  it('builds the Sign in with Vercel URL with our app and PKCE', () => {
    const url = new URL(vercelSignInUrl(vercelConfig()!, 'https://mcp.paubox.test/vercel/configure/callback', 'challenge', 'state-1'))
    expect(`${url.origin}${url.pathname}`).toBe('https://vercel.com/oauth/authorize')
    expect(Object.fromEntries(url.searchParams)).toEqual({
      client_id: 'cl_sign_in_app',
      redirect_uri: 'https://mcp.paubox.test/vercel/configure/callback',
      response_type: 'code',
      scope: 'openid',
      state: 'state-1',
      code_challenge: 'challenge',
      code_challenge_method: 'S256',
    })
  })

  describe('validWebhookSignature', () => {
    const body = Buffer.from('{"type":"integration-configuration.removed"}')
    const signed = createHmac('sha1', 'integration-secret').update(body).digest('hex')

    it('accepts the HMAC-SHA1 of the raw body keyed by the client secret', () => {
      expect(validWebhookSignature(vercelConfig()!, body, signed)).toBe(true)
    })

    it.each([
      ['no signature', null],
      ['a signature by another secret', createHmac('sha1', 'other').update(body).digest('hex')],
      ['a truncated signature', signed.slice(0, 20)],
    ])('refuses %s', (_: string, signature: string | null) => {
      expect(validWebhookSignature(vercelConfig()!, body, signature)).toBe(false)
    })
  })
})

// ---- Routes ----
const install = (query: Record<string, string>) => request(testServer.baseUrl).get('/vercel/install').query(query)

/** Come back from (mock) Sign in with Vercel to the shared callback, as `userCode`'s user or with `error`. */
function returnFromVercel(start: request.Response, userCode: string | null = 'member-code') {
  const state = new URL(start.headers['location'] as string).searchParams.get('state')!
  return request(testServer.baseUrl)
    .get('/vercel/configure/callback')
    .query(userCode ? { code: userCode, state } : { error: 'access_denied', state })
    .set('Cookie', cookieValue(start, VERCEL_COOKIE)!)
}

const DEFAULT_INSTALL = { code: 'install-code', configurationId: INSTALLATION, next: NEXT }

/** Install, then sign in with Vercel: the picker, and the verified cookie it set. */
async function picker(query: Record<string, string> = DEFAULT_INSTALL, userCode = 'member-code') {
  const start = await install(query)
  const res = await returnFromVercel(start, userCode)
  return { start, res, cookie: cookieValue(res, VERCEL_COOKIE)! }
}

const submit = (cookie: string | undefined, body: string) => {
  const req = request(testServer.baseUrl).post('/vercel/projects').type('form').send(body)
  return cookie ? req.set('Cookie', cookie) : req
}

/** Approve on the (mock) approval page and come back to /oauth/callback. */
async function approve(toApproval: request.Response, { deny = false } = {}) {
  const approval = new URL(toApproval.headers['location'] as string)
  const grant = `grant-${Math.random().toString(36).slice(2)}`
  grants.set(grant, approval.searchParams.get('code_challenge')!)
  const query = deny ? { error: 'access_denied', state: approval.searchParams.get('state')! } : { code: grant, state: approval.searchParams.get('state')! }
  return request(testServer.baseUrl).get('/oauth/callback').query(query).set('Cookie', cookieValue(toApproval, SIGN_IN_COOKIE)!)
}

function checkedProjects(html: string): string[] {
  return [...html.matchAll(/<input type="checkbox" name="project" value="([^"]+)"( checked)?>/g)].filter((m) => m[2]).map((m) => unescapeHtml(m[1]))
}

describe('logVercelFailure', () => {
  it('logs the step, error name, message and network cause', () => {
    const err = new TypeError('fetch failed', { cause: Object.assign(new Error('getaddrinfo'), { code: 'ENOTFOUND' }) })
    logVercelFailure('connect', err)
    expect(errorLog).toEqual(['[vercel] connect failed error=TypeError message="fetch failed" cause=ENOTFOUND'])
  })

  it('logs only the name of a JSON parse error, whose message can quote a token', () => {
    logVercelFailure('connect', new SyntaxError('Unexpected token, "{"access_token":"tok_secret" is not valid JSON'))
    expect(errorLog).toEqual(['[vercel] connect failed error=SyntaxError'])
  })

  it('logs nothing of a thrown non-error', () => {
    logVercelFailure('connect', 'tok_secret')
    expect(errorLog).toEqual(['[vercel] connect failed error=non-error'])
  })
})

describe('GET /vercel/install', () => {
  it('sends the installer to Sign in with Vercel before showing any project', async () => {
    const start = await install(DEFAULT_INSTALL)

    expect(start.status).toBe(302)
    const url = new URL(start.headers['location'] as string)
    expect(`${url.origin}${url.pathname}`).toBe('https://vercel.com/oauth/authorize')
    expect(url.searchParams.get('redirect_uri')).toBe(`${testServer.baseUrl}/vercel/configure/callback`)
    expect(url.searchParams.get('code_challenge')).toMatch(/^[A-Za-z0-9_-]{43}$/)
    expect(installExchanges[0].redirect_uri).toBe(`${testServer.baseUrl}/vercel/install`)
    // Not yet proven: the cookie can't be used to key a project.
    const res = await submit(cookieValue(start, VERCEL_COOKIE), 'project=prj_web')
    expect(res.status).toBe(400)
    expect(envCreates).toHaveLength(0)
  })

  it('refuses someone outside the installing team, so a forwarded install link gets nowhere', async () => {
    const { res, cookie } = await picker(DEFAULT_INSTALL, 'outsider-code')

    expect(res.status).toBe(403)
    expect(res.text).toContain('Only an owner or member of the Vercel team that installed Paubox can choose its projects.')
    expect(res.text).not.toContain('name="project"')
    expect(res.text).not.toContain('Acme Health')
    expect(cookie).toBe(`${VERCEL_COOKIE}=`)
    expect(revokedUserTokens).toEqual(['user-outsider'])
    expect(res.text).toContain('Signed in to Vercel with another account?')
    // Back to the integrations list, not to the forwarded link's `next`.
    expect(res.text).toContain('href="https://vercel.com/dashboard/integrations"')
    expect(res.text).not.toContain(NEXT)
  })

  it('says Vercel failed, not "not allowed", when the role check hits an outage', async () => {
    membersStatus = 503
    const { res } = await picker()

    expect(res.status).toBe(200)
    expect(res.text).toContain('Could Not Reach Vercel')
    expect(errorLog).toContain('[vercel] team check failed error=Error message="Vercel team members failed with 503"')
    expect(res.text).toContain('Use Configure on the Paubox integration in Vercel to pick projects.')
    expect(unescapeHtml(res.text)).toContain(`<a class="open" href="${NEXT}">Return to Vercel</a>`)
    expect(revokedUserTokens).toEqual(['user-member'])
  })

  it('keeps projects that already have our key checked, so Continue never removes one', async () => {
    envs.set('prj_docs', [{ id: 'env_ours', key: 'PAUBOX_API_KEY', value: 'pk_old', configurationId: INSTALLATION }])
    const { res } = await picker()
    expect(checkedProjects(res.text)).toEqual(['prj_web', 'prj_docs'])
  })

  it('links back to Vercel when the installer cancels signing in', async () => {
    const res = await returnFromVercel(await install(DEFAULT_INSTALL), null)

    expect(res.status).toBe(200)
    expect(res.text).toContain('Not Signed In')
    expect(res.text).toContain('Use Configure on the Paubox integration in Vercel to pick projects.')
    expect(unescapeHtml(res.text)).toContain(`<a class="open" href="${NEXT}">Return to Vercel</a>`)
    expect(userCodeExchanges).toHaveLength(0)
  })

  it('shows a team member the projects the installation reaches, first one checked, and seals the installation into a cookie', async () => {
    const { res, cookie } = await picker()

    expect(res.status).toBe(200)
    expect(res.text).toContain('Add Paubox to Your Projects')
    expect(res.text).toContain('Vercel team: <strong>Acme Health (acme)</strong>')
    expect(res.text).toContain('<span>web</span>')
    expect(res.text).toContain('<span>docs</span>')
    expect(checkedProjects(res.text)).toEqual(['prj_web'])
    expect(setCookies(res)[0]).toMatch(new RegExp(`^${VERCEL_COOKIE}=[\\w.-]+; Path=/; Max-Age=600; HttpOnly; Secure; SameSite=Lax$`))
    expect(cookie).not.toContain(INSTALLATION)
    // Chrome checks form-action against the redirect that follows the POST.
    expect(res.headers['content-security-policy']).toContain("form-action 'self' https://next.paubox.test https://vercel.com;")
    expect(res.headers['content-security-policy']).toContain("frame-ancestors 'none'")
    expect(res.headers['cross-origin-opener-policy']).toBeUndefined()
  })

  it("checks the Deploy button's new project instead of the first", async () => {
    const { res } = await picker({ code: 'install-code', next: NEXT, currentProjectId: 'prj_docs' })
    expect(checkedProjects(res.text)).toEqual(['prj_docs'])
  })

  it('escapes the team name', async () => {
    team = { name: '<b>Paubox</b>', slug: 'acme' }
    const { res } = await picker()
    expect(res.text).toContain('Vercel team: <strong>&lt;b&gt;Paubox&lt;/b&gt; (acme)</strong>')
  })

  it("shows no picker when it can't say whose projects they are", async () => {
    team = null
    const { res, cookie } = await picker()
    expect(res.text).toContain('Could Not Reach Vercel')
    expect(res.text).not.toContain('name="project"')
    expect(cookie).toBe(`${VERCEL_COOKIE}=`)
  })

  it('escapes project names', async () => {
    projects = [{ id: 'prj_x', name: '<img src=x onerror=alert(1)>' }]
    const { res } = await picker()
    expect(res.text).not.toContain('<img src=x')
    expect(res.text).toContain('&lt;img src=x onerror=alert(1)&gt;')
  })

  it.each([
    ['no code', { next: NEXT }],
    ['no next', { code: 'install-code' }],
    ['a next URL off vercel.com', { code: 'install-code', next: 'https://evil.example/' }],
    ['a next URL too long for the sign-in cookie', { code: 'install-code', next: `${NEXT}?${'x'.repeat(600)}` }],
    ['a next URL that only grows too long once encoded', { code: 'install-code', next: `${NEXT}?${'é'.repeat(100)}` }],
  ])('refuses %s without spending the code', async (_: string, query: Record<string, string>) => {
    const res = await install(query)
    expect(res.status).toBe(400)
    expect(res.text).toContain('Install Link Not Valid')
    expect(installExchanges).toHaveLength(0)
  })

  it('says the link expired when Vercel refuses the code', async () => {
    const res = await install({ code: 'spent-code', next: NEXT })
    expect(res.status).toBe(400)
    expect(res.text).toContain('Install Link Expired')
    expect(setCookies(res)).toHaveLength(0)
    expect(errorLog.join('\n')).toMatch(/^\[vercel\] install code exchange failed error=Error message="Vercel install code exchange failed with 4\d\d"$/m)
  })
})

describe('POST /vercel/projects and /oauth/callback: install', () => {
  it('sends the picked projects through Sign in with Paubox, then writes the key and returns to Vercel', async () => {
    const { cookie } = await picker()
    const toApproval = await submit(cookie, 'project=prj_web&project=prj_docs')

    expect(toApproval.status).toBe(302)
    const approval = new URL(toApproval.headers['location'] as string)
    expect(`${approval.origin}${approval.pathname}`).toBe('https://next.paubox.test/mcp/approval')
    expect(approval.searchParams.get('client')).toBe('vercel')
    expect(approval.searchParams.get('vercel_team')).toBe('Acme Health (acme)')
    expect(cookieValue(toApproval, VERCEL_COOKIE)).toBe(`${VERCEL_COOKIE}=`)

    const done = await approve(toApproval)
    expect(done.status).toBe(302)
    expect(done.headers['location']).toBe(NEXT)
    expect(redeems).toHaveLength(1)
    expect(redeems[0].external_ref).toBe(INSTALLATION)
    const key = `pk_vercel_${redeems[0].code}`
    expect(ours('prj_web')?.value).toBe(key)
    expect(ours('prj_docs')?.value).toBe(key)
    expect(ours('prj_api')).toBeUndefined()
    expect(cookieValue(done, SIGN_IN_COOKIE)).toBe(`${SIGN_IN_COOKIE}=`)
  })

  it('takes the installation from the cookie only, and ignores projects it cannot reach', async () => {
    const { cookie } = await picker()
    const toApproval = await submit(cookie, 'project=prj_web&project=prj_not_ours&installationId=icfg_victim')
    await approve(toApproval)

    expect(redeems[0].external_ref).toBe(INSTALLATION)
    expect(envCreates.map((c) => c.projectId)).toEqual(['prj_web'])
  })

  it('returns to Vercel without signing in when nothing is picked', async () => {
    const { cookie } = await picker()
    const res = await submit(cookie, '')
    expect(res.status).toBe(302)
    expect(res.headers['location']).toBe(NEXT)
    expect(redeems).toHaveLength(0)
  })

  it('refuses a POST without the cookie, so a forged form names no installation', async () => {
    const res = await submit(undefined, 'project=prj_web')
    expect(res.status).toBe(400)
    expect(res.text).toContain('Session Expired')
    expect(envCreates).toHaveLength(0)
  })

  it('refuses a verified session that never learned the team', async () => {
    const sealed = await sealVercelSession({ installationId: INSTALLATION, verified: true, mode: 'install', next: NEXT })
    const res = await submit(`${VERCEL_COOKIE}=${sealed}`, 'project=prj_web')
    expect(res.status).toBe(400)
    expect(redeems).toHaveLength(0)
  })

  it('refuses more new projects than the sign-in cookie can carry', async () => {
    projects = Array.from({ length: 51 }, (_, i) => ({ id: `prj_${i}`, name: `p${i}` }))
    pageSize = 100
    const { cookie } = await picker()
    const res = await submit(cookie, projects.map((p) => `project=${p.id}`).join('&'))
    expect(res.status).toBe(400)
    expect(res.text).toContain('Add up to 50 projects at a time.')
  })

  it("names the projects that kept their own PAUBOX_API_KEY and doesn't overwrite them", async () => {
    envs.set('prj_api', [{ id: 'env_theirs', key: 'PAUBOX_API_KEY', value: 'pk_their_own' }])
    const { cookie } = await picker()
    const done = await approve(await submit(cookie, 'project=prj_web&project=prj_api'))

    expect(done.status).toBe(200)
    expect(done.text).toContain('Some Projects Not Updated')
    expect(done.text).toContain('Added PAUBOX_API_KEY to 1 project. Redeploy to use it.')
    expect(done.text).toContain('Vercel refused adding it to api.')
    expect(unescapeHtml(done.text)).toContain(`<a class="open" href="${NEXT}">Return to Vercel</a>`)
    expect(done.text).not.toContain('window.location.href')
    expect(envs.get('prj_api')).toEqual([{ id: 'env_theirs', key: 'PAUBOX_API_KEY', value: 'pk_their_own' }])
  })

  it('writes nothing when the user cancels at the approval page', async () => {
    const { cookie } = await picker()
    const done = await approve(await submit(cookie, 'project=prj_web'), { deny: true })

    expect(done.status).toBe(200)
    expect(done.text).toContain('Paubox Not Connected')
    expect(redeems).toHaveLength(0)
    expect(envCreates).toHaveLength(0)
  })

  it('revokes the key when no project could take it', async () => {
    envs.set('prj_web', [{ id: 'env_theirs', key: 'PAUBOX_API_KEY', value: 'pk_their_own' }])
    const { cookie } = await picker()
    const done = await approve(await submit(cookie, 'project=prj_web'))

    expect(done.text).toContain('No project got a key.')
    expect(revokedKeys).toEqual([`pk_vercel_${redeems[0].code}`])
  })

  it("keeps the key when Vercel didn't answer, since the write may have landed", async () => {
    envPostStatus = 503
    const { cookie } = await picker()
    const done = await approve(await submit(cookie, 'project=prj_web'))

    expect(done.text).toContain('No Projects Updated')
    expect(done.text).toContain("Vercel didn&#39;t answer for web.")
    expect(done.text).not.toContain('Some Projects Not Updated')
    expect(revokedKeys).toHaveLength(0)
  })

  it('still answers when revoking the unused key fails', async () => {
    revokeKeyStatus = 500
    envs.set('prj_web', [{ id: 'env_theirs', key: 'PAUBOX_API_KEY', value: 'pk_their_own' }])
    const { cookie } = await picker()
    const done = await approve(await submit(cookie, 'project=prj_web'))

    expect(done.status).toBe(200)
    expect(done.text).toContain('No project got a key.')
    expect(revokedKeys).toHaveLength(1)
  })

  it('mints no key when Vercel stops answering for the installation', async () => {
    const { cookie } = await picker()
    const toApproval = await submit(cookie, 'project=prj_web')
    installTokenStatus = 500
    const done = await approve(toApproval)

    expect(done.text).toContain('Could Not Connect Paubox')
    expect(redeems).toHaveLength(0)
    expect(errorLog).toContain('[vercel] connect failed error=Error message="Vercel installation token failed with 500"')
  })

  it('treats an approval-page error other than a cancel as a failure', async () => {
    const { cookie } = await picker()
    const toApproval = await submit(cookie, 'project=prj_web')
    const approval = new URL(toApproval.headers['location'] as string)
    const done = await request(testServer.baseUrl)
      .get('/oauth/callback')
      .query({ error: 'server_error', state: approval.searchParams.get('state')! })
      .set('Cookie', cookieValue(toApproval, SIGN_IN_COOKIE)!)

    expect(done.text).toContain('Could Not Connect Paubox')
    expect(done.text).not.toContain('You canceled')
  })

  it('says so when IAM cannot redeem the grant', async () => {
    redeemStatus = 500
    const { cookie } = await picker()
    const done = await approve(await submit(cookie, 'project=prj_web'))

    expect(done.status).toBe(200)
    expect(done.text).toContain('Could Not Connect Paubox')
    expect(envCreates).toHaveLength(0)
    expect(errorLog.join('\n')).toMatch(/^\[vercel\] connect failed error=Error message="IAM redeem failed with 500 \(request pbmcp-[0-9a-f-]+\)"$/m)
  })

  it('logs why when Vercel fails while saving the picked projects', async () => {
    const { cookie } = await picker()
    installTokenStatus = 500
    const res = await submit(cookie, 'project=prj_web')

    expect(res.text).toContain('Could Not Reach Vercel')
    expect(errorLog).toContain('[vercel] project update failed error=Error message="Vercel installation token failed with 500"')
  })
})

describe('Configure', () => {
  const configure = (configurationId: string) =>
    request(testServer.baseUrl).get('/vercel/configure').query({ configurationId })

  async function signedInPicker(userCode = 'member-code') {
    const start = await configure(INSTALLATION)
    const signIn = new URL(start.headers['location'] as string)
    const res = await returnFromVercel(start, userCode)
    return { start, signIn, res, cookie: cookieValue(res, VERCEL_COOKIE) }
  }

  it('sends the visitor to Sign in with Vercel with PKCE before showing anything', async () => {
    const res = await configure(INSTALLATION)
    expect(res.status).toBe(302)
    const url = new URL(res.headers['location'] as string)
    expect(`${url.origin}${url.pathname}`).toBe('https://vercel.com/oauth/authorize')
    expect(url.searchParams.get('client_id')).toBe('cl_sign_in_app')
    expect(url.searchParams.get('redirect_uri')).toBe(`${testServer.baseUrl}/vercel/configure/callback`)
    expect(url.searchParams.get('code_challenge')).toMatch(/^[A-Za-z0-9_-]{43}$/)
    expect(cookieValue(res, VERCEL_COOKIE)).toBeDefined()
  })

  it('offers Configure again when the visitor cancels Sign in with Vercel', async () => {
    const res = await returnFromVercel(await configure(INSTALLATION), null)
    expect(res.text).toContain('Not Signed In')
    expect(res.text).toContain('Open Configure on the Paubox integration in Vercel to try again.')
    expect(res.text).not.toContain('no project has a key yet')
  })

  it('refuses an ID that is not an installation ID', async () => {
    const res = await configure('../v2/user')
    expect(res.status).toBe(400)
  })

  it('shows a team member the picker with the projects that have our key checked, and revokes their Vercel token', async () => {
    envs.set('prj_api', [{ id: 'env_ours', key: 'PAUBOX_API_KEY', value: 'pk_old', configurationId: INSTALLATION }])
    const { signIn, res } = await signedInPicker()

    expect(res.status).toBe(200)
    expect(res.text).toContain('Choose Projects')
    expect(res.text).toContain('Vercel team: <strong>Acme Health (acme)</strong>')
    expect(checkedProjects(res.text)).toEqual(['prj_api'])
    expect(userCodeExchanges[0].code_verifier).toBeDefined()
    expect(challengeOf(userCodeExchanges[0].code_verifier)).toBe(signIn.searchParams.get('code_challenge'))
    expect(revokedUserTokens).toEqual(['user-member'])
  })

  it.each([
    ['someone outside the team', 'outsider-code', 'MEMBER'],
    ['a team viewer', 'member-code', 'VIEWER'],
  ])('refuses %s and revokes their Vercel token', async (_: string, code: string, role: string) => {
    teamRole = role
    const { res, cookie } = await signedInPicker(code)

    expect(res.status).toBe(403)
    expect(res.text).toContain('Only an owner or member of the Vercel team that installed Paubox can choose its projects.')
    expect(revokedUserTokens).toHaveLength(1)
    expect(cookie).toBe(`${VERCEL_COOKIE}=`)
  })

  it("says Vercel failed when it won't say who signed in, and still revokes the token", async () => {
    userinfoStatus = 500
    const { res } = await signedInPicker()

    expect(res.text).toContain('Could Not Reach Vercel')
    expect(revokedUserTokens).toEqual(['user-member'])
    expect(memberRequests).toBe(0)
  })

  it("revokes the visitor's Vercel token even when the installation can't be reached", async () => {
    installTokenStatus = 500
    const { res } = await signedInPicker()

    expect(res.text).toContain('Could Not Reach Vercel')
    expect(revokedUserTokens).toEqual(['user-member'])
  })

  it('refuses a callback whose state does not match', async () => {
    const start = await configure(INSTALLATION)
    const res = await request(testServer.baseUrl)
      .get('/vercel/configure/callback')
      .query({ code: 'member-code', state: 'forged' })
      .set('Cookie', cookieValue(start, VERCEL_COOKIE)!)
    expect(res.status).toBe(400)
    expect(userCodeExchanges).toHaveLength(0)
    // A stray callback leaves the real sign-in's cookie alone.
    expect(setCookies(res)).toHaveLength(0)
  })

  it('refuses to apply a pick from a session that has not passed Sign in with Vercel', async () => {
    const start = await configure(INSTALLATION)
    const res = await submit(cookieValue(start, VERCEL_COOKIE), 'project=prj_web')
    expect(res.status).toBe(400)
    expect(envCreates).toHaveLength(0)
  })

  it('removes the key from an unchecked project without asking for Paubox sign-in', async () => {
    envs.set('prj_web', [{ id: 'env_ours', key: 'PAUBOX_API_KEY', value: 'pk_old', configurationId: INSTALLATION }])
    envs.set('prj_api', [{ id: 'env_ours2', key: 'PAUBOX_API_KEY', value: 'pk_old', configurationId: INSTALLATION }])
    const { cookie } = await signedInPicker()
    const res = await submit(cookie, 'project=prj_api')

    expect(res.status).toBe(200)
    expect(res.text).toContain('Removed PAUBOX_API_KEY from web. Redeploy to stop using it.')
    expect(ours('prj_web')).toBeUndefined()
    expect(ours('prj_api')?.value).toBe('pk_old')
    expect(redeems).toHaveLength(0)
  })

  it('gives a newly checked project a new key and leaves the existing ones alone', async () => {
    envs.set('prj_web', [{ id: 'env_ours', key: 'PAUBOX_API_KEY', value: 'pk_old', configurationId: INSTALLATION }])
    const { cookie } = await signedInPicker()
    const done = await approve(await submit(cookie, 'project=prj_web&project=prj_docs'))

    expect(done.status).toBe(200)
    expect(done.text).toContain('Projects Updated')
    expect(done.text).toContain('Added PAUBOX_API_KEY to 1 project. Redeploy to use it.')
    expect(redeems[0].external_ref).toBe(INSTALLATION)
    expect(ours('prj_docs')?.value).toBe(`pk_vercel_${redeems[0].code}`)
    expect(ours('prj_web')?.value).toBe('pk_old')
    expect(envCreates.map((c) => c.projectId)).toEqual(['prj_docs'])
  })
})

describe('POST /vercel/webhook', () => {
  const removed = JSON.stringify({ type: 'integration-configuration.removed', payload: { configuration: { id: INSTALLATION, projects: [] } } })
  const sign = (body: string) => createHmac('sha1', 'integration-secret').update(body).digest('hex')
  const webhook = (body: string, signature?: string) => {
    const req = request(testServer.baseUrl).post('/vercel/webhook').set('Content-Type', 'application/json').send(body)
    return signature ? req.set('x-vercel-signature', signature) : req
  }

  it('revokes every key for the installation when it is removed', async () => {
    const res = await webhook(removed, sign(removed))
    expect(res.status).toBe(204)
    expect(revokes).toEqual([{ body: { client: 'vercel', external_ref: INSTALLATION }, awsAuth: true }])
  })

  it.each([
    ['no signature', undefined],
    ['a wrong signature', sign('{}')],
  ])('refuses a request with %s', async (_: string, signature: string | undefined) => {
    const res = await webhook(removed, signature)
    expect(res.status).toBe(401)
    expect(revokes).toHaveLength(0)
  })

  it('ignores other events', async () => {
    const body = JSON.stringify({ type: 'project.created', payload: { project: { id: 'prj_new' } } })
    const res = await webhook(body, sign(body))
    expect(res.status).toBe(204)
    expect(revokes).toHaveLength(0)
  })

  it('answers 5xx when IAM fails, so Vercel retries', async () => {
    revokeStatus = 500
    const res = await webhook(removed, sign(removed))
    expect(res.status).toBe(502)
    expect(errorLog.join('\n')).toMatch(/^\[vercel\] uninstall revoke failed error=Error message="IAM revoke failed with 500 \(request pbmcp-[0-9a-f-]+\)"$/m)
  })
})
