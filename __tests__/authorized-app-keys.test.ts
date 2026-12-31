// ADR-054 §6 through the real routes: token grants check the key with IAM's
// api_key_entitlements, /oauth/revoke revokes the authorized app, and tools/list
// shows only the tools the key's scopes can use. IAM is a local mock.

process.env.JWT_SECRET = 'test-jwt-secret-for-key-check-tests-32-chars'
// As deployed: the server refuses to start with the IAM URL alone.
process.env.PAUBOX_SIGN_IN_APPROVAL_URL = 'https://next.paubox.test/mcp/approval'

import { jest } from '@jest/globals'
import { createHash } from 'crypto'
import { EncryptJWT } from 'jose'
import http from 'http'
import type { AddressInfo } from 'net'
import request from 'supertest'
import { consumeRefreshToken, issueRefreshToken, signAccessToken, signAuthCode, verifyAccessToken } from '../lib/oauth-jwt'
import { checkApiKey, reportIamFailure, revokeAuthorizedApp } from '../lib/iam-keys'
import type { SentryLike } from '../lib/client-identity'
import { limitToolsToScopes, toolAllowed, TOOL_SCOPES } from '../lib/tool-scopes'
import expectedTools from '../tools.json'
import { closeTestServer, createTestServer, type TestServer } from './test-helpers'

const KEY = 'pk_authorized_app_key_0123456789'
const REDIRECT = 'https://claude.ai/api/mcp/auth_callback'
const VERIFIER = 'client-code-verifier-for-key-check-tests-0123456789'

// How the mock IAM answers for KEY: a status with scopes, a dropped connection, or no answer at all.
type Answer = { status: number; scopes?: string[]; body?: string; location?: 'other-origin' } | 'drop' | 'hang'
let entitlements: Answer
let revoke: Answer
const calls: Array<{ method?: string; url?: string; authorization?: string; requestId?: string }> = []
let iam: http.Server
let testServer: TestServer
let consoleText: string[]

function answer(res: http.ServerResponse, a: Answer) {
  if (a === 'hang') return
  if (a === 'drop') return res.socket?.destroy()
  res.setHeader('content-type', 'application/json')
  // 'other-origin': the same mock as localhost, where fetch would follow without the Bearer header.
  if (a.location) res.setHeader('location', `http://localhost:${(iam.address() as AddressInfo).port}${res.req.url}`)
  const body = a.body ?? JSON.stringify(a.scopes ? { customer_id: 7, key_id: 9, scopes: a.scopes.map((scope) => ({ scope })) } : { error: 'x' })
  res.writeHead(a.status).end(body)
}

beforeAll(async () => {
  iam = http.createServer((req, res) => {
    calls.push({ method: req.method, url: req.url, authorization: req.headers.authorization, requestId: req.headers['x-request-id'] as string })
    if (req.headers.authorization !== `Bearer ${KEY}`) return answer(res, { status: 401 })
    if (req.method === 'GET' && req.url === '/v1/api_key_entitlements') return answer(res, entitlements)
    if (req.method === 'DELETE' && req.url === '/v2/authorized_apps/current') {
      if (typeof revoke === 'object' && revoke.status < 300) entitlements = { status: 401 }
      return answer(res, revoke)
    }
    answer(res, { status: 404 })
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
  entitlements = { status: 200, scopes: ['email_api', 'forms'] }
  revoke = { status: 204, body: '' }
  calls.length = 0
  consoleText = []
  for (const level of ['log', 'warn', 'error', 'info'] as const) {
    jest.spyOn(console, level).mockImplementation((...args: unknown[]) => {
      consoleText.push(args.map(String).join(' '))
    })
  }
})

afterEach(() => {
  jest.restoreAllMocks()
  expect(consoleText.join('\n')).not.toContain(KEY)
})

const refresh = async (lastScopes?: string[]) =>
  request(testServer.baseUrl)
    .post('/oauth/token')
    .type('form')
    .send({ grant_type: 'refresh_token', refresh_token: await issueRefreshToken(KEY, lastScopes) })

/** The scopes in a token response's access and refresh tokens. */
const scopesIn = async (body: { access_token: string; refresh_token: string }) => ({
  access: (await verifyAccessToken(body.access_token)).scopes,
  refresh: (await consumeRefreshToken(body.refresh_token))?.scopes,
})

const revokeToken = (token: string) =>
  request(testServer.baseUrl).post('/oauth/revoke').type('form').send({ token, token_type_hint: 'refresh_token' })

const entitlementCalls = () => calls.filter((c) => c.url === '/v1/api_key_entitlements')
const revokeCalls = () => calls.filter((c) => c.url === '/v2/authorized_apps/current')

describe('refresh checks the key with IAM', () => {
  it('asks api_key_entitlements with the key, and both new tokens carry the scopes IAM gives now', async () => {
    const res = await refresh(['marketing'])

    expect(res.status).toBe(200)
    expect(res.headers['cache-control']).toBe('no-store')
    expect(entitlementCalls()).toMatchObject([{ method: 'GET', url: '/v1/api_key_entitlements', authorization: `Bearer ${KEY}` }])
    expect((await verifyAccessToken(res.body.access_token)).apiKey).toBe(KEY)
    expect(await scopesIn(res.body)).toEqual({ access: ['email_api', 'forms'], refresh: ['email_api', 'forms'] })
  })

  it('answers invalid_grant when IAM says the key is gone, so the client signs in again', async () => {
    entitlements = { status: 401 }

    const res = await refresh(['email_api'])

    expect(res.status).toBe(401)
    expect(res.body).toEqual({
      error: 'invalid_grant',
      error_description: 'The Paubox API key for this connection was revoked or deleted. Connect again.',
    })
    expect(res.headers['cache-control']).toBe('no-store')
  })

  it.each<[string, Answer]>([
    ['503', { status: 503 }],
    ['500', { status: 500 }],
    ['403', { status: 403 }],
    ['a 200 with no scopes', { status: 200, body: '{}' }],
    ['a 200 that is not JSON', { status: 200, body: 'oops' }],
    ['a dropped connection', 'drop'],
    ['a redirect to another origin, which would drop the key', { status: 307, location: 'other-origin' }],
  ])('treats %s from IAM as temporary: new tokens keep the last scopes, never invalid_grant', async (_label: string, a: Answer) => {
    entitlements = a

    const res = await refresh(['marketing'])

    expect(res.status).toBe(200)
    expect((await verifyAccessToken(res.body.access_token)).apiKey).toBe(KEY)
    expect(await scopesIn(res.body)).toEqual({ access: ['marketing'], refresh: ['marketing'] })
  })

  it('keeps no scopes when the refresh token had none (issued before scopes were recorded)', async () => {
    entitlements = { status: 503 }
    const res = await refresh()
    expect(res.status).toBe(200)
    expect(await scopesIn(res.body)).toEqual({ access: undefined, refresh: undefined })
  })

  it('treats an IAM timeout as temporary, keeping the last scopes', async () => {
    entitlements = 'hang'
    const res = await refresh(['marketing'])
    expect(res.status).toBe(200)
    expect(await scopesIn(res.body)).toEqual({ access: ['marketing'], refresh: ['marketing'] })
  }, 15000)

  it('keeps the last scopes without calling anything where IAM is not configured', async () => {
    const saved = process.env.PAUBOX_IAM_URL
    delete process.env.PAUBOX_IAM_URL
    try {
      const res = await refresh(['forms'])
      expect(res.status).toBe(200)
      expect(await scopesIn(res.body)).toEqual({ access: ['forms'], refresh: ['forms'] })
      expect(calls).toHaveLength(0)
    } finally {
      process.env.PAUBOX_IAM_URL = saved
    }
  })
})

describe('the authorization code grant checks the key too', () => {
  // `sealed`: the scopes /oauth/callback put in the code; absent for a pasted key.
  const exchange = async (sealed?: string[]) =>
    request(testServer.baseUrl)
      .post('/oauth/token')
      .type('form')
      .send({
        grant_type: 'authorization_code',
        code: await signAuthCode({
          apiKey: KEY,
          codeChallenge: createHash('sha256').update(VERIFIER).digest('base64url'),
          redirectUri: REDIRECT,
          scopes: sealed,
        }),
        code_verifier: VERIFIER,
        redirect_uri: REDIRECT,
      })

  it('issues a first access token that already carries the scopes', async () => {
    entitlements = { status: 200, scopes: ['marketing'] }
    const res = await exchange()
    expect(res.status).toBe(200)
    expect((await verifyAccessToken(res.body.access_token)).scopes).toEqual(['marketing'])
  })

  it('prefers IAM\'s answer at the exchange to the scopes sealed at sign-in', async () => {
    entitlements = { status: 200, scopes: ['email_api'] }
    const res = await exchange(['marketing'])
    expect(await scopesIn(res.body)).toEqual({ access: ['email_api'], refresh: ['email_api'] })
  })

  it('keeps the scopes sealed at sign-in when IAM can\'t answer at the exchange', async () => {
    entitlements = { status: 503 }
    const res = await exchange(['marketing'])
    expect(res.status).toBe(200)
    expect(await scopesIn(res.body)).toEqual({ access: ['marketing'], refresh: ['marketing'] })
  })

  it('keeps the empty scopes sealed when IAM couldn\'t say at sign-in either, so the first token never lists every tool', async () => {
    entitlements = { status: 503 }
    const res = await exchange([])
    expect(res.status).toBe(200)
    expect(await scopesIn(res.body)).toEqual({ access: [], refresh: [] })
  })

  it('issues no scopes for a pasted key\'s code when IAM can\'t answer, since there are none to keep', async () => {
    entitlements = { status: 503 }
    const res = await exchange()
    expect(res.status).toBe(200)
    expect(await scopesIn(res.body)).toEqual({ access: undefined, refresh: undefined })
  })

  it('refuses a key IAM no longer knows', async () => {
    entitlements = { status: 401 }
    const res = await exchange()
    expect(res.status).toBe(401)
    expect(res.body.error).toBe('invalid_grant')
    expect(res.body.access_token).toBeUndefined()
  })
})

describe('/oauth/revoke', () => {
  it('is advertised in the discovery document, for public clients', async () => {
    const res = await request(testServer.baseUrl).get('/.well-known/oauth-authorization-server')
    expect(res.body.revocation_endpoint).toBe(`${res.body.issuer}/oauth/revoke`)
    expect(res.body.revocation_endpoint_auth_methods_supported).toEqual(['none'])
  })

  it.each([
    ['refresh token', () => issueRefreshToken(KEY)],
    ['access token', () => signAccessToken({ apiKey: KEY, scopes: ['email_api'] })],
  ])('revokes the authorized app behind a %s at IAM, with the key as Bearer', async (_label: string, mint: () => Promise<string>) => {
    const res = await revokeToken(await mint())

    expect(res.status).toBe(200)
    expect(res.text).toBe('')
    expect(res.headers['cache-control']).toBe('no-store')
    expect(revokeCalls()).toMatchObject([{ method: 'DELETE', url: '/v2/authorized_apps/current', authorization: `Bearer ${KEY}` }])
  })

  it('ends the connection: the next refresh is invalid_grant', async () => {
    const refreshToken = await issueRefreshToken(KEY)
    expect((await revokeToken(refreshToken)).status).toBe(200)

    const res = await request(testServer.baseUrl)
      .post('/oauth/token')
      .type('form')
      .send({ grant_type: 'refresh_token', refresh_token: refreshToken })
    expect(res.status).toBe(401)
    expect(res.body.error).toBe('invalid_grant')
  })

  it.each(['not-a-token', 'eyJhbGciOiJkaXIiLCJlbmMiOiJBMjU2R0NNIn0..a.b.c'])(
    'answers 200 for a token that is not ours (%s), without calling IAM',
    async (token: string) => {
      const res = await revokeToken(token)
      expect(res.status).toBe(200)
      expect(calls).toHaveLength(0)
    },
  )

  it.each<[string, Answer]>([
    ['404, a key no authorized app holds', { status: 404 }],
    ['401, a key already deleted', { status: 401 }],
  ])('answers 200 when IAM says %s', async (_label: string, a: Answer) => {
    revoke = a
    const res = await revokeToken(await issueRefreshToken(KEY))
    expect(res.status).toBe(200)
  })

  it.each<[string, Answer]>([
    ['fails', { status: 500 }],
    ['is unreachable', 'drop'],
    ['answers 403', { status: 403 }],
    ['answers 405', { status: 405 }],
    ['answers 429', { status: 429 }],
    ['redirects to another origin', { status: 307, location: 'other-origin' }],
  ])('answers 503 so the client can retry when IAM %s', async (_label: string, a: Answer) => {
    revoke = a
    const res = await revokeToken(await issueRefreshToken(KEY))
    expect(res.status).toBe(503)
    expect(res.headers['retry-after']).toBe('30')
    expect(res.body.error).toBe('temporarily_unavailable')
  })

  it('answers 503 when IAM times out', async () => {
    revoke = 'hang'
    const res = await revokeToken(await issueRefreshToken(KEY))
    expect(res.status).toBe(503)
  }, 15000)

  it.each(['access_token', 'refresh_token'])('revokes the app behind an expired %s too', async (type: string) => {
    const key = createHash('sha256').update(`paubox-mcp-jwe:${process.env.JWT_SECRET}`).digest()
    const expired = await new EncryptJWT({ type, apiKey: KEY })
      .setProtectedHeader({ alg: 'dir', enc: 'A256GCM' })
      .setIssuedAt(Math.floor(Date.now() / 1000) - 7200)
      .setExpirationTime(Math.floor(Date.now() / 1000) - 3600)
      .encrypt(key)

    const res = await revokeToken(expired)

    expect(res.status).toBe(200)
    expect(revokeCalls()).toHaveLength(1)
  })

  it('answers 200 for an authorization code, without calling IAM', async () => {
    const code = await signAuthCode({ apiKey: KEY, codeChallenge: 'x', redirectUri: REDIRECT })
    const res = await revokeToken(code)
    expect(res.status).toBe(200)
    expect(calls).toHaveLength(0)
  })

  it('answers 200 without calling anything where IAM is not configured', async () => {
    const saved = process.env.PAUBOX_IAM_URL
    delete process.env.PAUBOX_IAM_URL
    try {
      const res = await revokeToken(await issueRefreshToken(KEY))
      expect(res.status).toBe(200)
      expect(calls).toHaveLength(0)
    } finally {
      process.env.PAUBOX_IAM_URL = saved
    }
  })

  it('answers invalid_request without a token', async () => {
    const res = await request(testServer.baseUrl).post('/oauth/revoke').type('form').send({})
    expect(res.status).toBe(400)
    expect(res.body.error).toBe('invalid_request')
  })
})

describe('tools/list follows the key\'s scopes', () => {
  const ALL = (expectedTools as string[]).slice().sort()
  const OPEN = ['get_form', 'submit_feedback', 'submit_form']

  const rpc = async (token: string, method: string, params?: unknown) => {
    const res = await request(testServer.baseUrl)
      .post('/mcp')
      .set('Content-Type', 'application/json')
      .set('Accept', 'application/json, text/event-stream')
      .set('Authorization', `Bearer ${token}`)
      .send({ jsonrpc: '2.0', id: 1, method, params })
    expect(res.status).toBe(200)
    return JSON.parse(res.text.match(/data: (.+)/)![1])
  }
  const listed = async (scopes?: string[]) => {
    const body = await rpc(await signAccessToken({ apiKey: KEY, scopes }), 'tools/list')
    return (body.result.tools as Array<{ name: string }>).map((t) => t.name).sort()
  }

  const FORMS_TOOLS = [
    'list_forms', 'create_form', 'update_form', 'archive_form', 'unarchive_form', 'copy_form',
    'get_form_stats', 'get_form_analytics', 'list_form_submissions', 'export_submissions_csv', 'export_submission_pdf',
  ]
  const WEBHOOK_TOOLS = [
    'list_webhook_endpoints', 'create_webhook_endpoint', 'get_webhook_endpoint',
    'update_webhook_endpoint', 'delete_webhook_endpoint',
  ]
  const CONFIG_TOOLS = ['pull_project_config', 'plan_project_config', 'apply_project_config']
  const FULL_ACCESS_TOOLS = ['add_sending_domain', 'delete_sending_domain']

  const EMAIL_TOOLS = [
    'validate_credentials', 'send_secure_email', 'check_email_status', 'schedule_email',
    'get_scheduled_email', 'reschedule_email', 'cancel_scheduled_email',
    'list_sending_domains', 'get_sending_domain', 'verify_sending_domain',
    'list_receiving_domains', 'create_receiving_domain', 'get_receiving_domain',
    'delete_receiving_domain', 'list_receiving_mailboxes', 'create_receiving_mailbox',
    'get_receiving_mailbox', 'delete_receiving_mailbox', 'list_received_emails',
    'get_received_email', 'get_received_email_attachment',
  ]
  const MARKETING_TOOLS = [
    'validate_marketing_access', 'list_subscribers', 'get_subscriber', 'create_subscriber',
    'update_subscriber', 'get_subscribed_count', 'list_marketing_lists', 'list_subscription_lists',
    'create_subscription_list', 'list_dynamic_lists', 'list_subscriber_custom_fields',
    'list_campaign_sends', 'list_campaign_deliveries', 'get_campaign_analytics',
    'get_marketing_bulk_job',
  ]
  const EMAIL_MARKETING_TOOLS = [...TOOL_SCOPES]
    .filter(([name, scopes]) => scopes.join(',') === 'email_api,marketing' && !MARKETING_TOOLS.includes(name))
    .map(([name]) => name)

  it('lists the Email API marketing, legacy marketing and credential-free tools for marketing, never send_secure_email', async () => {
    const names = await listed(['marketing'])
    expect(EMAIL_MARKETING_TOOLS).toHaveLength(63)
    expect(names).toEqual([...EMAIL_MARKETING_TOOLS, ...MARKETING_TOOLS, ...OPEN].sort())
    expect(names).toContain('send_broadcast')
    expect(names).not.toContain('send_secure_email')
  })

  it('lists the email, webhook, paubox.toml, every marketing and credential-free tool for email_api', async () => {
    const names = await listed(['email_api'])
    expect(names).toEqual([...EMAIL_TOOLS, ...WEBHOOK_TOOLS, ...CONFIG_TOOLS, ...EMAIL_MARKETING_TOOLS, ...MARKETING_TOOLS, ...OPEN].sort())
    expect(names).toHaveLength(110)
    for (const tool of ['list_contacts', 'list_templates', 'add_suppressions', 'send_broadcast', ...MARKETING_TOOLS]) {
      expect(names).toContain(tool)
    }
  })

  it('lists only forms, webhook and credential-free tools for forms, and no marketing tools', async () => {
    const names = await listed(['forms'])
    expect(names).toEqual([...FORMS_TOOLS, ...WEBHOOK_TOOLS, ...OPEN].sort())
    for (const tool of ['list_contacts', 'send_broadcast', 'list_subscribers']) expect(names).not.toContain(tool)
  })

  it('refuses a call to a legacy marketing tool from a forms key', async () => {
    const body = await rpc(await signAccessToken({ apiKey: KEY, scopes: ['forms'] }), 'tools/call', {
      name: 'list_subscribers',
      arguments: {},
    })
    expect(JSON.stringify(body)).toContain('Tool list_subscribers disabled')
    expect(calls).toHaveLength(0)
  })

  it('lists every tool but the full-access ones for all three product scopes', async () => {
    expect(await listed(['email_api', 'marketing', 'forms'])).toEqual(ALL.filter((t) => !FULL_ACCESS_TOOLS.includes(t)))
  })

  it('keeps a connection\'s tool list through a refresh IAM can\'t answer', async () => {
    entitlements = { status: 503 }
    const res = await refresh(['marketing'])
    const body = await rpc(res.body.access_token, 'tools/list')
    expect((body.result.tools as Array<{ name: string }>).map((t) => t.name).sort()).toEqual([...EMAIL_MARKETING_TOOLS, ...MARKETING_TOOLS, ...OPEN].sort())
  })

  it.each([[[]], [['inbound_security']]])('lists only the credential-free tools for scopes %j', async (scopes: string[]) => {
    expect(await listed(scopes)).toEqual(OPEN)
  })

  it.each([[['full_access', 'email_api', 'marketing', 'forms']], [['full_access']]])(
    'lists every tool for a full-access key, with or without the product scopes IAM adds (%j)',
    async (scopes: string[]) => {
      expect(await listed(scopes)).toEqual(ALL)
    },
  )

  it('lists every tool when the token carries no scopes (older tokens, a pasted key)', async () => {
    expect(await listed(undefined)).toEqual(ALL)
  })

  it('lists every tool for a key in the x-paubox-api-key header, which has no scopes', async () => {
    const res = await request(testServer.baseUrl)
      .post('/mcp')
      .set('Content-Type', 'application/json')
      .set('Accept', 'application/json, text/event-stream')
      .set('x-paubox-api-key', KEY)
      .send({ jsonrpc: '2.0', id: 1, method: 'tools/list' })
    const body = JSON.parse(res.text.match(/data: (.+)/)![1])
    expect((body.result.tools as Array<{ name: string }>).map((t) => t.name).sort()).toEqual(ALL)
  })

  it('refuses a call to a tool the scopes leave out', async () => {
    const body = await rpc(await signAccessToken({ apiKey: KEY, scopes: ['forms'] }), 'tools/call', {
      name: 'send_secure_email',
      arguments: { from: 'a@b.co', to: 'c@d.co', subject: 's', text: 't' },
    })
    expect(JSON.stringify(body)).toContain('Tool send_secure_email disabled')
    expect(calls).toHaveLength(0)
  })
})

describe('IAM failures go to Sentry', () => {
  let messages: Array<{ message: string; context: { tags: Record<string, string>; fingerprint: string[] } }> = []
  const sentry: SentryLike = {
    captureMessage: (message, context) => {
      messages.push({ message, context: context as (typeof messages)[0]['context'] })
      return ''
    },
    captureException: () => {
      throw new Error('not expected')
    },
  }

  beforeEach(() => {
    messages = []
  })

  afterEach(() => {
    // Identifiers only: never the key.
    expect(JSON.stringify(messages)).not.toContain(KEY)
  })

  it.each([
    ['answers 500', { status: 500 }, '500', undefined],
    ['answers 503', { status: 503 }, '503', undefined],
    ['drops the connection', 'drop', 'none', 'TypeError'],
    ['redirects', { status: 307, location: 'other-origin' }, 'none', 'TypeError'],
  ] as Array<[string, Answer, string, string | undefined]>)(
    'reports the key check when IAM %s, with the route and the request ID IAM received',
    async (_label: string, a: Answer, status: string, networkError: string | undefined) => {
      entitlements = a
      expect((await checkApiKey(KEY, sentry)).kind).toBe('unknown')
      expect(messages).toHaveLength(1)
      const { tags } = messages[0].context
      expect(tags.iam_route).toBe('/v1/api_key_entitlements')
      expect(tags.upstream_status).toBe(status)
      expect(tags.network_error).toBe(networkError)
      expect(tags.request_id).toMatch(/^pbmcp-/)
      expect(tags.request_id).toBe(entitlementCalls()[0].requestId)
    },
  )

  it('reports a key check that times out', async () => {
    entitlements = 'hang'
    expect((await checkApiKey(KEY, sentry)).kind).toBe('unknown')
    expect(messages.map((m) => m.context.tags.network_error)).toEqual(['TimeoutError'])
  }, 15000)

  it.each([[{ status: 500 }], ['drop']] as Array<[Answer]>)('reports a revoke that fails (%j)', async (a: Answer) => {
    revoke = a
    expect(await revokeAuthorizedApp(KEY, sentry)).toBe('failed')
    expect(messages).toHaveLength(1)
    expect(messages[0].message).toMatch(/^paubox-mcp IAM DELETE \/v2\/authorized_apps\/current: /)
    expect(messages[0].context.tags.request_id).toBe(revokeCalls()[0].requestId)
  })

  it.each([401, 403, 404, 429])('leaves an IAM %i unreported, as with tools', async (status: number) => {
    entitlements = { status }
    revoke = { status }
    await checkApiKey(KEY, sentry)
    await revokeAuthorizedApp(KEY, sentry)
    expect(messages).toEqual([])
  })

  it('leaves a successful check and revoke unreported', async () => {
    expect((await checkApiKey(KEY, sentry)).kind).toBe('live')
    expect(await revokeAuthorizedApp(KEY, sentry)).toBe('done')
    expect(messages).toEqual([])
  })

  it('groups failures by route and status class', () => {
    reportIamFailure(sentry, '/v1/api_key_entitlements', { requestId: 'pbmcp-1', method: 'GET', product: 'x', status: 502 })
    expect(messages[0].context.fingerprint).toEqual(['iam-failure', '/v1/api_key_entitlements', 'HTTP 5xx'])
  })
})

describe('TOOL_SCOPES', () => {
  it('names a scope rule for exactly the tools in tools.json', () => {
    expect([...TOOL_SCOPES.keys()].sort()).toEqual((expectedTools as string[]).slice().sort())
  })

  it('keeps every scope combination within the 128 tools some clients accept', () => {
    const scopes = ['email_api', 'marketing', 'forms', 'full_access', 'inbound_security']
    const counts = new Map<string, number>()
    const combos: Array<string[] | undefined> = [undefined]
    for (let mask = 0; mask < 1 << scopes.length; mask++) combos.push(scopes.filter((_, i) => mask & (1 << i)))
    for (const combo of combos) {
      const count = (expectedTools as string[]).filter((tool) => toolAllowed(tool, combo)).length
      counts.set(combo === undefined ? 'none known' : combo.join('+') || 'empty', count)
      expect([combo, count <= 128]).toEqual([combo, true])
    }
    expect(counts.get('email_api')).toBe(110)
    expect(counts.get('marketing')).toBe(81)
    expect(counts.get('forms')).toBe(19)
    expect(counts.get('email_api+marketing')).toBe(110)
    expect(counts.get('email_api+forms')).toBe(121)
    expect(counts.get('email_api+marketing+forms')).toBe(121)
    expect(counts.get('none known')).toBe(123)
  })

  it('refuses to register a tool with no scope rule, so a new tool must be placed', () => {
    const server: { tool: (name: string) => { disable(): void } } = { tool: () => ({ disable() {} }) }
    limitToolsToScopes(server, ['email_api'])
    expect(() => server.tool('brand_new_tool')).toThrow('has no entry in TOOL_SCOPES')
  })
})
