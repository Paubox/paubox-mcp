// OAuth connections through the real routes, with a mock IAM: sign-in, tool
// credentials, refresh, disconnect, and API key connections beside them.

process.env.JWT_SECRET = 'test-jwt-secret-for-connection-tests-32-chars'
process.env.PAUBOX_SIGN_IN_APPROVAL_URL = 'https://next.paubox.test/mcp/approval'
process.env.AWS_ACCESS_KEY_ID = 'AKIATEST'
process.env.AWS_SECRET_ACCESS_KEY = 'test'

import { createHash } from 'crypto'
import http from 'http'
import type { AddressInfo } from 'net'
import request from 'supertest'
import { consumeRefreshToken, issueRefreshToken, verifyAccessToken } from '../lib/oauth-jwt'
import { closeTestServer, createTestServer, type TestServer } from './test-helpers'

const REDIRECT = 'https://claude.ai/api/mcp/auth_callback'
const VERIFIER = 'client-code-verifier-for-connection-tests-0123456789'
const CHALLENGE = createHash('sha256').update(VERIFIER).digest('base64url')

type Call = { route: string; form: Record<string, string>; bearer?: string; sts: boolean }
let calls: Call[]
let tokenAnswer: { status: number; body: unknown }
let issued: number
let iam: http.Server
let testServer: TestServer

const pair = (overrides: Record<string, unknown> = {}) => {
  issued += 1
  return {
    access_token: `pbca_access-${issued}`,
    refresh_token: `pbcr_refresh-${issued}`,
    expires_in: 3600,
    refresh_token_expires_in: 30 * 24 * 3600,
    ...overrides,
  }
}

beforeAll(async () => {
  iam = http.createServer((req, res) => {
    let raw = ''
    req.on('data', (chunk) => (raw += chunk))
    req.on('end', () => {
      const route = `${req.method} ${req.url}`
      const json = req.headers['content-type']?.includes('json')
      calls.push({
        route,
        form: json ? JSON.parse(raw) : Object.fromEntries(new URLSearchParams(raw)),
        bearer: req.headers.authorization,
        sts: !!req.headers['x-aws-auth'],
      })
      const answer = (status: number, body?: unknown) =>
        res.writeHead(status, { 'content-type': 'application/json' }).end(body ? JSON.stringify(body) : '')
      if (route === 'POST /oauth/token') return answer(tokenAnswer.status, tokenAnswer.body)
      if (route === 'POST /oauth/revoke') return answer(200)
      if (route === 'POST /v2/api_key_grants/redeem') return answer(201, { id: 1, api_key: 'plain-api-key' })
      if (route === 'DELETE /v2/authorized_apps/current') return answer(204)
      if (route === 'GET /v1/api_key_entitlements') {
        return answer(200, { customer_id: 7, key_id: 9, scopes: [{ scope: 'email_api' }] })
      }
      answer(404)
    })
  })
  await new Promise<void>((resolve) => iam.listen(0, '127.0.0.1', () => resolve()))
  process.env.PAUBOX_IAM_URL = `http://127.0.0.1:${(iam.address() as AddressInfo).port}`
  testServer = await createTestServer()
}, 30000)

afterAll(async () => {
  await closeTestServer(testServer)
  iam.closeAllConnections()
  await new Promise<void>((resolve) => iam.close(() => resolve()))
})

beforeEach(() => {
  process.env.PAUBOX_OAUTH_CONNECTIONS = 'true'
  calls = []
  issued = 0
  tokenAnswer = { status: 200, body: pair() }
})

async function startSignIn() {
  const res = await request(testServer.baseUrl).get('/oauth/authorize').query({
    response_type: 'code',
    client_id: 'any',
    redirect_uri: REDIRECT,
    state: 'client-state',
    code_challenge: CHALLENGE,
    code_challenge_method: 'S256',
  })
  expect(res.status).toBe(302)
  return { approval: new URL(res.headers.location), cookie: res.headers['set-cookie'][0].split(';')[0] }
}

/** Signs in with what the approval page returns, up to the client's own tokens. */
async function signIn(returned: Record<string, string>) {
  const { approval, cookie } = await startSignIn()
  const back = await request(testServer.baseUrl)
    .get('/oauth/callback')
    .query({ ...returned, state: approval.searchParams.get('state') as string })
    .set('Cookie', cookie)
  const code = new URL(back.headers.location).searchParams.get('code') as string
  return token({ grant_type: 'authorization_code', code, code_verifier: VERIFIER, redirect_uri: REDIRECT })
}

const token = (form: Record<string, string>) =>
  request(testServer.baseUrl).post('/oauth/token').type('form').send(form)
const refresh = (refreshToken: string) => token({ grant_type: 'refresh_token', refresh_token: refreshToken })
const iamCalls = (route: string) => calls.filter((c) => c.route === route)

describe('asking for a connection', () => {
  it('asks the approval page only when turned on', async () => {
    expect((await startSignIn()).approval.searchParams.get('grant')).toBe('connection')
    delete process.env.PAUBOX_OAUTH_CONNECTIONS
    expect((await startSignIn()).approval.searchParams.has('grant')).toBe(false)
  })
})

describe('signing in with a connection', () => {
  it('redeems at IAM as paubox-mcp and gives tools the access token', async () => {
    const res = await signIn({ connection_code: 'one-time' })

    expect(res.status).toBe(200)
    expect(iamCalls('POST /v2/api_key_grants/redeem')).toHaveLength(0)
    expect(iamCalls('POST /oauth/token')).toMatchObject([
      { sts: true, form: { client_id: 'paubox-mcp', grant_type: 'authorization_code', code: 'one-time' } },
    ])
    const access = await verifyAccessToken(res.body.access_token)
    expect(access).toMatchObject({ apiKey: 'pbca_access-1', scopes: ['email_api'], client: 'claude' })
    expect(JSON.stringify(res.body)).not.toMatch(/pbc[ar]_/)
  })

  it("never outlives IAM's tokens", async () => {
    tokenAnswer = { status: 200, body: pair({ expires_in: 600 }) }
    const res = await signIn({ connection_code: 'one-time' })
    expect(res.body.expires_in).toBeLessThanOrEqual(540)
    expect(res.body.expires_in).toBeGreaterThan(500)
  })
})

describe('refreshing a connection', () => {
  it('rotates at IAM and carries the new pair', async () => {
    const first = await signIn({ connection_code: 'one-time' })
    tokenAnswer = { status: 200, body: pair() }

    const res = await refresh(first.body.refresh_token)

    expect(res.status).toBe(200)
    expect(iamCalls('POST /oauth/token')[1].form).toMatchObject({
      grant_type: 'refresh_token',
      refresh_token: 'pbcr_refresh-1',
    })
    const { apiKey } = await verifyAccessToken(res.body.access_token)
    expect(apiKey).toBe((tokenAnswer.body as { access_token: string }).access_token)
    const held = await consumeRefreshToken(res.body.refresh_token)
    expect(held?.connectionRefreshToken).toBe((tokenAnswer.body as { refresh_token: string }).refresh_token)
  })

  it.each([
    ['an ended connection', { status: 400, body: { error: 'invalid_grant' } }, 401, 'invalid_grant'],
    ['an IAM outage', { status: 503, body: { error: 'temporarily_unavailable' } }, 503, 'temporarily_unavailable'],
    ['our own role refused', { status: 401, body: { error: 'invalid_client' } }, 503, 'temporarily_unavailable'],
  ])('answers for %s', async (_label, answer, status, error) => {
    const first = await signIn({ connection_code: 'one-time' })
    tokenAnswer = answer
    const res = await refresh(first.body.refresh_token)
    expect([res.status, res.body.error]).toEqual([status, error])
  })
})

describe('disconnecting', () => {
  it.each([
    ['refresh_token', 'pbcr_refresh-1'],
    ['access_token', 'pbca_access-1'],
  ])('ends the connection given its %s', async (which, sent) => {
    const { body } = await signIn({ connection_code: 'one-time' })
    const res = await request(testServer.baseUrl).post('/oauth/revoke').type('form').send({ token: body[which] })
    expect(res.status).toBe(200)
    expect(iamCalls('POST /oauth/revoke')).toMatchObject([
      { sts: true, form: { client_id: 'paubox-mcp', token: sent } },
    ])
    expect(iamCalls('DELETE /v2/authorized_apps/current')).toHaveLength(0)
  })
})

describe('API key connections beside them', () => {
  it('still signs in with a key when the approval page returns one', async () => {
    const res = await signIn({ code: 'key-code' })
    expect(res.status).toBe(200)
    expect(iamCalls('POST /oauth/token')).toHaveLength(0)
    expect((await verifyAccessToken(res.body.access_token)).apiKey).toBe('plain-api-key')
    expect(res.body.expires_in).toBe(3600)
  })

  it('refreshes and revokes one issued before connections, without the token endpoint', async () => {
    const old = await issueRefreshToken('plain-api-key', ['email_api'], 'claude')
    const res = await refresh(old)
    expect(res.status).toBe(200)
    expect((await verifyAccessToken(res.body.access_token)).apiKey).toBe('plain-api-key')
    await request(testServer.baseUrl).post('/oauth/revoke').type('form').send({ token: old })
    expect(iamCalls('DELETE /v2/authorized_apps/current')).toMatchObject([{ bearer: 'Bearer plain-api-key' }])
    expect(iamCalls('POST /oauth/token')).toHaveLength(0)
    expect(iamCalls('POST /oauth/revoke')).toHaveLength(0)
  })

  it('finishes a connection sign-in even after connections are turned off', async () => {
    delete process.env.PAUBOX_OAUTH_CONNECTIONS
    const res = await signIn({ connection_code: 'one-time' })
    expect((await verifyAccessToken(res.body.access_token)).apiKey).toBe('pbca_access-1')
  })
})
