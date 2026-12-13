// Unit tests for the IAM connection token client (ADR-054 §8): the flag, the
// redeem, the single-use refresh with IAM's one-minute retry window, and revoke.
// IAM is a local server answering whatever each test sets.

process.env.AWS_ACCESS_KEY_ID = 'AKIDEXAMPLE'
process.env.AWS_SECRET_ACCESS_KEY = 'wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY'
delete process.env.AWS_SESSION_TOKEN

import { jest } from '@jest/globals'
import http from 'http'
import type { AddressInfo } from 'net'
import {
  connectionsConfig,
  redeemConnection,
  refreshConnection,
  REFRESH_REUSE_WINDOW_MS,
  revokeConnection,
} from '../lib/iam-connections'

type Received = { url?: string; headers: http.IncomingHttpHeaders; form: URLSearchParams }

let server: http.Server
let iamUrl: string
let reply: { status: number; body: string; delayMs?: number }
const received: Received[] = []

beforeAll(async () => {
  server = http.createServer((req, res) => {
    let body = ''
    req.on('data', (chunk) => (body += chunk))
    req.on('end', () => {
      received.push({ url: req.url, headers: req.headers, form: new URLSearchParams(body) })
      const { status, body: out, delayMs = 0 } = reply
      setTimeout(() => res.writeHead(status, { 'content-type': 'application/json' }).end(out), delayMs)
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  iamUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})

afterAll(async () => {
  server.closeAllConnections()
  await new Promise<void>((resolve) => server.close(() => resolve()))
})

beforeEach(() => {
  received.length = 0
  reply = { status: 200, body: tokens('pbca_one', 'pbcr_one') }
})

afterEach(() => jest.restoreAllMocks())

const config = () => ({ approvalUrl: 'https://next.paubox.test/mcp/approval', iamUrl })
const tokens = (access: string, refresh: string, expiresIn = 3600, refreshExpiresIn = 2_592_000) =>
  JSON.stringify({
    access_token: access,
    token_type: 'Bearer',
    expires_in: expiresIn,
    refresh_token: refresh,
    refresh_token_expires_in: refreshExpiresIn,
    scope: 'full_access',
    connection_id: 7,
  })
const now = () => Math.floor(Date.now() / 1000)
// Each refresh test uses its own token: the cache is per process and outlives a test.
let n = 0
const freshRefreshToken = () => `pbcr_unit_${++n}`

describe('connectionsConfig', () => {
  const saved = { ...process.env }
  afterEach(() => {
    process.env = { ...saved }
  })

  it('is off unless PAUBOX_CONNECTION_TOKENS is exactly "true", and needs sign-in configured', () => {
    process.env.PAUBOX_SIGN_IN_APPROVAL_URL = 'https://next.paubox.test/mcp/approval'
    process.env.PAUBOX_IAM_URL = 'https://iam.paubox.test/'

    delete process.env.PAUBOX_CONNECTION_TOKENS
    expect(connectionsConfig()).toBeNull()
    process.env.PAUBOX_CONNECTION_TOKENS = '1'
    expect(connectionsConfig()).toBeNull()

    process.env.PAUBOX_CONNECTION_TOKENS = 'true'
    expect(connectionsConfig()).toEqual({
      approvalUrl: 'https://next.paubox.test/mcp/approval',
      iamUrl: 'https://iam.paubox.test',
    })

    delete process.env.PAUBOX_IAM_URL
    expect(connectionsConfig()).toBeNull()
  })
})

describe('redeemConnection', () => {
  it('posts the code and verifier as client paubox-mcp with the STS header, and returns the pair', async () => {
    const before = now()
    const result = await redeemConnection(config(), 'connection-code', 'the-verifier')

    expect(received).toHaveLength(1)
    expect(received[0].url).toBe('/oauth/token')
    expect(received[0].headers['content-type']).toBe('application/x-www-form-urlencoded;charset=UTF-8')
    expect(received[0].headers['x-aws-auth']).toMatch(/^https:\/\/sts\.us-west-2\.amazonaws\.com\/\?Action=GetCallerIdentity&/)
    expect(received[0].headers['x-paubox-client']).toBe('paubox-mcp')
    expect(Object.fromEntries(received[0].form)).toEqual({
      client_id: 'paubox-mcp',
      grant_type: 'authorization_code',
      code: 'connection-code',
      code_verifier: 'the-verifier',
    })
    expect(result.accessToken).toBe('pbca_one')
    expect(result.refreshToken).toBe('pbcr_one')
    // A minute short of IAM's, so ours always expire first.
    expect(result.accessExpiresAt).toBeGreaterThanOrEqual(before + 3600 - 60)
    expect(result.accessExpiresAt).toBeLessThanOrEqual(now() + 3600 - 60)
    expect(result.refreshExpiresAt).toBeGreaterThanOrEqual(before + 2_592_000 - 60)
  })

  it.each([
    ['invalid_grant', 400, JSON.stringify({ error: 'invalid_grant' })],
    ['invalid_client', 401, JSON.stringify({ error: 'invalid_client' })],
    ['temporarily_unavailable', 503, JSON.stringify({ error: 'temporarily_unavailable' })],
    ['a body without tokens', 200, '{}'],
    ['a body that is not JSON', 200, '<html>gateway</html>'],
  ])('throws for %s, naming the status and request id but never the code or verifier', async (_label: string, status: number, body: string) => {
    reply = { status, body }
    const message = await redeemConnection(config(), 'secret-code', 'secret-verifier').catch((e: Error) => e.message)
    expect(message).toMatch(new RegExp(`^IAM /oauth/token answered ${status} `))
    expect(message).toContain(`(request ${received[0].headers['x-request-id']})`)
    expect(message).not.toMatch(/secret-code|secret-verifier/)
  })

  it('throws for a connection that ends within the minute our tokens keep in hand', async () => {
    reply = { status: 200, body: tokens('pbca_ending', 'pbcr_ending', 60, 60) }
    await expect(redeemConnection(config(), 'c', 'v')).rejects.toThrow('IAM connection ends in 60s')
  })

  it('throws when IAM is unreachable', async () => {
    await expect(redeemConnection({ ...config(), iamUrl: 'http://127.0.0.1:9' }, 'c', 'v')).rejects.toThrow(
      'IAM /oauth/token unreachable: fetch failed',
    )
  })
})

describe('refreshConnection', () => {
  it('uses the refresh token once at IAM and returns the new pair', async () => {
    reply = { status: 200, body: tokens('pbca_two', 'pbcr_two', 1800) }
    const result = await refreshConnection(config(), 'pbcr_unit_use_once')

    expect(Object.fromEntries(received[0].form)).toEqual({
      client_id: 'paubox-mcp',
      grant_type: 'refresh_token',
      refresh_token: 'pbcr_unit_use_once',
    })
    expect(received[0].headers['x-aws-auth']).toMatch(/^https:\/\/sts\./)
    expect(result).toEqual({
      ok: true,
      tokens: {
        accessToken: 'pbca_two',
        accessExpiresAt: expect.any(Number),
        refreshToken: 'pbcr_two',
        refreshExpiresAt: expect.any(Number),
      },
    })
    if (result.ok) expect(result.tokens.accessExpiresAt).toBeLessThanOrEqual(now() + 1800 - 60)
  })

  it('reads invalid_grant as the connection being gone', async () => {
    reply = { status: 400, body: JSON.stringify({ error: 'invalid_grant' }) }
    await expect(refreshConnection(config(), freshRefreshToken())).resolves.toEqual({
      ok: false,
      error: 'invalid_grant',
      detail: expect.stringMatching(/^IAM \/oauth\/token answered 400 invalid_grant \(request pbmcp-/),
    })
  })

  it('reads a connection IAM caps within the minute as gone', async () => {
    reply = { status: 200, body: tokens('pbca_last', 'pbcr_last', 45, 45) }
    await expect(refreshConnection(config(), freshRefreshToken())).resolves.toMatchObject({
      ok: false,
      error: 'invalid_grant',
    })
  })

  it.each([
    ['503 temporarily_unavailable, which is not a sign-out', 503, JSON.stringify({ error: 'temporarily_unavailable' })],
    ['401 invalid_client (our role, or STS), which is ours to fix', 401, JSON.stringify({ error: 'invalid_client' })],
    ['400 invalid_request', 400, JSON.stringify({ error: 'invalid_request' })],
    ['a 502 from the gateway', 502, '<html>bad gateway</html>'],
    ['a 200 without tokens', 200, '{}'],
  ])('reads %s as unavailable, to retry later', async (_label: string, status: number, body: string) => {
    reply = { status, body }
    const result = await refreshConnection(config(), freshRefreshToken())
    expect(result).toMatchObject({ ok: false, error: 'unavailable' })
  })

  it('reads an unreachable IAM as unavailable', async () => {
    const result = await refreshConnection({ ...config(), iamUrl: 'http://127.0.0.1:9' }, freshRefreshToken())
    expect(result).toEqual({ ok: false, error: 'unavailable', detail: 'IAM /oauth/token unreachable: fetch failed' })
  })

  it('never puts a token in its error detail', async () => {
    reply = { status: 400, body: JSON.stringify({ error: 'invalid_grant' }) }
    const result = await refreshConnection(config(), 'pbcr_secret_refresh')
    expect(JSON.stringify(result)).not.toContain('pbcr_secret_refresh')
  })

  it('asks IAM once for refreshes that race, and gives each the same pair', async () => {
    reply = { status: 200, body: tokens('pbca_raced', 'pbcr_raced'), delayMs: 50 }
    const token = freshRefreshToken()

    const [a, b] = await Promise.all([refreshConnection(config(), token), refreshConnection(config(), token)])

    expect(received).toHaveLength(1)
    expect(a).toEqual(b)
    expect(a).toMatchObject({ ok: true, tokens: { accessToken: 'pbca_raced', refreshToken: 'pbcr_raced' } })
  })

  it('answers a retry within IAM\'s one-minute window with the first pair, without asking IAM again', async () => {
    const token = freshRefreshToken()
    const first = await refreshConnection(config(), token)
    reply = { status: 400, body: JSON.stringify({ error: 'invalid_grant' }) }

    const retry = await refreshConnection(config(), token)

    expect(received).toHaveLength(1)
    expect(retry).toEqual(first)
  })

  it('asks IAM again once the window has passed, and IAM decides', async () => {
    const token = freshRefreshToken()
    await refreshConnection(config(), token)
    const after = Date.now() + REFRESH_REUSE_WINDOW_MS + 1
    jest.spyOn(Date, 'now').mockReturnValue(after)
    reply = { status: 400, body: JSON.stringify({ error: 'invalid_grant' }) }

    const late = await refreshConnection(config(), token)

    expect(received).toHaveLength(2)
    expect(late).toMatchObject({ ok: false, error: 'invalid_grant' })
  })

  it('keeps no failure: IAM did not use up the token, so a retry asks again', async () => {
    const token = freshRefreshToken()
    reply = { status: 503, body: JSON.stringify({ error: 'temporarily_unavailable' }) }
    await refreshConnection(config(), token)
    // The cache entry is dropped once the failure settles.
    await new Promise((resolve) => setImmediate(resolve))
    reply = { status: 200, body: tokens('pbca_after_503', 'pbcr_after_503') }

    const retry = await refreshConnection(config(), token)

    expect(received).toHaveLength(2)
    expect(retry).toMatchObject({ ok: true, tokens: { accessToken: 'pbca_after_503' } })
  })
})

describe('revokeConnection', () => {
  it('posts the token as client paubox-mcp with the STS header', async () => {
    reply = { status: 200, body: '' }
    await expect(revokeConnection(config(), 'pbcr_to_revoke')).resolves.toBeUndefined()

    expect(received[0].url).toBe('/oauth/revoke')
    expect(received[0].headers['x-aws-auth']).toMatch(/^https:\/\/sts\./)
    expect(Object.fromEntries(received[0].form)).toEqual({ client_id: 'paubox-mcp', token: 'pbcr_to_revoke' })
  })

  it.each([
    [503, JSON.stringify({ error: 'temporarily_unavailable' })],
    [401, JSON.stringify({ error: 'invalid_client' })],
  ])('throws on %s, without the token in the message', async (status: number, body: string) => {
    reply = { status, body }
    const message = await revokeConnection(config(), 'pbcr_to_revoke').catch((e: Error) => e.message)
    expect(message).toBe(`IAM /oauth/revoke answered ${status} (request ${received[0].headers['x-request-id']})`)
  })

  it('throws when IAM is unreachable', async () => {
    await expect(revokeConnection({ ...config(), iamUrl: 'http://127.0.0.1:9' }, 'pbcr_x')).rejects.toThrow('fetch failed')
  })
})
