// "Sign in with Paubox" through the real routes: GET /oauth/authorize sends the
// browser straight to the approval page, and /oauth/callback redeems IAM's one-time code for a key and hands the MCP
// client an ordinary auth code. IAM is a local mock that checks PKCE.

process.env.JWT_SECRET = 'test-jwt-secret-for-sign-in-tests-32-chars'
process.env.PAUBOX_SIGN_IN_APPROVAL_URL = 'https://next.paubox.test/mcp/approval'
process.env.AWS_ACCESS_KEY_ID = 'AKIDEXAMPLE'
process.env.AWS_SECRET_ACCESS_KEY = 'wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY'
delete process.env.AWS_SESSION_TOKEN
delete process.env.AWS_PROFILE

import { createHash } from 'crypto'
import http from 'http'
import type { AddressInfo } from 'net'
import request from 'supertest'
import { verifyAccessToken } from '../lib/oauth-jwt'
import { cancelTarget, closeTestServer, createTestServer, type TestServer } from './test-helpers'

const CLAUDE_REDIRECT = 'https://claude.ai/api/mcp/auth_callback'
const CHATGPT_REDIRECT = 'https://chatgpt.com/connector_platform_oauth_redirect'
const CURSOR_REDIRECT = 'https://www.cursor.com/agents/mcp/oauth/callback'
const CLAUDE_DESKTOP_REDIRECT = 'claude://claude.ai/mcp-auth-callback/sdk'
const CLIENT_VERIFIER = 'client-code-verifier-for-sign-in-tests-0123456789'
const challengeOf = (verifier: string) => createHash('sha256').update(verifier).digest('base64url')
const CLIENT_CHALLENGE = challengeOf(CLIENT_VERIFIER)
const COOKIE_NAME = '__Host-paubox-mcp-sign-in'

// Mock IAM redeem: honours codes the test registered with their PKCE
// challenge, once each, like the real endpoint.
const grants = new Map<string, string>()
const redeems: Array<{ headers: http.IncomingHttpHeaders; body: { code?: string; code_verifier?: string } }> = []
let iamStatusOverride: number | null = null
let iam: http.Server
let testServer: TestServer

beforeAll(async () => {
  iam = http.createServer((req, res) => {
    let raw = ''
    req.on('data', (chunk) => (raw += chunk))
    req.on('end', () => {
      const body = JSON.parse(raw || '{}')
      redeems.push({ headers: req.headers, body })
      res.setHeader('content-type', 'application/json')
      if (iamStatusOverride) {
        res.writeHead(iamStatusOverride).end('{}')
      } else if (req.url === '/v2/api_key_grants/redeem' && grants.get(body.code) === challengeOf(body.code_verifier ?? '')) {
        grants.delete(body.code)
        res.writeHead(201).end(JSON.stringify({ id: 'key-id', api_key: `pk_signed_in_${body.code}` }))
      } else {
        res.writeHead(400).end(JSON.stringify({ error: 'invalid_grant' }))
      }
    })
  })
  await new Promise<void>((resolve) => iam.listen(0, '127.0.0.1', () => resolve()))
  process.env.PAUBOX_IAM_URL = `http://127.0.0.1:${(iam.address() as AddressInfo).port}`
  testServer = await createTestServer()
}, 15000)

afterAll(async () => {
  await closeTestServer(testServer)
  iam.closeAllConnections()
  await new Promise<void>((resolve) => iam.close(() => resolve()))
})

beforeEach(() => {
  grants.clear()
  redeems.length = 0
  iamStatusOverride = null
})

async function withoutEnv<T>(name: string, run: () => Promise<T>): Promise<T> {
  const saved = process.env[name]
  delete process.env[name]
  try {
    return await run()
  } finally {
    process.env[name] = saved
  }
}

const clientParams = (redirectUri: string) => ({
  client_id: 'client-1',
  redirect_uri: redirectUri,
  state: 'client-state',
  code_challenge: CLIENT_CHALLENGE,
  code_challenge_method: 'S256',
  response_type: 'code',
})

function startSignIn(redirectUri = CLAUDE_REDIRECT, overrides: Record<string, string> = {}) {
  return request(testServer.baseUrl)
    .get('/oauth/authorize')
    .query({ ...clientParams(redirectUri), ...overrides })
}

function setCookie(res: request.Response): string | undefined {
  return ([] as string[]).concat(res.headers['set-cookie'] ?? [])[0]
}

/** Start sign-in as the browser would; returns what the approval page receives. */
async function beginSignIn(redirectUri = CLAUDE_REDIRECT) {
  const res = await startSignIn(redirectUri)
  const approval = new URL(res.headers['location'] as string)
  return {
    cookie: setCookie(res)!.split(';')[0],
    state: approval.searchParams.get('state')!,
    challenge: approval.searchParams.get('code_challenge')!,
  }
}

function callback(query: Record<string, string>, cookie?: string) {
  const req = request(testServer.baseUrl).get('/oauth/callback').query(query)
  return cookie ? req.set('Cookie', cookie) : req
}

async function metadataIssuer(): Promise<string> {
  const res = await request(testServer.baseUrl).get('/.well-known/oauth-authorization-server')
  return res.body.issuer
}

describe('/oauth/authorize — Sign in with Paubox', () => {
  it('sends the browser straight to the approval page with our own PKCE challenge and state, and sets the sign-in cookie', async () => {
    // A client's link is a cross-site navigation, and that is the normal way in.
    const res = await startSignIn().set('Sec-Fetch-Site', 'cross-site')

    expect(res.status).toBe(302)
    expect(res.headers['cache-control']).toBe('no-store')
    const approval = new URL(res.headers['location'] as string)
    expect(`${approval.origin}${approval.pathname}`).toBe('https://next.paubox.test/mcp/approval')
    expect(approval.searchParams.get('client')).toBe('claude')
    expect(approval.searchParams.get('code_challenge')).toMatch(/^[A-Za-z0-9_-]{43}$/)
    expect(approval.searchParams.get('code_challenge')).not.toBe(CLIENT_CHALLENGE)
    expect(approval.searchParams.get('state')).toMatch(/^[A-Za-z0-9_-]{43}$/)
    expect(approval.searchParams.get('state')).not.toBe('client-state')
    expect(setCookie(res)).toMatch(
      new RegExp(`^${COOKIE_NAME}=[\\w.-]+; Path=/; Max-Age=600; HttpOnly; Secure; SameSite=Lax$`),
    )
    expect(res.text).toBe('')
    expect(redeems).toHaveLength(0)
  })

  it.each([
    [CLAUDE_REDIRECT, 'claude'],
    [CHATGPT_REDIRECT, 'chatgpt'],
    [CURSOR_REDIRECT, 'cursor'],
    [CLAUDE_DESKTOP_REDIRECT, 'claude'],
    ['http://localhost:33418/callback', 'local'],
    ['http://127.0.0.1:5000/cb', 'local'],
  ])('names the client from the callback %s as %s', async (redirectUri: string, client: string) => {
    const res = await startSignIn(redirectUri)
    expect(new URL(res.headers['location'] as string).searchParams.get('client')).toBe(client)
  })

  it.each([
    ['a response_type other than code', { response_type: 'token' }, 'unsupported_response_type'],
    ['no response_type', { response_type: '' }, 'unsupported_response_type'],
    ['a callback outside the allowlist', { redirect_uri: 'https://evil.example.com/callback' }, 'invalid_redirect_uri'],
    ['a callback that is not a URL', { redirect_uri: 'not a url' }, 'invalid_redirect_uri'],
    ['an https localhost callback', { redirect_uri: 'https://localhost:3000/cb' }, 'invalid_redirect_uri'],
    ['no PKCE challenge', { code_challenge: '' }, 'invalid_request'],
    ['the plain PKCE method', { code_challenge_method: 'plain' }, 'invalid_request'],
  ])('refuses %s before starting sign-in', async (_label: string, overrides: Record<string, string>, error: string) => {
    const res = await startSignIn(CLAUDE_REDIRECT, overrides)
    expect(res.status).toBe(400)
    expect(res.text).toBe(error)
    expect(res.headers['location']).toBeUndefined()
    expect(setCookie(res)).toBeUndefined()
  })

  it('refuses a pasted API key when sign-in is configured, and issues no code', async () => {
    const res = await request(testServer.baseUrl)
      .post('/oauth/authorize')
      .type('form')
      .send({ ...clientParams(CLAUDE_REDIRECT), apiKey: 'pk_test_valid_api_key_1234567890' })

    expect(res.status).toBe(400)
    expect(res.text).toBe('sign_in_required')
    expect(res.headers['location']).toBeUndefined()
  })

  it.each(['PAUBOX_IAM_URL', 'PAUBOX_SIGN_IN_APPROVAL_URL'])(
    'shows the API key form, with Cancel, when %s is unset',
    async (name: string) => {
      const res = await withoutEnv(name, () =>
        request(testServer.baseUrl).get('/oauth/authorize').query(clientParams(CLAUDE_REDIRECT)),
      )

      expect(res.status).toBe(200)
      expect(res.text).toContain('name="apiKey"')
      expect(res.text).not.toContain('Sign In with Paubox')
      expect(res.text).not.toContain('Or use an API key')
      expect(setCookie(res)).toBeUndefined()
      const target = cancelTarget(res.text)
      expect(`${target.origin}${target.pathname}`).toBe(CLAUDE_REDIRECT)
      expect(target.searchParams.get('error')).toBe('access_denied')
      expect(target.searchParams.get('state')).toBe('client-state')
      expect(target.searchParams.get('iss')).toBe(await metadataIssuer())
    },
  )
})

describe('/oauth/callback', () => {
  it('redeems the IAM code and gives the client a code that exchanges for a token holding the new key', async () => {
    const flow = await beginSignIn()
    grants.set('grant-1', flow.challenge)

    const res = await callback({ code: 'grant-1', state: flow.state }, flow.cookie)

    expect(res.status).toBe(302)
    expect(res.headers['cache-control']).toBe('no-store')
    expect(res.headers['referrer-policy']).toBe('no-referrer')
    expect(setCookie(res)).toMatch(new RegExp(`^${COOKIE_NAME}=; Path=/; Max-Age=0;`))
    const target = new URL(res.headers['location'] as string)
    expect(`${target.origin}${target.pathname}`).toBe(CLAUDE_REDIRECT)
    expect(target.searchParams.get('state')).toBe('client-state')
    expect(target.searchParams.get('iss')).toBe(await metadataIssuer())
    expect(target.searchParams.get('error')).toBeNull()

    expect(redeems).toHaveLength(1)
    expect(redeems[0].headers['x-aws-auth']).toMatch(
      /^https:\/\/sts\.us-west-2\.amazonaws\.com\/\?Action=GetCallerIdentity&Version=2011-06-15&X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Credential=AKIDEXAMPLE%2F/,
    )

    const token = await request(testServer.baseUrl)
      .post('/oauth/token')
      .type('form')
      .send({
        grant_type: 'authorization_code',
        code: target.searchParams.get('code'),
        code_verifier: CLIENT_VERIFIER,
        redirect_uri: CLAUDE_REDIRECT,
      })
    expect(token.status).toBe(200)
    expect((await verifyAccessToken(token.body.access_token)).apiKey).toBe('pk_signed_in_grant-1')
  })

  it('issues a code that exchanges only with the client\'s own PKCE verifier', async () => {
    const flow = await beginSignIn()
    grants.set('grant-pkce', flow.challenge)
    const res = await callback({ code: 'grant-pkce', state: flow.state }, flow.cookie)
    const code = new URL(res.headers['location'] as string).searchParams.get('code')

    const token = await request(testServer.baseUrl)
      .post('/oauth/token')
      .type('form')
      .send({ grant_type: 'authorization_code', code, code_verifier: 'another-verifier-0123456789-0123456789-01234', redirect_uri: CLAUDE_REDIRECT })
    expect(token.status).toBe(401)
    expect(token.body.error).toBe('invalid_grant')
    expect(token.body.access_token).toBeUndefined()
  })

  it('delivers to Claude Code\'s desktop callback (claude://), and the code exchanges for a token there', async () => {
    const flow = await beginSignIn(CLAUDE_DESKTOP_REDIRECT)
    grants.set('grant-desktop', flow.challenge)

    const res = await callback({ code: 'grant-desktop', state: flow.state }, flow.cookie)

    expect(res.status).toBe(302)
    const target = new URL(res.headers['location'] as string)
    // origin is "null" for a custom scheme such as claude://
    expect(`${target.protocol}//${target.host}${target.pathname}`).toBe(CLAUDE_DESKTOP_REDIRECT)
    expect(target.searchParams.get('state')).toBe('client-state')
    expect(target.searchParams.get('iss')).toBe(await metadataIssuer())

    const token = await request(testServer.baseUrl)
      .post('/oauth/token')
      .type('form')
      .send({
        grant_type: 'authorization_code',
        code: target.searchParams.get('code'),
        code_verifier: CLIENT_VERIFIER,
        redirect_uri: CLAUDE_DESKTOP_REDIRECT,
      })
    expect(token.status).toBe(200)
    expect((await verifyAccessToken(token.body.access_token)).apiKey).toBe('pk_signed_in_grant-desktop')
  })

  it('returns access_denied to Claude Code\'s desktop callback when the user cancels', async () => {
    const flow = await beginSignIn(CLAUDE_DESKTOP_REDIRECT)

    const res = await callback({ error: 'access_denied', state: flow.state }, flow.cookie)

    const target = new URL(res.headers['location'] as string)
    expect(`${target.protocol}//${target.host}${target.pathname}`).toBe(CLAUDE_DESKTOP_REDIRECT)
    expect(target.searchParams.get('error')).toBe('access_denied')
    expect(redeems).toHaveLength(0)
  })

  it('returns access_denied to the client when the user cancels on the approval page', async () => {
    const flow = await beginSignIn(CHATGPT_REDIRECT)

    const res = await callback({ error: 'access_denied', state: flow.state }, flow.cookie)

    expect(res.status).toBe(302)
    const target = new URL(res.headers['location'] as string)
    expect(`${target.origin}${target.pathname}`).toBe(CHATGPT_REDIRECT)
    expect(Object.fromEntries(target.searchParams)).toEqual({
      error: 'access_denied',
      state: 'client-state',
      iss: await metadataIssuer(),
    })
    expect(setCookie(res)).toMatch(/Max-Age=0/)
    expect(redeems).toHaveLength(0)
  })

  it('returns server_error for any other error from the approval page', async () => {
    const flow = await beginSignIn()
    const res = await callback({ error: 'temporarily_unavailable', state: flow.state }, flow.cookie)
    expect(new URL(res.headers['location'] as string).searchParams.get('error')).toBe('server_error')
    expect(redeems).toHaveLength(0)
  })

  it.each([
    ['refuses the code', null],
    ['fails', 500],
  ])('returns server_error to the client when IAM %s', async (_label: string, status: number | null) => {
    const flow = await beginSignIn()
    iamStatusOverride = status

    const res = await callback({ code: 'unknown-grant', state: flow.state }, flow.cookie)

    expect(res.status).toBe(302)
    const target = new URL(res.headers['location'] as string)
    expect(`${target.origin}${target.pathname}`).toBe(CLAUDE_REDIRECT)
    expect(target.searchParams.get('error')).toBe('server_error')
    expect(target.searchParams.get('error_description')).toBe(
      'Paubox could not finish signing you in. Connect again.',
    )
    expect(target.searchParams.get('code')).toBeNull()
    expect(target.searchParams.get('state')).toBe('client-state')
    expect(redeems).toHaveLength(1)
  })

  const EXPIRED = 'Sign-in expired. Return to your app and connect again.'
  const CLEARED = new RegExp(`^${COOKIE_NAME}=; Path=/; Max-Age=0;`)

  it('refuses a callback without the sign-in cookie and never calls IAM', async () => {
    const flow = await beginSignIn()
    const res = await callback({ code: 'grant-1', state: flow.state })
    expect(res.status).toBe(400)
    expect(res.text).toBe(EXPIRED)
    expect(setCookie(res)).toMatch(CLEARED)
    expect(redeems).toHaveLength(0)
  })

  it('refuses a state that does not match the cookie', async () => {
    const flow = await beginSignIn()
    const other = await beginSignIn()
    const res = await callback({ code: 'grant-1', state: other.state }, flow.cookie)
    expect(res.status).toBe(400)
    expect(res.text).toBe(EXPIRED)
    expect(setCookie(res)).toMatch(CLEARED)
    expect(redeems).toHaveLength(0)
  })

  it('refuses a tampered cookie', async () => {
    const flow = await beginSignIn()
    const res = await callback({ code: 'grant-1', state: flow.state }, `${flow.cookie.slice(0, -4)}AAAA`)
    expect(res.status).toBe(400)
    expect(setCookie(res)).toMatch(CLEARED)
    expect(redeems).toHaveLength(0)
  })

  it('refuses when sign-in is not configured', async () => {
    const flow = await beginSignIn()
    const res = await withoutEnv('PAUBOX_IAM_URL', () => callback({ code: 'g', state: flow.state }, flow.cookie))
    expect(res.status).toBe(400)
    expect(redeems).toHaveLength(0)
  })
})
