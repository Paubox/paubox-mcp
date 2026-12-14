// Unit tests for the "Sign in with Paubox" building blocks: config, PKCE,
// the approval URL, the STS header IAM verifies, IAM code redemption, and the
// sealed sign-in cookie.

process.env.JWT_SECRET = 'test-jwt-secret-for-sign-in-tests-32-chars'
process.env.AWS_ACCESS_KEY_ID = 'AKIDEXAMPLE'
process.env.AWS_SECRET_ACCESS_KEY = 'wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY'
delete process.env.AWS_SESSION_TOKEN

import { createHash, createHmac } from 'crypto'
import http from 'http'
import type { AddressInfo } from 'net'
import { EncryptJWT } from 'jose'
import { openSignIn, sealSignIn, signAuthCode, type SignInFlow } from '../lib/oauth-jwt'
import {
  buildApprovalUrl,
  checkSignInEnv,
  newPkcePair,
  redeemGrant,
  signInConfig,
  signInCookie,
  stsAuthHeader,
} from '../lib/paubox-sign-in'

const sha256 = (data: string) => createHash('sha256').update(data).digest('hex')
const hmac = (key: Buffer | string, data: string) => createHmac('sha256', key).update(data).digest()
// SigV4 wants RFC 3986 encoding; encodeURIComponent leaves !'()* alone.
const rfc3986 = (s: string) =>
  encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)

// Recompute the SigV4 query signature from the spec, independent of the
// signer, the way STS will when IAM forwards the URL.
function expectedSignature(url: URL, secretKey: string): string {
  const params = [...url.searchParams].filter(([name]) => name !== 'X-Amz-Signature')
  const canonicalQuery = params
    .map(([name, value]) => [rfc3986(name), rfc3986(value)])
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([name, value]) => `${name}=${value}`)
    .join('&')
  const canonicalRequest = ['GET', '/', canonicalQuery, `host:${url.host}\n`, 'host', sha256('')].join('\n')
  const amzDate = url.searchParams.get('X-Amz-Date')!
  const scope = `${amzDate.slice(0, 8)}/us-west-2/sts/aws4_request`
  const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256(canonicalRequest)].join('\n')
  const key = ['us-west-2', 'sts', 'aws4_request'].reduce(
    (k, part) => hmac(k, part),
    hmac(`AWS4${secretKey}`, amzDate.slice(0, 8)),
  )
  return createHmac('sha256', key).update(stringToSign).digest('hex')
}

describe('signInConfig', () => {
  const saved = { ...process.env }
  afterEach(() => {
    process.env = { ...saved }
  })

  it('is null unless both the approval page and IAM are configured', () => {
    delete process.env.PAUBOX_SIGN_IN_APPROVAL_URL
    delete process.env.PAUBOX_IAM_URL
    expect(signInConfig()).toBeNull()

    process.env.PAUBOX_SIGN_IN_APPROVAL_URL = 'https://next.paubox.com/mcp/approval'
    expect(signInConfig()).toBeNull()

    delete process.env.PAUBOX_SIGN_IN_APPROVAL_URL
    process.env.PAUBOX_IAM_URL = 'https://iam.prod.paubox.net'
    expect(signInConfig()).toBeNull()
  })

  it('drops trailing slashes from the IAM URL', () => {
    process.env.PAUBOX_SIGN_IN_APPROVAL_URL = 'https://next.paubox.com/mcp/approval'
    process.env.PAUBOX_IAM_URL = 'https://iam.prod.paubox.net//'
    expect(signInConfig()).toEqual({
      approvalUrl: 'https://next.paubox.com/mcp/approval',
      iamUrl: 'https://iam.prod.paubox.net',
    })
  })
})

describe('checkSignInEnv', () => {
  const APPROVAL = 'https://next.paubox.com/mcp/approval'
  const IAM = 'https://iam.prod.paubox.net'

  it.each([
    ['both', { PAUBOX_SIGN_IN_APPROVAL_URL: APPROVAL, PAUBOX_IAM_URL: IAM }],
    ['neither', {}],
  ])('accepts %s', (_label: string, env: NodeJS.ProcessEnv) => {
    expect(() => checkSignInEnv(env)).not.toThrow()
  })

  it.each([
    ['the approval URL', { PAUBOX_SIGN_IN_APPROVAL_URL: APPROVAL }],
    ['the IAM URL', { PAUBOX_IAM_URL: IAM }],
    ['the IAM URL, with an empty approval URL', { PAUBOX_SIGN_IN_APPROVAL_URL: '', PAUBOX_IAM_URL: IAM }],
  ])('refuses %s alone, which would bring back the key form without key checks', (_label: string, env: NodeJS.ProcessEnv) => {
    expect(() => checkSignInEnv(env)).toThrow('Set both PAUBOX_SIGN_IN_APPROVAL_URL and PAUBOX_IAM_URL, or neither')
  })
})

describe('newPkcePair', () => {
  it('returns an S256 challenge of a fresh 43-character verifier', () => {
    const a = newPkcePair()
    const b = newPkcePair()
    expect(a.verifier).toMatch(/^[A-Za-z0-9_-]{43}$/)
    expect(a.challenge).toBe(createHash('sha256').update(a.verifier).digest('base64url'))
    expect(b.verifier).not.toBe(a.verifier)
  })
})

describe('buildApprovalUrl', () => {
  it('adds client, code_challenge and state to the approval page URL', () => {
    const url = new URL(
      buildApprovalUrl(
        { approvalUrl: 'https://next.paubox.com/mcp/approval', iamUrl: 'https://iam' },
        'chatgpt',
        'challenge-value',
        'state-value',
      ),
    )
    expect(`${url.origin}${url.pathname}`).toBe('https://next.paubox.com/mcp/approval')
    expect(Object.fromEntries(url.searchParams)).toEqual({
      client: 'chatgpt',
      code_challenge: 'challenge-value',
      state: 'state-value',
    })
  })
})

describe('signInCookie', () => {
  it('is host-only, HttpOnly, Secure and Lax so it survives the top-level return from next.paubox.com', () => {
    expect(signInCookie('v', 600)).toBe(
      '__Host-paubox-mcp-sign-in=v; Path=/; Max-Age=600; HttpOnly; Secure; SameSite=Lax',
    )
  })
})

describe('stsAuthHeader', () => {
  const credentials = {
    accessKeyId: 'AKIDEXAMPLE',
    secretAccessKey: 'wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY',
  }

  it('presigns STS GetCallerIdentity in us-west-2 for 5 minutes', async () => {
    const url = new URL(await stsAuthHeader(credentials))

    expect(`${url.origin}${url.pathname}`).toBe('https://sts.us-west-2.amazonaws.com/')
    expect(url.searchParams.get('Action')).toBe('GetCallerIdentity')
    expect(url.searchParams.get('Version')).toBe('2011-06-15')
    expect(url.searchParams.get('X-Amz-Algorithm')).toBe('AWS4-HMAC-SHA256')
    expect(url.searchParams.get('X-Amz-Credential')).toMatch(
      /^AKIDEXAMPLE\/\d{8}\/us-west-2\/sts\/aws4_request$/,
    )
    expect(url.searchParams.get('X-Amz-Expires')).toBe('300')
    expect(url.searchParams.get('X-Amz-SignedHeaders')).toBe('host')
    expect(url.searchParams.has('X-Amz-Security-Token')).toBe(false)
  })

  it('carries a signature STS will accept', async () => {
    const url = new URL(await stsAuthHeader(credentials))
    expect(url.searchParams.get('X-Amz-Signature')).toBe(
      expectedSignature(url, credentials.secretAccessKey),
    )
  })

  it('signs the session token of temporary (ECS task role) credentials', async () => {
    const sessionToken = 'FwoGZXIvYXdzEJr//////////wEaDOexample+token/with=symbols'
    const url = new URL(await stsAuthHeader({ ...credentials, sessionToken }))

    expect(url.searchParams.get('X-Amz-Security-Token')).toBe(sessionToken)
    expect(url.searchParams.get('X-Amz-Signature')).toBe(
      expectedSignature(url, credentials.secretAccessKey),
    )
  })
})

describe('redeemGrant', () => {
  let server: http.Server
  let iamUrl: string
  let reply: { status: number; body: string }
  let received: { method?: string; url?: string; headers: http.IncomingHttpHeaders; body: string }

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      let body = ''
      req.on('data', (chunk) => (body += chunk))
      req.on('end', () => {
        received = { method: req.method, url: req.url, headers: req.headers, body }
        res.writeHead(reply.status, { 'content-type': 'application/json' })
        res.end(reply.body)
      })
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
    iamUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  })

  afterAll(async () => {
    server.closeAllConnections()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  })

  const config = () => ({ approvalUrl: 'https://next.paubox.com/mcp/approval', iamUrl })

  it('posts the code and verifier with the STS header and returns the new key', async () => {
    reply = { status: 201, body: JSON.stringify({ id: 'key-1', api_key: 'pk_new_key' }) }

    await expect(redeemGrant(config(), 'grant-code', 'the-verifier')).resolves.toBe('pk_new_key')

    expect(received.method).toBe('POST')
    expect(received.url).toBe('/v2/api_key_grants/redeem')
    expect(JSON.parse(received.body)).toEqual({ code: 'grant-code', code_verifier: 'the-verifier' })
    expect(received.headers['content-type']).toBe('application/json')
    expect(received.headers['x-aws-auth']).toMatch(
      /^https:\/\/sts\.us-west-2\.amazonaws\.com\/\?Action=GetCallerIdentity&/,
    )
    expect(received.headers['x-request-id']).toMatch(/^pbmcp-/)
    expect(received.headers['x-paubox-client']).toBe('paubox-mcp')
  })

  it.each([
    ['invalid_grant', 400, JSON.stringify({ error: 'invalid_grant' })],
    ['a 403 (caller not allowed)', 403, '{}'],
    ['a 500', 500, '{}'],
    ['a body without api_key', 201, JSON.stringify({ id: 'key-1' })],
    ['an empty api_key', 201, JSON.stringify({ api_key: '' })],
    ['a body that is not JSON', 201, '<html>gateway</html>'],
  ])('throws for %s', async (_label: string, status: number, body: string) => {
    reply = { status, body }
    await expect(redeemGrant(config(), 'c', 'v')).rejects.toThrow(/IAM redeem/)
  })

  it('names the request id when IAM fails, so the error can be found in Graylog', async () => {
    reply = { status: 502, body: '' }
    const message = await redeemGrant(config(), 'c', 'v').catch((e: Error) => e.message)
    expect(message).toBe(`IAM redeem failed with 502 (request ${received.headers['x-request-id']})`)
  })

  it('rejects when IAM is unreachable', async () => {
    const error = await redeemGrant({ ...config(), iamUrl: 'http://127.0.0.1:9' }, 'c', 'v').catch(
      (e: unknown) => e,
    )
    // fetch's TypeError comes from Node's realm, not Jest's, so check the message.
    expect((error as Error).message).toBe('fetch failed')
  })
})

describe('sealSignIn / openSignIn', () => {
  const flow: SignInFlow = {
    verifier: 'v'.repeat(43),
    state: 's'.repeat(43),
    redirectUri: 'https://claude.ai/api/mcp/auth_callback',
    clientState: 'client-state',
    codeChallenge: 'c'.repeat(43),
  }
  const key = () => createHash('sha256').update(`paubox-mcp-jwe:${process.env.JWT_SECRET}`).digest()

  it('round-trips the flow', async () => {
    expect(await openSignIn(await sealSignIn(flow))).toMatchObject(flow)
  })

  it('does not expose the verifier in the cookie value', async () => {
    expect(await sealSignIn(flow)).not.toContain(flow.verifier)
  })

  it('rejects a tampered cookie', async () => {
    const sealed = await sealSignIn(flow)
    const parts = sealed.split('.')
    parts[3] = parts[3].slice(0, -2) + (parts[3].endsWith('AA') ? 'BB' : 'AA')
    expect(await openSignIn(parts.join('.'))).toBeNull()
  })

  it('rejects another token type, such as an auth code', async () => {
    const code = await signAuthCode({ apiKey: 'k', codeChallenge: 'c', redirectUri: flow.redirectUri })
    expect(await openSignIn(code)).toBeNull()
  })

  it('rejects an expired cookie', async () => {
    const expired = await new EncryptJWT({ ...flow, type: 'sign_in' })
      .setProtectedHeader({ alg: 'dir', enc: 'A256GCM' })
      .setIssuedAt(Math.floor(Date.now() / 1000) - 700)
      .setExpirationTime(Math.floor(Date.now() / 1000) - 100)
      .encrypt(key())
    expect(await openSignIn(expired)).toBeNull()
  })

  it('rejects garbage', async () => {
    expect(await openSignIn('not-a-jwe')).toBeNull()
  })
})
