// ADR-054 step 5 through the real routes: the callback redeems IAM's
// connection_code beside the API key code, our tokens seal the connection's
// tokens and expire with them, refresh uses IAM's single-use refresh token
// once, and /oauth/revoke ends the connection. IAM is a local mock that checks
// PKCE and applies release B's refresh rules. PAUBOX_CONNECTION_TOKENS gates it.

process.env.JWT_SECRET = 'test-jwt-secret-for-connection-tests-32ch'
process.env.PAUBOX_SIGN_IN_APPROVAL_URL = 'https://next.paubox.test/mcp/approval'
process.env.AWS_ACCESS_KEY_ID = 'AKIDEXAMPLE'
process.env.AWS_SECRET_ACCESS_KEY = 'wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY'
delete process.env.AWS_SESSION_TOKEN
delete process.env.AWS_PROFILE
delete process.env.PAUBOX_CONNECTION_TOKENS
// The MCP route falls back to this outside production; keep it from masking a missing key.
delete process.env.PAUBOX_API_KEY

import { jest } from '@jest/globals'
import { createHash } from 'crypto'
import http from 'http'
import type { AddressInfo } from 'net'
import { jwtDecrypt } from 'jose'
import request from 'supertest'
import { verifyAccessToken } from '../lib/oauth-jwt'
import { closeTestServer, createTestServer, type TestServer } from './test-helpers'

const CLAUDE_REDIRECT = 'https://claude.ai/api/mcp/auth_callback'
const CLIENT_VERIFIER = 'client-code-verifier-for-connection-tests-0123456789'
const challengeOf = (verifier: string) => createHash('sha256').update(verifier).digest('base64url')
const TOKEN_PATTERN = /pbc[ar]_/

// ─── Mock IAM ────────────────────────────────────────────────────────────────

type IamCall = { path: string; headers: http.IncomingHttpHeaders; form: URLSearchParams }
const iamCalls: IamCall[] = []
const keyGrants = new Map<string, string>() // API key code → PKCE challenge
const connectionGrants = new Map<string, string>() // connection code → PKCE challenge
const refreshTokens = new Map<string, { usedAt?: number }>()
const revoked: string[] = []
// Answers for the next /oauth/token or /oauth/revoke calls, before the rules below.
const overrides: Array<{ status: number; body: string }> = []
let accessExpiresIn = 3600
let issued = 0
let iam: http.Server
let testServer: TestServer

function issuePair() {
  issued += 1
  const pair = { access: `pbca_test_${issued}`, refresh: `pbcr_test_${issued}` }
  refreshTokens.set(pair.refresh, {})
  return JSON.stringify({
    access_token: pair.access,
    token_type: 'Bearer',
    expires_in: accessExpiresIn,
    refresh_token: pair.refresh,
    refresh_token_expires_in: 2_592_000,
    scope: 'full_access',
    connection_id: issued,
  })
}

function iamAnswer(path: string, raw: string, form: URLSearchParams): [number, string] {
  if (path === '/v2/api_key_grants/redeem') {
    const body = JSON.parse(raw || '{}')
    if (keyGrants.get(body.code) !== challengeOf(body.code_verifier ?? '')) return [400, '{"error":"invalid_grant"}']
    keyGrants.delete(body.code)
    return [201, JSON.stringify({ id: 'key-id', api_key: `pk_signed_in_${body.code}` })]
  }
  const override = overrides.shift()
  if (override) return [override.status, override.body]
  if (form.get('client_id') !== 'paubox-mcp') return [401, '{"error":"invalid_client"}']
  if (path === '/oauth/revoke') {
    revoked.push(form.get('token') ?? '')
    return [200, '']
  }
  if (form.get('grant_type') === 'authorization_code') {
    const code = form.get('code') ?? ''
    if (connectionGrants.get(code) !== challengeOf(form.get('code_verifier') ?? '')) return [400, '{"error":"invalid_grant"}']
    connectionGrants.delete(code)
    return [200, issuePair()]
  }
  // Release B: single use; reuse within a minute is refused and keeps the connection.
  const token = refreshTokens.get(form.get('refresh_token') ?? '')
  if (!token || token.usedAt) return [400, '{"error":"invalid_grant"}']
  token.usedAt = Date.now()
  return [200, issuePair()]
}

beforeAll(async () => {
  iam = http.createServer((req, res) => {
    let raw = ''
    req.on('data', (chunk) => (raw += chunk))
    req.on('end', () => {
      const path = req.url ?? ''
      const form = new URLSearchParams(path.startsWith('/oauth/') ? raw : '')
      iamCalls.push({ path, headers: req.headers, form })
      const [status, body] = iamAnswer(path, raw, form)
      res.writeHead(status, { 'content-type': 'application/json' }).end(body)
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

// Everything the server writes to the console, to prove no token reaches a log.
const logged: string[] = []
beforeAll(() => {
  for (const level of ['log', 'info', 'warn', 'error', 'debug'] as const) {
    const original = console[level].bind(console)
    jest.spyOn(console, level).mockImplementation((...args: unknown[]) => {
      logged.push(args.map((a) => (a instanceof Error ? `${a.message} ${a.stack}` : String(a))).join(' '))
      original(...args)
    })
  }
})

beforeEach(() => {
  iamCalls.length = 0
  keyGrants.clear()
  connectionGrants.clear()
  revoked.length = 0
  overrides.length = 0
  accessExpiresIn = 3600
})

const on = () => {
  process.env.PAUBOX_CONNECTION_TOKENS = 'true'
}
const off = () => {
  delete process.env.PAUBOX_CONNECTION_TOKENS
}
const tokenCalls = () => iamCalls.filter((c) => c.path === '/oauth/token')
const encryptionKey = () => createHash('sha256').update(`paubox-mcp-jwe:${process.env.JWT_SECRET}`).digest()
const claims = async (token: string) =>
  (await jwtDecrypt(token, encryptionKey(), { keyManagementAlgorithms: ['dir'], contentEncryptionAlgorithms: ['A256GCM'] }))
    .payload

// ─── The flow, as the browser and the MCP client drive it ────────────────────

function setCookie(res: request.Response): string | undefined {
  return ([] as string[]).concat(res.headers['set-cookie'] ?? [])[0]
}

async function beginSignIn() {
  const res = await request(testServer.baseUrl)
    .post('/oauth/authorize')
    .type('form')
    .send({
      client_id: 'client-1',
      redirect_uri: CLAUDE_REDIRECT,
      state: 'client-state',
      code_challenge: challengeOf(CLIENT_VERIFIER),
      code_challenge_method: 'S256',
      response_type: 'code',
      method: 'sign_in',
    })
  const approval = new URL(res.headers['location'] as string)
  return {
    approval,
    cookie: setCookie(res)!.split(';')[0],
    state: approval.searchParams.get('state')!,
    challenge: approval.searchParams.get('code_challenge')!,
  }
}

/** Approve with the given codes and follow the callback; returns where the client is sent. */
async function approve(codes: { key?: string; connection?: string }) {
  const flow = await beginSignIn()
  if (codes.key) keyGrants.set(codes.key, flow.challenge)
  if (codes.connection) connectionGrants.set(codes.connection, flow.challenge)
  const query: Record<string, string> = { state: flow.state }
  if (codes.key) query.code = codes.key
  if (codes.connection) query.connection_code = codes.connection
  const res = await request(testServer.baseUrl).get('/oauth/callback').query(query).set('Cookie', flow.cookie)
  expect(res.status).toBe(302)
  return new URL(res.headers['location'] as string)
}

function exchange(code: string) {
  return request(testServer.baseUrl).post('/oauth/token').type('form').send({
    grant_type: 'authorization_code',
    code,
    code_verifier: CLIENT_VERIFIER,
    redirect_uri: CLAUDE_REDIRECT,
  })
}

async function signIn(codes: { key?: string; connection?: string }) {
  const target = await approve(codes)
  const res = await exchange(target.searchParams.get('code')!)
  expect(res.status).toBe(200)
  return res.body as { access_token: string; refresh_token: string; expires_in: number }
}

function refresh(refreshToken: string) {
  return request(testServer.baseUrl)
    .post('/oauth/token')
    .type('form')
    .send({ grant_type: 'refresh_token', refresh_token: refreshToken })
}

function revoke(token?: string) {
  return request(testServer.baseUrl)
    .post('/oauth/revoke')
    .type('form')
    .send(token === undefined ? {} : { token })
}

function mcp(method: string, params: object, headers: Record<string, string>) {
  return request(testServer.baseUrl)
    .post('/mcp')
    .set('Content-Type', 'application/json')
    .set('Accept', 'application/json, text/event-stream')
    .set(headers)
    .send({ jsonrpc: '2.0', id: 1, method, params })
}

function mcpResult(res: request.Response) {
  const match = res.text.match(/data: (.+)/)
  expect(match).toBeTruthy()
  return JSON.parse(match![1]).result
}

let n = 0
const unique = (prefix: string) => `${prefix}-${++n}`

// ─── Flag off: exactly as today ──────────────────────────────────────────────

describe('PAUBOX_CONNECTION_TOKENS off', () => {
  beforeEach(off)

  it('sends today\'s request to the approval page', async () => {
    const { approval } = await beginSignIn()
    expect(approval.searchParams.get('client')).toBe('claude')
    expect(approval.searchParams.has('client_id')).toBe(false)
    expect(approval.searchParams.has('redirect_uri')).toBe(false)
  })

  it('ignores connection_code: redeems the key alone and never calls IAM\'s /oauth/token', async () => {
    const key = unique('key')
    const tokens = await signIn({ key, connection: unique('conn') })

    expect(tokenCalls()).toHaveLength(0)
    const payload = await verifyAccessToken(tokens.access_token)
    expect(payload.apiKey).toBe(`pk_signed_in_${key}`)
    expect(payload.connectionToken).toBeUndefined()
    expect(tokens.expires_in).toBe(3600)
  })

  it('treats a callback with only a connection_code as an error, as today', async () => {
    const target = await approve({ connection: unique('conn') })
    expect(target.searchParams.get('error')).toBe('server_error')
    expect(iamCalls).toHaveLength(0)
  })

  it('advertises no revocation endpoint and has none', async () => {
    const meta = await request(testServer.baseUrl).get('/.well-known/oauth-authorization-server')
    expect(meta.body.revocation_endpoint).toBeUndefined()
    expect((await revoke('anything')).status).toBe(404)
  })

  it('refreshes a token issued while on with the key alone, and drops the connection', async () => {
    on()
    const key = unique('key')
    const tokens = await signIn({ key, connection: unique('conn') })
    off()
    iamCalls.length = 0

    const res = await refresh(tokens.refresh_token)

    expect(res.status).toBe(200)
    expect(tokenCalls()).toHaveLength(0)
    const payload = await verifyAccessToken(res.body.access_token)
    expect(payload.apiKey).toBe(`pk_signed_in_${key}`)
    expect(payload.connectionToken).toBeUndefined()
  })

  it('refuses to refresh a connection-only token, so the client signs in again', async () => {
    on()
    const tokens = await signIn({ connection: unique('conn') })
    off()

    const res = await refresh(tokens.refresh_token)

    expect(res.status).toBe(401)
    expect(res.body.error).toBe('invalid_grant')
  })
})

// ─── Flag on ─────────────────────────────────────────────────────────────────

describe('PAUBOX_CONNECTION_TOKENS on', () => {
  beforeEach(on)
  afterAll(off)

  describe('sign-in', () => {
    it('sends ADR-054\'s standard request, naming our callback and the MCP host', async () => {
      const { approval, challenge, state } = await beginSignIn()
      // `client` too, for an approval page whose own flag is off.
      expect(Object.fromEntries(approval.searchParams)).toEqual({
        client: 'claude',
        client_id: 'paubox-mcp',
        mcp_host: 'claude',
        redirect_uri: `${testServer.baseUrl}/oauth/callback`,
        response_type: 'code',
        code_challenge_method: 'S256',
        code_challenge: challenge,
        state,
      })
    })

    it('redeems the key and the connection with the same verifier, and seals both in our tokens', async () => {
      const key = unique('key')
      const target = await approve({ key, connection: unique('conn') })

      expect(iamCalls.map((c) => c.path)).toEqual(['/v2/api_key_grants/redeem', '/oauth/token'])
      for (const call of iamCalls) expect(call.headers['x-aws-auth']).toMatch(/^https:\/\/sts\.us-west-2\.amazonaws\.com\//)
      expect(target.searchParams.get('state')).toBe('client-state')
      expect(target.toString()).not.toMatch(TOKEN_PATTERN)

      const res = await exchange(target.searchParams.get('code')!)
      expect(res.status).toBe(200)
      // The client never sees IAM's tokens.
      expect(res.text).not.toMatch(TOKEN_PATTERN)
      const payload = await verifyAccessToken(res.body.access_token)
      expect(payload.apiKey).toBe(`pk_signed_in_${key}`)
      expect(payload.connectionToken).toBe(`pbca_test_${issued}`)
      const refreshClaims = await claims(res.body.refresh_token)
      expect(refreshClaims.connectionRefreshToken).toBe(`pbcr_test_${issued}`)
    })

    it('signs in a non-admin with a connection alone', async () => {
      const tokens = await signIn({ connection: unique('conn') })
      const payload = await verifyAccessToken(tokens.access_token)
      expect(payload.apiKey).toBeUndefined()
      expect(payload.connectionToken).toBe(`pbca_test_${issued}`)
    })

    it('signs in with the key alone when the approval page sent no connection (the fallback)', async () => {
      const key = unique('key')
      const tokens = await signIn({ key })
      expect(tokenCalls()).toHaveLength(0)
      const payload = await verifyAccessToken(tokens.access_token)
      expect(payload.apiKey).toBe(`pk_signed_in_${key}`)
      expect(payload.connectionToken).toBeUndefined()
    })

    it.each([
      ['refuses the connection code', 400, '{"error":"invalid_grant"}'],
      ['is unavailable', 503, '{"error":"temporarily_unavailable"}'],
      ['refuses our role', 401, '{"error":"invalid_client"}'],
    ])('keeps the key when IAM %s', async (_label: string, status: number, body: string) => {
      const key = unique('key')
      overrides.push({ status, body })

      const tokens = await signIn({ key, connection: unique('conn') })

      const payload = await verifyAccessToken(tokens.access_token)
      expect(payload.apiKey).toBe(`pk_signed_in_${key}`)
      expect(payload.connectionToken).toBeUndefined()
      expect(tokens.expires_in).toBe(3600)
    })

    it('returns server_error when a connection-only sign-in fails at IAM', async () => {
      overrides.push({ status: 503, body: '{"error":"temporarily_unavailable"}' })
      const target = await approve({ connection: unique('conn') })
      expect(target.searchParams.get('error')).toBe('server_error')
      expect(target.searchParams.get('code')).toBeNull()
    })

    it('returns server_error when the key fails, and never redeems the connection', async () => {
      const flow = await beginSignIn()
      const connection = unique('conn')
      connectionGrants.set(connection, flow.challenge)
      const res = await request(testServer.baseUrl)
        .get('/oauth/callback')
        .query({ code: 'unknown-key-code', connection_code: connection, state: flow.state })
        .set('Cookie', flow.cookie)

      expect(new URL(res.headers['location'] as string).searchParams.get('error')).toBe('server_error')
      expect(tokenCalls()).toHaveLength(0)
    })

    it('never lets our access token outlive IAM\'s', async () => {
      accessExpiresIn = 1800
      const tokens = await signIn({ connection: unique('conn') })
      // A minute short of IAM's, less the seconds the test took.
      expect(tokens.expires_in).toBeLessThanOrEqual(1740)
      expect(tokens.expires_in).toBeGreaterThan(1700)
      const access = await claims(tokens.access_token)
      expect((access.exp as number) - Math.floor(Date.now() / 1000)).toBeLessThanOrEqual(1740)
      const refreshClaims = await claims(tokens.refresh_token)
      expect((refreshClaims.exp as number) - Math.floor(Date.now() / 1000)).toBeLessThanOrEqual(2_592_000 - 60)
    })
  })

  describe('refresh', () => {
    it('refreshes at IAM when our access token expires, and the new token works', async () => {
      // IAM's token lasts only the margin, so ours is born expired.
      accessExpiresIn = 60
      const tokens = await signIn({ key: unique('key'), connection: unique('conn') })
      const firstRefresh = (await claims(tokens.refresh_token)).connectionRefreshToken

      const expired = await mcp('tools/list', {}, { Authorization: `Bearer ${tokens.access_token}` })
      expect(expired.status).toBe(401)
      expect(expired.headers['www-authenticate']).toContain('error="invalid_token"')

      accessExpiresIn = 3600
      const res = await refresh(tokens.refresh_token)

      expect(res.status).toBe(200)
      expect(res.text).not.toMatch(TOKEN_PATTERN)
      const refreshCalls = tokenCalls().filter((c) => c.form.get('grant_type') === 'refresh_token')
      expect(refreshCalls).toHaveLength(1)
      expect(Object.fromEntries(refreshCalls[0].form)).toEqual({
        client_id: 'paubox-mcp',
        grant_type: 'refresh_token',
        refresh_token: firstRefresh,
      })
      expect(refreshCalls[0].headers['x-aws-auth']).toMatch(/^https:\/\/sts\./)
      expect((await verifyAccessToken(res.body.access_token)).connectionToken).toBe(`pbca_test_${issued}`)
      expect((await claims(res.body.refresh_token)).connectionRefreshToken).toBe(`pbcr_test_${issued}`)
      const works = await mcp('tools/list', {}, { Authorization: `Bearer ${res.body.access_token}` })
      expect(works.status).toBe(200)
    })

    it('answers a client retrying within a minute with the same pair, using IAM\'s token once', async () => {
      const tokens = await signIn({ connection: unique('conn') })

      const first = await refresh(tokens.refresh_token)
      const retry = await refresh(tokens.refresh_token)

      expect(first.status).toBe(200)
      expect(retry.status).toBe(200)
      expect(tokenCalls().filter((c) => c.form.get('grant_type') === 'refresh_token')).toHaveLength(1)
      expect((await verifyAccessToken(retry.body.access_token)).connectionToken).toBe(
        (await verifyAccessToken(first.body.access_token)).connectionToken,
      )
      expect((await claims(retry.body.refresh_token)).connectionRefreshToken).toBe(
        (await claims(first.body.refresh_token)).connectionRefreshToken,
      )
    })

    it('answers refreshes that race with the same pair, using IAM\'s token once', async () => {
      const tokens = await signIn({ connection: unique('conn') })

      const [a, b] = await Promise.all([refresh(tokens.refresh_token), refresh(tokens.refresh_token)])

      expect([a.status, b.status]).toEqual([200, 200])
      expect(tokenCalls().filter((c) => c.form.get('grant_type') === 'refresh_token')).toHaveLength(1)
      expect((await claims(a.body.refresh_token)).connectionRefreshToken).toBe(
        (await claims(b.body.refresh_token)).connectionRefreshToken,
      )
    })

    it('answers invalid_grant, telling the user to connect again, when IAM has ended the connection', async () => {
      const tokens = await signIn({ key: unique('key'), connection: unique('conn') })
      overrides.push({ status: 400, body: '{"error":"invalid_grant"}' })

      const res = await refresh(tokens.refresh_token)

      // Even with a key beside it: a revoked connection signs the client out.
      expect(res.status).toBe(401)
      expect(res.body).toEqual({
        error: 'invalid_grant',
        error_description: 'Your Paubox connection was revoked or has expired. Connect again.',
      })
      expect(res.headers['cache-control']).toBe('no-store')
    })

    it.each([
      ['503 temporarily_unavailable', 503, '{"error":"temporarily_unavailable"}'],
      ['401 invalid_client', 401, '{"error":"invalid_client"}'],
    ])('keeps the key\'s tools working through IAM %s, and the unused refresh token for next time', async (_label: string, status: number, body: string) => {
      const key = unique('key')
      const tokens = await signIn({ key, connection: unique('conn') })
      const iamRefresh = (await claims(tokens.refresh_token)).connectionRefreshToken
      overrides.push({ status, body })

      const degraded = await refresh(tokens.refresh_token)

      expect(degraded.status).toBe(200)
      expect(degraded.text).not.toMatch(TOKEN_PATTERN)
      const access = await verifyAccessToken(degraded.body.access_token)
      expect(access.apiKey).toBe(`pk_signed_in_${key}`)
      expect(access.connectionToken).toBeUndefined()
      expect((await claims(degraded.body.refresh_token)).connectionRefreshToken).toBe(iamRefresh)
      expect((await claims(degraded.body.refresh_token)).exp).toBe((await claims(tokens.refresh_token)).exp)

      const recovered = await refresh(degraded.body.refresh_token)
      expect(recovered.status).toBe(200)
      expect((await verifyAccessToken(recovered.body.access_token)).connectionToken).toBe(`pbca_test_${issued}`)
    })

    it.each([
      ['503 temporarily_unavailable', 503, '{"error":"temporarily_unavailable"}'],
      ['401 invalid_client', 401, '{"error":"invalid_client"}'],
    ])('answers 503 on IAM %s to a connection-only session, and keeps the connection for a retry', async (_label: string, status: number, body: string) => {
      const tokens = await signIn({ connection: unique('conn') })
      overrides.push({ status, body })

      const unavailable = await refresh(tokens.refresh_token)
      expect(unavailable.status).toBe(503)
      expect(unavailable.body.error).toBe('temporarily_unavailable')

      const retry = await refresh(tokens.refresh_token)
      expect(retry.status).toBe(200)
      expect((await verifyAccessToken(retry.body.access_token)).connectionToken).toBe(`pbca_test_${issued}`)
    })
  })

  describe('/oauth/revoke', () => {
    it('is advertised in discovery', async () => {
      const meta = await request(testServer.baseUrl).get('/.well-known/oauth-authorization-server')
      expect(meta.body.revocation_endpoint).toBe(`${meta.body.issuer}/oauth/revoke`)
      expect(meta.body.revocation_endpoint_auth_methods_supported).toEqual(['none'])
    })

    it('revokes the connection at IAM given our refresh token', async () => {
      const tokens = await signIn({ connection: unique('conn') })
      const iamRefresh = (await claims(tokens.refresh_token)).connectionRefreshToken

      const res = await revoke(tokens.refresh_token)

      expect(res.status).toBe(200)
      expect(revoked).toEqual([iamRefresh])
      const call = iamCalls.find((c) => c.path === '/oauth/revoke')!
      expect(call.form.get('client_id')).toBe('paubox-mcp')
      expect(call.headers['x-aws-auth']).toMatch(/^https:\/\/sts\./)
    })

    it('revokes the connection at IAM given our access token', async () => {
      const tokens = await signIn({ connection: unique('conn') })
      const res = await revoke(tokens.access_token)
      expect(res.status).toBe(200)
      expect(revoked).toEqual([(await verifyAccessToken(tokens.access_token)).connectionToken])
    })

    it.each([
      ['a key-only token', async () => (await signIn({ key: unique('key') })).refresh_token],
      ['an unknown token', async () => 'not-a-token'],
    ])('answers 200 for %s without calling IAM', async (_label: string, token: () => Promise<string>) => {
      const value = await token()
      iamCalls.length = 0
      const res = await revoke(value)
      expect(res.status).toBe(200)
      expect(iamCalls.filter((c) => c.path === '/oauth/revoke')).toHaveLength(0)
    })

    it('answers 400 without a token', async () => {
      const res = await revoke()
      expect(res.status).toBe(400)
      expect(res.body.error).toBe('invalid_request')
    })

    it('answers 503 when IAM can\'t revoke, so the client retries', async () => {
      const tokens = await signIn({ connection: unique('conn') })
      overrides.push({ status: 503, body: '{"error":"temporarily_unavailable"}' })
      const res = await revoke(tokens.refresh_token)
      expect(res.status).toBe(503)
      expect(res.body.error).toBe('temporarily_unavailable')
    })
  })

  describe('/mcp', () => {
    it('lists the same tools for a connection as for an API key', async () => {
      const tokens = await signIn({ key: unique('key'), connection: unique('conn') })
      const names = (res: request.Response) => mcpResult(res).tools.map((t: { name: string }) => t.name)

      const withConnection = await mcp('tools/list', {}, { Authorization: `Bearer ${tokens.access_token}` })
      const withKey = await mcp('tools/list', {}, { 'x-paubox-api-key': 'pk_test_valid_api_key_1234567890' })

      expect(names(withConnection)).toEqual(names(withKey))
    })

    it('never puts the connection\'s token in tool output', async () => {
      const tokens = await signIn({ connection: unique('conn') })
      const res = await mcp(
        'tools/call',
        { name: 'validate_credentials', arguments: {} },
        { Authorization: `Bearer ${tokens.access_token}` },
      )
      expect(res.status).toBe(200)
      expect(mcpResult(res).content[0].text).toContain('API key required')
      expect(res.text).not.toMatch(TOKEN_PATTERN)
    })
  })
})

// Last, so it covers every request above.
it('never writes an IAM token to the console', () => {
  expect(logged.length).toBeGreaterThan(0)
  expect(logged.filter((line) => TOKEN_PATTERN.test(line))).toEqual([])
})
