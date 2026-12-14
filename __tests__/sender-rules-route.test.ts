// The inbound sender rule tools through the real /mcp route: the connection token
// sealed in our access token goes to IAM and pb_security (one local mock playing
// both), the API key never does, and PAUBOX_CONNECTION_TOKENS gates them.

process.env.JWT_SECRET = 'test-jwt-secret-for-sender-rules-tests-32'
process.env.PAUBOX_SIGN_IN_APPROVAL_URL = 'https://next.paubox.test/mcp/approval'
// The MCP route falls back to this outside production; keep it from masking a missing key.
delete process.env.PAUBOX_API_KEY

import { jest } from '@jest/globals'
import http from 'http'
import type { AddressInfo } from 'net'
import request from 'supertest'
import { signAccessToken } from '../lib/oauth-jwt'
import { closeTestServer, createTestServer, type TestServer } from './test-helpers'

const CONNECTION_TOKEN = 'pbca_route_connection_token'
const API_KEY = 'pk_route_api_key_1234567890'

type Seen = { method: string; url: string; authorization?: string; body: string }
const seen: Seen[] = []
// Answers for pb_security, in order; then 200 with an empty page.
const securityAnswers: Array<{ status: number; body: object }> = []
let mock: http.Server
let testServer: TestServer

beforeAll(async () => {
  mock = http.createServer((req, res) => {
    let body = ''
    req.on('data', (chunk) => (body += chunk))
    req.on('end', () => {
      const url = req.url ?? ''
      seen.push({ method: req.method ?? '', url, authorization: req.headers.authorization, body })
      const answer = url.startsWith('/v1/token_entitlements')
        ? { status: 200, body: { id: 5, customer_id: 42, connection: { id: 3, read_only: false } } }
        : (securityAnswers.shift() ?? { status: 200, body: { data: [], pageInfo: { count: 0 } } })
      res.writeHead(answer.status, { 'content-type': 'application/json' }).end(JSON.stringify(answer.body))
    })
  })
  await new Promise<void>((resolve) => mock.listen(0, '127.0.0.1', () => resolve()))
  const origin = `http://127.0.0.1:${(mock.address() as AddressInfo).port}`
  process.env.PAUBOX_IAM_URL = origin
  // As in pauboxlab: the base has a path, and pb_security sits beside it at /security.
  process.env.PAUBOX_API_BASE_URL = `${origin}/emailapi`
  testServer = await createTestServer()
}, 30000)

afterAll(async () => {
  await closeTestServer(testServer)
  mock.closeAllConnections()
  await new Promise<void>((resolve) => mock.close(() => resolve()))
  delete process.env.PAUBOX_API_BASE_URL
  delete process.env.PAUBOX_CONNECTION_TOKENS
})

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
  seen.length = 0
  securityAnswers.length = 0
  process.env.PAUBOX_CONNECTION_TOKENS = 'true'
})

async function callTool(name: string, args: object, headers: Record<string, string>) {
  const res = await request(testServer.baseUrl)
    .post('/mcp')
    .set('Content-Type', 'application/json')
    .set('Accept', 'application/json, text/event-stream')
    .set(headers)
    .send({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } })
  expect(res.status).toBe(200)
  expect(res.text).not.toMatch(/pbc[ar]_/)
  const match = res.text.match(/data: (.+)/)
  expect(match).toBeTruthy()
  const result = JSON.parse((match as RegExpMatchArray)[1]).result
  return { text: result.content[0].text as string, isError: result.isError as boolean | undefined }
}

const bearer = async (payload: { apiKey?: string; connectionToken?: string }) => ({
  Authorization: `Bearer ${await signAccessToken(payload)}`,
})

it('sends the connection token to IAM for the account, then to pb_security with it', async () => {
  const result = await callTool('list_sender_rules', { search: 'spam' }, await bearer({ connectionToken: CONNECTION_TOKEN }))

  expect(seen.map(({ method, url, authorization }) => [method, url, authorization])).toEqual([
    ['GET', '/v1/token_entitlements?connection_tokens=1', `Bearer ${CONNECTION_TOKEN}`],
    ['GET', '/security/sender_rules?search=spam&customer_id=42', `Bearer ${CONNECTION_TOKEN}`],
  ])
  expect(JSON.parse(result.text)).toEqual({ data: [], pageInfo: { count: 0 } })
})

it('never sends the API key, even when our token carries one beside the connection', async () => {
  securityAnswers.push({ status: 200, body: { created: ['*@spam.io'], existing: [], invalid: [] } })
  const result = await callTool(
    'create_sender_rules',
    { action: 'block', patterns: ['*@spam.io'], scope: 'customer' },
    await bearer({ apiKey: API_KEY, connectionToken: CONNECTION_TOKEN }),
  )

  expect(seen.map((s) => s.authorization)).toEqual([`Bearer ${CONNECTION_TOKEN}`, `Bearer ${CONNECTION_TOKEN}`])
  expect(JSON.stringify(seen)).not.toContain(API_KEY)
  expect(seen[1]).toMatchObject({
    method: 'POST',
    url: '/security/sender_rules?customer_id=42',
    body: JSON.stringify({ action: 'block', patterns: ['*@spam.io'], scope: 'customer' }),
  })
  expect(JSON.parse(result.text).created).toEqual(['*@spam.io'])
})

it.each([
  ['the x-paubox-api-key header', async () => ({ 'x-paubox-api-key': API_KEY })],
  ['an API-key-only access token', () => bearer({ apiKey: API_KEY })],
])('with %s, asks the user to sign in and calls nothing', async (_how: string, headers: () => Promise<Record<string, string>>) => {
  const result = await callTool('delete_sender_rules', { rules: [{ scope: 'address', id: 1 }] }, await headers())
  expect(result.isError).toBe(true)
  expect(result.text).toContain('choose Sign in with Paubox')
  expect(seen).toEqual([])
})

it('refuses a connection token issued before connections were turned off', async () => {
  delete process.env.PAUBOX_CONNECTION_TOKENS
  const result = await callTool('list_sender_rules', {}, await bearer({ connectionToken: CONNECTION_TOKEN }))
  expect(result.isError).toBe(true)
  expect(result.text).toContain('not available on this Paubox MCP server')
  expect(seen).toEqual([])
})

it("passes on pb_security's refusal of a write on a read-only connection", async () => {
  securityAnswers.push({ status: 403, body: { message: "this connection is read-only and can't make changes" } })
  const result = await callTool(
    'update_sender_rule',
    { scope: 'address', id: 9, action: 'allow', pattern: 'pat@example.com' },
    await bearer({ connectionToken: CONNECTION_TOKEN }),
  )
  expect(seen[1]).toMatchObject({ method: 'PATCH', url: '/security/sender_rules/address/9?customer_id=42' })
  expect(result.isError).toBe(true)
  expect(result.text).toContain("Paubox Inbound Security answered HTTP 403: this connection is read-only and can't make changes")
})

// Last, so it covers every request above.
it('never writes a connection token to the console', () => {
  expect(logged.filter((line) => /pbc[ar]_/.test(line))).toEqual([])
})
