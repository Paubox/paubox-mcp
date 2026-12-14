// Integration test: real requests through the hosted Next.js server with Sentry
// enabled, asserting on the envelopes the SDK actually sends.
//
// Sentry's transport and axios both honor https_proxy. The local fake proxy
// below terminates TLS for oops.paubox.net and api.paubox.com itself, with a
// throwaway self-signed certificate, and refuses any other host, so nothing
// reaches the real Sentry or the Paubox API.

import * as Sentry from '@sentry/nextjs'
import type { Event } from '@sentry/nextjs'
import { execFileSync } from 'child_process'
import { mkdtempSync, readFileSync, rmSync } from 'fs'
import http from 'http'
import type { AddressInfo } from 'net'
import { tmpdir } from 'os'
import { join } from 'path'
import tls from 'tls'
import { gunzipSync } from 'zlib'
import request from 'supertest'
import { createTestServer, closeTestServer, TestServer } from './test-helpers'

const API_KEY = 'pk_test_sentry_scrub_key_0123456789'
const ACCESS_TOKEN = 'eyJ.sentry-scrub-access-token.0123456789'
const GRANT = 'sentry-scrub-iam-grant-0123456789'
const STATE = 'sentry-scrub-state-0123456789'
const SIGN_IN_COOKIE = 'sentry-scrub-sign-in-cookie-0123456789'
const SECRETS = [API_KEY, ACCESS_TOKEN, GRANT, STATE, SIGN_IN_COOKIE]

type Item = { type: string; payload: Event }
// jest's ESM interop names only some of this CJS build's exports; `default` has them all.
const { getClient } = (Sentry as unknown as { default: typeof Sentry }).default

let testServer: TestServer
let proxy: http.Server
const envelopes: string[] = []
const originalEnv = {
  HTTPS_PROXY: process.env.HTTPS_PROXY,
  https_proxy: process.env.https_proxy,
  PAUBOX_SENTRY_DISABLED: process.env.PAUBOX_SENTRY_DISABLED,
}
const originalCAs = tls.getCACertificates('default')

function selfSignedCert(): { key: Buffer; cert: Buffer } {
  const dir = mkdtempSync(join(tmpdir(), 'pbmcp-cert-'))
  try {
    execFileSync('openssl', [
      'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
      '-subj', '/CN=oops.paubox.net', '-addext', 'subjectAltName=DNS:oops.paubox.net,DNS:api.paubox.com',
      '-keyout', join(dir, 'key.pem'), '-out', join(dir, 'cert.pem'),
    ], { stdio: 'ignore' })
    return { key: readFileSync(join(dir, 'key.pem')), cert: readFileSync(join(dir, 'cert.pem')) }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

function items(): Item[] {
  return envelopes.flatMap((envelope) => {
    const lines = envelope.split('\n').slice(1)
    const out: Item[] = []
    for (let i = 0; i + 1 < lines.length; i += 2) {
      out.push({ type: JSON.parse(lines[i]).type, payload: JSON.parse(lines[i + 1]) })
    }
    return out
  })
}

async function waitFor(match: (item: Item) => boolean): Promise<Item> {
  const deadline = Date.now() + 10_000
  while (Date.now() < deadline) {
    const found = items().find(match)
    if (found) return found
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  throw new Error(`no matching Sentry item; saw ${items().map((i) => i.type).join(', ') || 'nothing'}`)
}

beforeAll(async () => {
  const fakeApi = http.createServer((req, res) => {
    req.resume()
    req.on('end', () => {
      res.writeHead(503, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ errors: [{ code: 503, title: 'Error', details: 'simulated' }] }))
    })
  })
  const fakeSentry = http.createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk) => chunks.push(chunk))
    req.on('end', () => {
      const body = Buffer.concat(chunks)
      envelopes.push((req.headers['content-encoding'] === 'gzip' ? gunzipSync(body) : body).toString())
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end('{}')
    })
  })
  const upstreams: Record<string, http.Server> = { 'oops.paubox.net:443': fakeSentry, 'api.paubox.com:443': fakeApi }

  const { key, cert } = selfSignedCert()
  const secureContext = tls.createSecureContext({ key, cert })
  tls.setDefaultCACertificates([...originalCAs, cert.toString()])

  proxy = http.createServer((_req, res) => {
    res.writeHead(502)
    res.end()
  })
  proxy.on('connect', (req, socket) => {
    const upstream = upstreams[req.url ?? '']
    if (!upstream) return socket.destroy()
    socket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
    upstream.emit('connection', new tls.TLSSocket(socket, { isServer: true, secureContext }))
  })
  await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', () => resolve()))
  const proxyUrl = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`
  process.env.HTTPS_PROXY = proxyUrl
  process.env.https_proxy = proxyUrl
  delete process.env.PAUBOX_SENTRY_DISABLED
  testServer = await createTestServer()
}, 30000)

afterAll(async () => {
  await getClient()?.close(2000)
  tls.setDefaultCACertificates(originalCAs)
  for (const [name, value] of Object.entries(originalEnv)) {
    if (value === undefined) delete process.env[name]
    else process.env[name] = value
  }
  await closeTestServer(testServer)
  proxy.closeAllConnections?.()
  await new Promise<void>((resolve) => proxy.close(() => resolve()))
})

function headerNames(item: Item): string[] {
  return Object.keys(item.payload.request?.headers ?? {}).map((name) => name.toLowerCase())
}

describe('Sentry events from the hosted server', () => {
  it('reports a failed tool call with its tags but without the API key or bearer token', async () => {
    const response = await request(testServer.baseUrl)
      .post('/mcp')
      .set('Content-Type', 'application/json')
      .set('Accept', 'application/json, text/event-stream')
      .set('x-paubox-api-key', API_KEY)
      .set('Authorization', `Bearer ${ACCESS_TOKEN}`)
      .send({
        jsonrpc: '2.0', id: 1, method: 'tools/call',
        params: { name: 'send_secure_email', arguments: { from: 'a@example.com', to: ['b@example.com'], subject: 's', message: 'm' } },
      })
    expect(response.status).toBe(200)

    const event = await waitFor((item) => item.type === 'event' && item.payload.tags?.mcp_tool === 'send_secure_email')
    expect(event.payload.tags).toMatchObject({ upstream_status: '503', request_id: expect.stringMatching(/^pbmcp-/) })
    // The request was attached, so the headers were scrubbed rather than never sent.
    expect(headerNames(event)).toContain('content-type')
    expect(headerNames(event)).not.toContain('x-paubox-api-key')
    expect(headerNames(event)).not.toContain('authorization')

    const transaction = await waitFor((item) => item.type === 'transaction' && /\/mcp/.test(item.payload.request?.url ?? ''))
    expect(headerNames(transaction)).toContain('content-type')
    expect(headerNames(transaction)).not.toContain('x-paubox-api-key')
    expect(headerNames(transaction)).not.toContain('authorization')
  }, 20000)

  it('sends the sign-in callback without its grant, state or cookie', async () => {
    await request(testServer.baseUrl)
      .get(`/oauth/callback?code=${GRANT}&state=${STATE}`)
      .set('Cookie', `__Host-paubox-mcp-sign-in=${SIGN_IN_COOKIE}`)

    const transaction = await waitFor((item) => item.type === 'transaction' && /oauth\/callback/.test(item.payload.request?.url ?? ''))
    expect(transaction.payload.request?.url).toContain('code=[Filtered]')
    expect(transaction.payload.request?.cookies).toBeUndefined()
  }, 20000)

  it('never sent any of the secrets, anywhere in any envelope', async () => {
    await getClient()?.flush(2000)
    expect(envelopes.length).toBeGreaterThan(0)
    for (const envelope of envelopes) {
      for (const secret of SECRETS) expect(envelope).not.toContain(secret)
    }
  })
})
