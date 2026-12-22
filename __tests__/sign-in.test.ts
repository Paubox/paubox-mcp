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
import { redirectToClient } from '../lib/client-redirect'
import { verifyAccessToken } from '../lib/oauth-jwt'
import { cancelTarget, closeTestServer, createTestServer, type TestServer } from './test-helpers'

const CLAUDE_REDIRECT = 'https://claude.ai/api/mcp/auth_callback'
const CHATGPT_REDIRECT = 'https://chatgpt.com/connector_platform_oauth_redirect'
const CURSOR_REDIRECT = 'https://www.cursor.com/agents/mcp/oauth/callback'
const PERPLEXITY_REDIRECT = 'https://www.perplexity.ai/rest/connections/oauth_callback'
const PERPLEXITY_ENTERPRISE_REDIRECT = 'https://enterprise.perplexity.ai/rest/connections/oauth_callback'
const PERPLEXITY_TESTING_REDIRECT = 'https://testing.perplexity.ai/rest/connections/oauth_callback'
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
// api_key_entitlements: Marketing only, or this status.
let entitlementsStatus = 200
const entitlementChecks: string[] = []
let iam: http.Server
let testServer: TestServer

beforeAll(async () => {
  iam = http.createServer((req, res) => {
    let raw = ''
    req.on('data', (chunk) => (raw += chunk))
    req.on('end', () => {
      res.setHeader('content-type', 'application/json')
      if (req.url === '/v1/api_key_entitlements') {
        entitlementChecks.push(req.headers.authorization ?? '')
        const scopes = { customer_id: 7, key_id: 9, scopes: [{ scope: 'marketing' }] }
        return res.writeHead(entitlementsStatus).end(JSON.stringify(entitlementsStatus === 200 ? scopes : {}))
      }
      const body = JSON.parse(raw || '{}')
      redeems.push({ headers: req.headers, body })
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
  entitlementsStatus = 200
  entitlementChecks.length = 0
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
async function beginSignIn(redirectUri = CLAUDE_REDIRECT, overrides: Record<string, string> = {}) {
  const res = await startSignIn(redirectUri, overrides)
  const approval = new URL(res.headers['location'] as string)
  return {
    cookie: setCookie(res)!.split(';')[0],
    state: approval.searchParams.get('state')!,
    challenge: approval.searchParams.get('code_challenge')!,
  }
}

const unescapeHtml = (s: string) =>
  s.replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&')

/** The URL a hand-off page's script opens and its link points at, and its CSP nonce. */
function handOff(res: request.Response) {
  const script = /<script nonce="([^"]+)">window\.location\.href = (.+?)<\/script>/.exec(res.text)!
  const link = /<a class="open" href="([^"]*)">/.exec(res.text)!
  return { nonce: script[1], scriptUrl: JSON.parse(script[2]) as string, linkUrl: unescapeHtml(link[1]) }
}

function expectHandOffHeaders(res: request.Response, nonce: string) {
  expect(res.status).toBe(200)
  expect(res.headers['content-type']).toBe('text/html; charset=utf-8')
  expect(res.headers['cache-control']).toBe('no-store')
  expect(res.headers['referrer-policy']).toBe('no-referrer')
  expect(res.headers['x-frame-options']).toBe('DENY')
  const csp = res.headers['content-security-policy'] as string
  expect(csp).toContain(`script-src 'nonce-${nonce}'`)
  expect(csp).toContain("default-src 'none'")
  expect(csp).toContain("frame-ancestors 'none'")
  expect(csp).not.toContain('unsafe-inline')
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
    ['https://chatgpt.com/connector/oauth/KN_DKHFAYhYX', 'chatgpt'],
    [CURSOR_REDIRECT, 'cursor'],
    [PERPLEXITY_REDIRECT, 'perplexity'],
    ['https://www.perplexity.com/rest/connections/oauth_callback', 'perplexity'],
    [PERPLEXITY_ENTERPRISE_REDIRECT, 'perplexity'],
    ['https://enterprise.perplexity.com/rest/connections/oauth_callback', 'perplexity'],
    ['https://staging.perplexity.ai/rest/connections/oauth_callback', 'perplexity'],
    ['https://staging.perplexity.com/rest/connections/oauth_callback', 'perplexity'],
    [PERPLEXITY_TESTING_REDIRECT, 'perplexity'],
    ['https://testing.perplexity.com/rest/connections/oauth_callback', 'perplexity'],
    ['https://vertexaisearch.cloud.google.com/oauth-redirect', 'gemini'],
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

  it('hands Claude desktop\'s claude:// callback a page that opens the app, and its code exchanges for a token', async () => {
    const flow = await beginSignIn(CLAUDE_DESKTOP_REDIRECT)
    grants.set('grant-desktop', flow.challenge)

    const res = await callback({ code: 'grant-desktop', state: flow.state }, flow.cookie)

    const page = handOff(res)
    expectHandOffHeaders(res, page.nonce)
    expect(setCookie(res)).toMatch(new RegExp(`^${COOKIE_NAME}=; Path=/; Max-Age=0;`))
    expect(res.text).toContain('Connected to Paubox')
    expect(res.text).toContain('Return to Claude to continue. You can close this tab.')
    expect(res.text).toContain('>Open Claude</a>')
    expect(page.linkUrl).toBe(page.scriptUrl)
    const target = new URL(page.scriptUrl)
    // origin is "null" for a custom scheme such as claude://
    expect(`${target.protocol}//${target.host}${target.pathname}`).toBe(CLAUDE_DESKTOP_REDIRECT)
    expect([...target.searchParams.keys()].sort()).toEqual(['code', 'iss', 'state'])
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

  it('hands Claude desktop a "Connection canceled" page carrying access_denied when the user cancels', async () => {
    const flow = await beginSignIn(CLAUDE_DESKTOP_REDIRECT)

    const res = await callback({ error: 'access_denied', state: flow.state }, flow.cookie)

    const page = handOff(res)
    expectHandOffHeaders(res, page.nonce)
    expect(res.text).toContain('Connection canceled')
    expect(res.text).toContain('Return to Claude to continue. You can close this tab.')
    expect(page.linkUrl).toBe(page.scriptUrl)
    const target = new URL(page.scriptUrl)
    expect(`${target.protocol}//${target.host}${target.pathname}`).toBe(CLAUDE_DESKTOP_REDIRECT)
    expect(Object.fromEntries(target.searchParams)).toEqual({
      error: 'access_denied',
      state: 'client-state',
      iss: await metadataIssuer(),
    })
    expect(redeems).toHaveLength(0)
  })

  it('hands Claude desktop the error when IAM fails', async () => {
    const flow = await beginSignIn(CLAUDE_DESKTOP_REDIRECT)
    iamStatusOverride = 500

    const res = await callback({ code: 'grant-x', state: flow.state }, flow.cookie)

    const page = handOff(res)
    expectHandOffHeaders(res, page.nonce)
    expect(res.text).toContain('Could not connect to Paubox')
    expect(res.text).toContain('Paubox could not finish signing you in. Connect again.')
    expect(new URL(page.scriptUrl).searchParams.get('error')).toBe('server_error')
    expect(new URL(page.scriptUrl).searchParams.get('code')).toBeNull()
  })

  it('escapes a hostile client state in both the script and the link', async () => {
    const hostile = `"'</script><script>alert(1)</script><a href="x">&amp;`
    const flow = await beginSignIn(CLAUDE_DESKTOP_REDIRECT, { state: hostile })
    grants.set('grant-hostile', flow.challenge)

    const res = await callback({ code: 'grant-hostile', state: flow.state }, flow.cookie)

    expect(res.text).not.toContain('<script>alert(1)')
    expect(res.text).not.toContain('<a href="x">')
    const page = handOff(res)
    expect(new URL(page.scriptUrl).searchParams.get('state')).toBe(hostile)
    expect(page.linkUrl).toBe(page.scriptUrl)
  })

  it('still sends an http loopback callback a plain 302', async () => {
    const flow = await beginSignIn('http://localhost:33418/callback')
    grants.set('grant-loopback', flow.challenge)

    const res = await callback({ code: 'grant-loopback', state: flow.state }, flow.cookie)

    expect(res.status).toBe(302)
    const target = new URL(res.headers['location'] as string)
    expect(`${target.origin}${target.pathname}`).toBe('http://localhost:33418/callback')
    expect(target.searchParams.get('code')).toBeTruthy()
    expect(res.text).toBe('')
  })

  const exchangeFrom = async (location: string) =>
    request(testServer.baseUrl)
      .post('/oauth/token')
      .type('form')
      .send({
        grant_type: 'authorization_code',
        code: new URL(location).searchParams.get('code'),
        code_verifier: CLIENT_VERIFIER,
        redirect_uri: CLAUDE_REDIRECT,
      })

  it('reads the new key\'s scopes right after the redeem, so the first token keeps them when IAM can\'t answer at the exchange', async () => {
    const flow = await beginSignIn()
    grants.set('grant-scoped', flow.challenge)

    const res = await callback({ code: 'grant-scoped', state: flow.state }, flow.cookie)
    expect(entitlementChecks).toEqual(['Bearer pk_signed_in_grant-scoped'])
    entitlementsStatus = 503
    const token = await exchangeFrom(res.headers['location'] as string)

    expect(token.status).toBe(200)
    expect((await verifyAccessToken(token.body.access_token)).scopes).toEqual(['marketing'])
  })

  it('seals no scopes when IAM can\'t say at sign-in either, so the first token lists only the credential-free tools', async () => {
    entitlementsStatus = 503
    const flow = await beginSignIn()
    grants.set('grant-unread', flow.challenge)

    const res = await callback({ code: 'grant-unread', state: flow.state }, flow.cookie)
    expect(res.status).toBe(302)
    const token = await exchangeFrom(res.headers['location'] as string)

    expect(token.status).toBe(200)
    expect((await verifyAccessToken(token.body.access_token)).scopes).toEqual([])
    expect(entitlementChecks).toHaveLength(2)
  })

  it('refuses an app-link scheme other than claude:, without putting the URL in the page', async () => {
    const res = redirectToClient(new URL('cursor://cursor.com/callback?code=secret-code&state=s'), 'cursor')
    expect(res.status).toBe(400)
    const html = await res.text()
    expect(html).toContain('Could not connect to Paubox')
    expect(html).not.toContain('secret-code')
    expect(html).not.toContain('<script')
    expect(res.headers.get('cache-control')).toBe('no-store')
  })

  it('names "your app" when the flow doesn\'t say which client it was', () => {
    const res = redirectToClient(new URL('claude://claude.ai/mcp-auth-callback/sdk?code=c'), undefined)
    expect(res.status).toBe(200)
    return res.text().then((html) => {
      expect(html).toContain('Return to your app to continue. You can close this tab.')
      expect(html).toContain('>Open your app</a>')
    })
  })

  it('hands the paste-a-key fallback\'s code to Claude desktop with the same page', async () => {
    const res = await withoutEnv('PAUBOX_IAM_URL', () =>
      request(testServer.baseUrl)
        .post('/oauth/authorize')
        .type('form')
        .send({ ...clientParams(CLAUDE_DESKTOP_REDIRECT), apiKey: 'pk_test_valid_api_key_1234567890' }),
    )

    const page = handOff(res)
    expectHandOffHeaders(res, page.nonce)
    expect(res.text).toContain('Connected to Paubox')
    expect(new URL(page.scriptUrl).searchParams.get('code')).toBeTruthy()
    expect(new URL(page.scriptUrl).searchParams.get('state')).toBe('client-state')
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

  const EXPIRED = 'Return to your app and connect again.'
  const CLEARED = new RegExp(`^${COOKIE_NAME}=; Path=/; Max-Age=0;`)

  it('refuses a callback without the sign-in cookie and never calls IAM', async () => {
    const flow = await beginSignIn()
    const res = await callback({ code: 'grant-1', state: flow.state })
    expect(res.status).toBe(400)
    expect(res.text).toContain('Sign-in expired')
    expect(res.text).toContain(EXPIRED)
    expect(setCookie(res)).toMatch(CLEARED)
    expect(redeems).toHaveLength(0)
  })

  it('refuses a state that does not match the cookie', async () => {
    const flow = await beginSignIn()
    const other = await beginSignIn()
    const res = await callback({ code: 'grant-1', state: other.state }, flow.cookie)
    expect(res.status).toBe(400)
    expect(res.text).toContain('Sign-in expired')
    expect(res.text).toContain(EXPIRED)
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
