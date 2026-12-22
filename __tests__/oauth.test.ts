// Tests for the OAuth 2.1 + PKCE credential flow:
// - JWT utility round-trips and type safety
// - /.well-known discovery endpoints
// - /oauth/authorize (GET form rendering, POST code issuance)
// - /oauth/token (PKCE verification, error cases, full flow)
// - MCP route Bearer token credential resolution
//
// Only an apiKey is collected/embedded — Paubox no longer requires an API
// username. Legacy tokens/form fields that still carry apiUser must be
// tolerated and ignored.

process.env.JWT_SECRET = 'test-jwt-secret-for-oauth-tests-min-32-chars'
process.env.PAUBOX_API_KEY = 'test-key'

import { createHash, randomUUID } from 'crypto'
import { EncryptJWT, jwtDecrypt } from 'jose'
import request from 'supertest'
import {
  ACCESS_TOKEN_TTL_SECONDS,
  signAccessToken,
  signAuthCode,
  verifyAccessToken,
  verifyAuthCode,
} from '../lib/oauth-jwt'
import { cancelTarget, createTestServer, closeTestServer, TestServer } from './test-helpers'

let testServer: TestServer

beforeAll(async () => {
  testServer = await createTestServer()
}, 15000)

afterAll(async () => {
  await closeTestServer(testServer)
})

// PKCE helpers used throughout
const TEST_CODE_VERIFIER = 'test-code-verifier-for-pkce-abc123xyz789'
function computeChallenge(verifier: string): string {
  const digest = createHash('sha256').update(verifier).digest()
  return digest.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=/g, '')
}
const TEST_CODE_CHALLENGE = computeChallenge(TEST_CODE_VERIFIER)

const LOCALHOST_REDIRECT = 'http://localhost:9999/callback'
const CLAUDE_REDIRECT = 'https://claude.ai/api/mcp/auth_callback'

// validate_credentials echoes the apiKey masked to its first 4 chars —
// used to tell which credential a request actually resolved.
const masked = (key: string) => key.slice(0, 4) + '*'.repeat(Math.max(0, key.length - 4))

// Same key derivation as lib/oauth-jwt's getEncryptionKey — used to
// craft legacy tokens and to decrypt tokens for claim inspection.
const encryptionKey = () =>
  createHash('sha256').update(`paubox-mcp-jwe:${process.env.JWT_SECRET}`).digest()

// ─── JWT utilities ────────────────────────────────────────────────────────────

describe('lib/oauth-jwt', () => {
  it('signAuthCode / verifyAuthCode round-trip preserves payload', async () => {
    const token = await signAuthCode({
      apiKey: 'pk_test_key',
      codeChallenge: TEST_CODE_CHALLENGE,
      redirectUri: LOCALHOST_REDIRECT,
    })
    const payload = await verifyAuthCode(token)
    expect(payload.type).toBe('auth_code')
    expect(payload.apiKey).toBe('pk_test_key')
    expect(payload.codeChallenge).toBe(TEST_CODE_CHALLENGE)
    expect(payload.redirectUri).toBe(LOCALHOST_REDIRECT)
  })

  it('signAccessToken / verifyAccessToken round-trip preserves payload', async () => {
    const token = await signAccessToken({ apiKey: 'ak' })
    const payload = await verifyAccessToken(token)
    expect(payload.type).toBe('access_token')
    expect(payload.apiKey).toBe('ak')
  })

  it('verifyAuthCode rejects an access token (wrong type)', async () => {
    const accessToken = await signAccessToken({ apiKey: 'ak' })
    await expect(verifyAuthCode(accessToken)).rejects.toThrow()
  })

  it('verifyAccessToken rejects an auth code token (wrong type)', async () => {
    const authCode = await signAuthCode({
      apiKey: 'ak',
      codeChallenge: TEST_CODE_CHALLENGE, redirectUri: LOCALHOST_REDIRECT,
    })
    await expect(verifyAccessToken(authCode)).rejects.toThrow()
  })

  it('verifyAccessToken rejects a tampered token', async () => {
    const token = await signAccessToken({ apiKey: 'ak' })
    const tampered = token.slice(0, -4) + 'XXXX'
    await expect(verifyAccessToken(tampered)).rejects.toThrow()
  })
})

// ─── Legacy tokens that still carry apiUser ───────────────────────────────────

describe('legacy tokens carrying an apiUser claim', () => {
  it('verifyAccessToken accepts an old access token that still carries apiUser', async () => {
    const legacyToken = await new EncryptJWT({
      type: 'access_token',
      apiKey: 'pk_legacy_access_1234567890',
      apiUser: 'legacy-user@example.com',
    })
      .setProtectedHeader({ alg: 'dir', enc: 'A256GCM' })
      .setJti(randomUUID())
      .setIssuedAt()
      .setExpirationTime('1h')
      .encrypt(encryptionKey())

    const payload = await verifyAccessToken(legacyToken)
    expect(payload.apiKey).toBe('pk_legacy_access_1234567890')
  })

  it('POST /oauth/token refresh grant accepts an old refresh token that still carries apiUser', async () => {
    const legacyRefresh = await new EncryptJWT({
      type: 'refresh_token',
      apiKey: 'pk_legacy_refresh_1234567890',
      apiUser: 'legacy-user@example.com',
    })
      .setProtectedHeader({ alg: 'dir', enc: 'A256GCM' })
      .setJti(randomUUID())
      .setIssuedAt()
      .setExpirationTime('30d')
      .encrypt(encryptionKey())

    const res = await request(testServer.baseUrl)
      .post('/oauth/token')
      .type('form')
      .send({ grant_type: 'refresh_token', refresh_token: legacyRefresh })

    expect(res.status).toBe(200)
    const body = JSON.parse(res.text)
    const payload = await verifyAccessToken(body.access_token)
    expect(payload.apiKey).toBe('pk_legacy_refresh_1234567890')
    expect(payload.client).toBeUndefined()
  })

  it('POST /oauth/token refresh grant drops a client claim that is not a string', async () => {
    const odd = await new EncryptJWT({ type: 'refresh_token', apiKey: 'pk_odd_client_1234567890', client: 42 })
      .setProtectedHeader({ alg: 'dir', enc: 'A256GCM' })
      .setJti(randomUUID())
      .setIssuedAt()
      .setExpirationTime('30d')
      .encrypt(encryptionKey())

    const res = await request(testServer.baseUrl)
      .post('/oauth/token')
      .type('form')
      .send({ grant_type: 'refresh_token', refresh_token: odd })

    expect(res.status).toBe(200)
    expect((await verifyAccessToken(JSON.parse(res.text).access_token)).client).toBeUndefined()
  })
})

// ─── Discovery endpoints ──────────────────────────────────────────────────────

describe('GET /.well-known/oauth-protected-resource', () => {
  it('returns resource and authorization_servers pointing to the same origin', async () => {
    const res = await request(testServer.baseUrl)
      .get('/.well-known/oauth-protected-resource')

    expect(res.status).toBe(200)
    const body = JSON.parse(res.text)
    expect(body.resource).toMatch(new RegExp(`^${testServer.baseUrl}`))
    expect(body.authorization_servers).toContain(body.resource)
  })
})

describe('GET /.well-known/oauth-authorization-server', () => {
  it('returns complete OAuth 2.1 metadata', async () => {
    const res = await request(testServer.baseUrl)
      .get('/.well-known/oauth-authorization-server')

    expect(res.status).toBe(200)
    const body = JSON.parse(res.text)
    expect(body.issuer).toMatch(new RegExp(`^${testServer.baseUrl}`))
    expect(body.authorization_endpoint).toContain('/oauth/authorize')
    expect(body.token_endpoint).toContain('/oauth/token')
    expect(body.response_types_supported).toContain('code')
    expect(body.grant_types_supported).toContain('authorization_code')
    expect(body.code_challenge_methods_supported).toContain('S256')
    expect(body.token_endpoint_auth_methods_supported).toContain('none')
    expect(body.grant_types_supported).toContain('refresh_token')
  })

  it('advertises RFC 9207 iss support, which ChatGPT requires before it uses its fixed callback', async () => {
    const res = await request(testServer.baseUrl)
      .get('/.well-known/oauth-authorization-server')

    expect(JSON.parse(res.text).authorization_response_iss_parameter_supported).toBe(true)
  })
})

// ─── /oauth/authorize ─────────────────────────────────────────────────────────

describe('GET /oauth/authorize', () => {
  it('renders the Configure Paubox credential form asking only for an apiKey', async () => {
    const res = await request(testServer.baseUrl)
      .get('/oauth/authorize')
      .query({
        response_type: 'code',
        redirect_uri: LOCALHOST_REDIRECT,
        state: 'test-state',
        code_challenge: TEST_CODE_CHALLENGE,
        code_challenge_method: 'S256',
        client_id: 'https://claude.ai',
      })

    expect(res.status).toBe(200)
    expect(res.headers['content-type']).toContain('text/html')
    expect(res.text).toContain('Configure Paubox')
    expect(res.text).toContain('name="apiKey"')
    // The API username field is gone — only the key authenticates.
    expect(res.text).not.toContain('name="apiUser"')
  })

  it('accepts https://claude.ai/api/mcp/auth_callback as redirect_uri', async () => {
    const res = await request(testServer.baseUrl)
      .get('/oauth/authorize')
      .query({
        response_type: 'code',
        redirect_uri: CLAUDE_REDIRECT,
        code_challenge: TEST_CODE_CHALLENGE,
        code_challenge_method: 'S256',
      })

    expect(res.status).toBe(200)
    expect(res.text).toContain('Configure Paubox')
  })

  it('returns 400 for unsupported response_type', async () => {
    const res = await request(testServer.baseUrl)
      .get('/oauth/authorize')
      .query({
        response_type: 'token',
        redirect_uri: LOCALHOST_REDIRECT,
        code_challenge: TEST_CODE_CHALLENGE,
        code_challenge_method: 'S256',
      })

    expect(res.status).toBe(400)
  })

  it('returns 400 for an untrusted redirect_uri', async () => {
    const res = await request(testServer.baseUrl)
      .get('/oauth/authorize')
      .query({
        response_type: 'code',
        redirect_uri: 'https://evil.example.com/steal',
        code_challenge: TEST_CODE_CHALLENGE,
        code_challenge_method: 'S256',
      })

    expect(res.status).toBe(400)
  })
})

describe('POST /oauth/authorize', () => {
  it('redirects with authorization code and state when an apiKey is provided (no apiUser needed)', async () => {
    const res = await request(testServer.baseUrl)
      .post('/oauth/authorize')
      .type('form')
      .send({
        client_id: 'https://claude.ai',
        redirect_uri: LOCALHOST_REDIRECT,
        state: 'my-state-xyz',
        code_challenge: TEST_CODE_CHALLENGE,
        code_challenge_method: 'S256',
        response_type: 'code',
        apiKey: 'pk_test_valid_api_key_1234567890',
      })

    expect(res.status).toBe(302)
    const location = res.headers['location'] as string
    expect(location).toBeDefined()
    expect(location).toContain('code=')
    expect(location).toContain('state=my-state-xyz')
    expect(location).toContain(LOCALHOST_REDIRECT)
  })

  it('ignores a legacy apiUser form field and still issues a code', async () => {
    const res = await request(testServer.baseUrl)
      .post('/oauth/authorize')
      .type('form')
      .send({
        redirect_uri: LOCALHOST_REDIRECT,
        state: 'legacy-state',
        code_challenge: TEST_CODE_CHALLENGE,
        code_challenge_method: 'S256',
        response_type: 'code',
        apiUser: 'legacy-user@example.com',
        apiKey: 'pk_test_valid_api_key_1234567890',
      })

    expect(res.status).toBe(302)
    expect(res.headers['location']).toContain('code=')
  })

  it('re-renders form with error when apiKey is empty', async () => {
    const res = await request(testServer.baseUrl)
      .post('/oauth/authorize')
      .type('form')
      .send({
        redirect_uri: LOCALHOST_REDIRECT,
        state: 'state',
        code_challenge: TEST_CODE_CHALLENGE,
        code_challenge_method: 'S256',
        response_type: 'code',
        apiKey: '',
      })

    expect(res.status).toBe(200)
    expect(res.text).toContain('required')
  })

  it('returns 400 for an untrusted redirect_uri', async () => {
    const res = await request(testServer.baseUrl)
      .post('/oauth/authorize')
      .type('form')
      .send({
        redirect_uri: 'https://evil.example.com/steal',
        code_challenge: TEST_CODE_CHALLENGE,
        code_challenge_method: 'S256',
        response_type: 'code',
        apiKey: 'pk_test_valid_api_key_1234567890',
      })

    expect(res.status).toBe(400)
  })
})

// ─── RFC 9207 iss and the ChatGPT and Cursor callbacks ────────────────────────

const CHATGPT_REDIRECT = 'https://chatgpt.com/connector_platform_oauth_redirect'
const CHATGPT_CONNECTOR_REDIRECT = 'https://chatgpt.com/connector/oauth/KN_DKHFAYhYX'
const CURSOR_REDIRECT = 'https://www.cursor.com/agents/mcp/oauth/callback'
const PERPLEXITY_REDIRECT = 'https://www.perplexity.ai/rest/connections/oauth_callback'
const PERPLEXITY_ENTERPRISE_REDIRECT = 'https://enterprise.perplexity.ai/rest/connections/oauth_callback'
const PERPLEXITY_TESTING_REDIRECT = 'https://testing.perplexity.ai/rest/connections/oauth_callback'
const GEMINI_REDIRECT = 'https://vertexaisearch.cloud.google.com/oauth-redirect'
const CLAUDE_DESKTOP_REDIRECT = 'claude://claude.ai/mcp-auth-callback/sdk'
const LOAD_BALANCER_HEADERS = { Host: 'mcp.paubox.com', 'X-Forwarded-Proto': 'https' }

async function metadataIssuer(headers: Record<string, string> = {}): Promise<string> {
  const res = await request(testServer.baseUrl)
    .get('/.well-known/oauth-authorization-server')
    .set(headers)
  return JSON.parse(res.text).issuer
}

function approve(redirectUri: string, headers: Record<string, string> = {}) {
  return request(testServer.baseUrl)
    .post('/oauth/authorize')
    .set(headers)
    .type('form')
    .send({
      redirect_uri: redirectUri,
      state: 'iss-state',
      code_challenge: TEST_CODE_CHALLENGE,
      code_challenge_method: 'S256',
      response_type: 'code',
      apiKey: 'pk_test_valid_api_key_1234567890',
    })
}

describe('/oauth/authorize — RFC 9207 iss parameter', () => {
  it('adds iss, equal to the metadata issuer, to the code redirect', async () => {
    const res = await approve(LOCALHOST_REDIRECT)

    expect(res.status).toBe(302)
    const callback = new URL(res.headers['location'] as string)
    expect(callback.searchParams.get('code')).toEqual(expect.any(String))
    expect(callback.searchParams.get('iss')).toBe(await metadataIssuer())
  })

  it('uses the public origin for iss behind a load balancer, matching the metadata issuer', async () => {
    const res = await approve(LOCALHOST_REDIRECT, LOAD_BALANCER_HEADERS)

    const callback = new URL(res.headers['location'] as string)
    expect(callback.searchParams.get('iss')).toBe('https://mcp.paubox.com')
    expect(await metadataIssuer(LOAD_BALANCER_HEADERS)).toBe('https://mcp.paubox.com')
  })

  it('adds iss to the access_denied redirect the Cancel button sends', async () => {
    const res = await request(testServer.baseUrl)
      .get('/oauth/authorize')
      .set(LOAD_BALANCER_HEADERS)
      .query({
        response_type: 'code',
        redirect_uri: LOCALHOST_REDIRECT,
        state: 'cancel-state',
        code_challenge: TEST_CODE_CHALLENGE,
        code_challenge_method: 'S256',
      })

    expect(res.status).toBe(200)
    const target = cancelTarget(res.text)
    expect(`${target.origin}${target.pathname}`).toBe(LOCALHOST_REDIRECT)
    expect(target.searchParams.get('error')).toBe('access_denied')
    expect(target.searchParams.get('state')).toBe('cancel-state')
    expect(target.searchParams.get('iss')).toBe(await metadataIssuer(LOAD_BALANCER_HEADERS))
  })

  it('keeps iss on Cancel after the form re-renders for a missing key', async () => {
    const res = await request(testServer.baseUrl)
      .post('/oauth/authorize')
      .set(LOAD_BALANCER_HEADERS)
      .type('form')
      .send({
        redirect_uri: LOCALHOST_REDIRECT,
        state: 'retry-state',
        code_challenge: TEST_CODE_CHALLENGE,
        code_challenge_method: 'S256',
        response_type: 'code',
        apiKey: '',
      })

    expect(res.status).toBe(200)
    expect(res.text).toContain('API Key is required.')
    expect(cancelTarget(res.text).searchParams.get('iss')).toBe(await metadataIssuer(LOAD_BALANCER_HEADERS))
  })
})

describe('/oauth/authorize — ChatGPT, Cursor and Claude desktop callbacks', () => {
  it.each([
    ['ChatGPT', CHATGPT_REDIRECT],
    ['Cursor', CURSOR_REDIRECT],
    ['Claude Code in the desktop app', CLAUDE_DESKTOP_REDIRECT],
  ])('renders the form for %s\'s fixed callback', async (_client: string, redirectUri: string) => {
    const res = await request(testServer.baseUrl)
      .get('/oauth/authorize')
      .query({
        response_type: 'code',
        redirect_uri: redirectUri,
        code_challenge: TEST_CODE_CHALLENGE,
        code_challenge_method: 'S256',
      })

    expect(res.status).toBe(200)
    expect(res.text).toContain('Configure Paubox')
  })

  it.each([
    ['ChatGPT', CHATGPT_REDIRECT],
    ['ChatGPT\'s per-connector callback', CHATGPT_CONNECTOR_REDIRECT],
    ['Cursor', CURSOR_REDIRECT],
    ['Perplexity', PERPLEXITY_REDIRECT],
    ['Perplexity Enterprise', PERPLEXITY_ENTERPRISE_REDIRECT],
    ['Perplexity\'s testing environment', PERPLEXITY_TESTING_REDIRECT],
    ['Gemini Enterprise', GEMINI_REDIRECT],
    ['Claude Code in the desktop app', CLAUDE_DESKTOP_REDIRECT],
  ])('sends the code and iss to %s, and the code redeems for a token there', async (_client: string, redirectUri: string) => {
    const res = await approve(redirectUri)

    // An https callback gets a 302; the claude:// app link gets a page that opens it.
    const appLink = redirectUri.startsWith('claude:')
    expect(res.status).toBe(appLink ? 200 : 302)
    const callback = new URL(
      appLink
        ? JSON.parse(/window\.location\.href = (.+?)<\/script>/.exec(res.text)![1])
        : (res.headers['location'] as string),
    )
    // origin is "null" for a custom scheme such as claude://
    expect(`${callback.protocol}//${callback.host}${callback.pathname}`).toBe(redirectUri)
    expect(callback.searchParams.get('iss')).toBe(await metadataIssuer())

    const token = await request(testServer.baseUrl)
      .post('/oauth/token')
      .type('form')
      .send({
        grant_type: 'authorization_code',
        code: callback.searchParams.get('code'),
        code_verifier: TEST_CODE_VERIFIER,
        redirect_uri: redirectUri,
      })
    expect(token.status).toBe(200)
  })

  it('redeems a code from a client that sends a static client ID and secret by HTTP Basic auth, as Gemini Enterprise does', async () => {
    const code = new URL((await approve(GEMINI_REDIRECT)).headers['location'] as string).searchParams.get('code')
    const exchange = await request(testServer.baseUrl)
      .post('/oauth/token')
      .type('form')
      .set('Authorization', `Basic ${Buffer.from('gemini-client-id:gemini-client-secret').toString('base64')}`)
      .send({ grant_type: 'authorization_code', code, code_verifier: TEST_CODE_VERIFIER, redirect_uri: GEMINI_REDIRECT })

    expect(exchange.status).toBe(200)
    expect(JSON.parse(exchange.text).refresh_token).toEqual(expect.any(String))
  })

  it.each([
    [CHATGPT_REDIRECT, 'chatgpt'],
    [CHATGPT_CONNECTOR_REDIRECT, 'chatgpt'],
    [CLAUDE_REDIRECT, 'claude'],
    [GEMINI_REDIRECT, 'gemini'],
    [LOCALHOST_REDIRECT, undefined],
  ])('tags tokens issued to %s with client %s, and a refresh keeps it', async (redirectUri: string, client: string | undefined) => {
    const code = new URL((await approve(redirectUri)).headers['location'] as string).searchParams.get('code')
    const exchange = await request(testServer.baseUrl)
      .post('/oauth/token')
      .type('form')
      .send({ grant_type: 'authorization_code', code, code_verifier: TEST_CODE_VERIFIER, redirect_uri: redirectUri })
    const tokens = JSON.parse(exchange.text)
    expect((await verifyAccessToken(tokens.access_token)).client).toBe(client)

    const refresh = await request(testServer.baseUrl)
      .post('/oauth/token')
      .type('form')
      .send({ grant_type: 'refresh_token', refresh_token: tokens.refresh_token })
    expect(refresh.status).toBe(200)
    expect((await verifyAccessToken(JSON.parse(refresh.text).access_token)).client).toBe(client)
  })

  it.each([
    ['an extra path segment', `${CHATGPT_REDIRECT}/extra`],
    ['a per-connector callback with no id', 'https://chatgpt.com/connector/oauth/'],
    ['a per-connector callback with an id over 64 characters', `https://chatgpt.com/connector/oauth/${'a'.repeat(65)}`],
    ['a per-connector callback with an extra path segment', `${CHATGPT_CONNECTOR_REDIRECT}/extra`],
    ['a per-connector callback with a query string', `${CHATGPT_CONNECTOR_REDIRECT}?next=https://evil.example.com`],
    ['a per-connector callback with an encoded slash', 'https://chatgpt.com/connector/oauth/a%2F..%2F..%2Fevil'],
    ['a per-connector callback with dot segments', 'https://chatgpt.com/connector/oauth/../../evil'],
    ['a per-connector callback over plain http', 'http://chatgpt.com/connector/oauth/KN_DKHFAYhYX'],
    ['a per-connector callback on a subdomain', 'https://evil.chatgpt.com/connector/oauth/KN_DKHFAYhYX'],
    ['a per-connector callback on a look-alike host', 'https://chatgpt.com.evil.example.com/connector/oauth/KN_DKHFAYhYX'],
    ['a per-connector callback with a port', 'https://chatgpt.com:8443/connector/oauth/KN_DKHFAYhYX'],
    ['a per-connector callback with user info', 'https://evil@chatgpt.com/connector/oauth/KN_DKHFAYhYX'],
    ['user info that names chatgpt.com in front of another host', 'https://chatgpt.com@evil.example.com/connector/oauth/KN_DKHFAYhYX'],
    ['a per-connector callback inside another URL\'s fragment', 'https://evil.example.com/#https://chatgpt.com/connector/oauth/KN_DKHFAYhYX'],
    ['a per-connector callback on a second line', 'https://evil.example.com/x\nhttps://chatgpt.com/connector/oauth/KN_DKHFAYhYX'],
    ['a host that is chatgpt.com without its dot', 'https://chatgptxcom/connector/oauth/KN_DKHFAYhYX'],
    ['a query string', `${CHATGPT_REDIRECT}?next=https://evil.example.com`],
    ['plain http', 'http://chatgpt.com/connector_platform_oauth_redirect'],
    ['a look-alike host', 'https://chatgpt.com.evil.example.com/connector_platform_oauth_redirect'],
    ['Cursor\'s path on a look-alike host', 'https://www.cursor.com.evil.example.com/agents/mcp/oauth/callback'],
    ['Cursor\'s callback with an extra path segment', `${CURSOR_REDIRECT}/extra`],
    ['Perplexity\'s path on another subdomain', 'https://evil.perplexity.ai/rest/connections/oauth_callback'],
    ['Perplexity\'s path on another .com subdomain', 'https://evil.perplexity.com/rest/connections/oauth_callback'],
    ['Gemini\'s path on another Google Cloud host', 'https://evil.cloud.google.com/oauth-redirect'],
    ['Gemini\'s callback with an extra path segment', `${GEMINI_REDIRECT}/extra`],
    ['the claude:// scheme on another host', 'claude://evil.example.com/mcp-auth-callback/sdk'],
    ['the Claude desktop callback with an extra path segment', `${CLAUDE_DESKTOP_REDIRECT}/extra`],
  ])('rejects a client callback with %s', async (_label: string, redirectUri: string) => {
    const res = await approve(redirectUri)

    expect(res.status).toBe(400)
    expect(res.text).toBe('invalid_redirect_uri')
  })
})

// ─── /oauth/token ─────────────────────────────────────────────────────────────

describe('POST /oauth/token', () => {
  async function getCode(apiKey: string): Promise<string> {
    const res = await request(testServer.baseUrl)
      .post('/oauth/authorize')
      .type('form')
      .send({
        redirect_uri: LOCALHOST_REDIRECT,
        state: 'state',
        code_challenge: TEST_CODE_CHALLENGE,
        code_challenge_method: 'S256',
        response_type: 'code',
        apiKey,
      })
    const location = res.headers['location'] as string
    return new URL(location).searchParams.get('code')!
  }

  it('issues an access token encoding only the apiKey', async () => {
    const code = await getCode('pk_test_valid_key_1234567890')

    const res = await request(testServer.baseUrl)
      .post('/oauth/token')
      .type('form')
      .send({
        grant_type: 'authorization_code',
        code,
        code_verifier: TEST_CODE_VERIFIER,
        redirect_uri: LOCALHOST_REDIRECT,
      })

    expect(res.status).toBe(200)
    const body = JSON.parse(res.text)
    expect(body.access_token).toBeDefined()
    expect(body.token_type).toBe('bearer')
    expect(body.expires_in).toBe(ACCESS_TOKEN_TTL_SECONDS)
    expect(body.refresh_token).toEqual(expect.any(String))
    expect(body.refresh_token.length).toBeGreaterThan(20)

    const payload = await verifyAccessToken(body.access_token)
    expect(payload.apiKey).toBe('pk_test_valid_key_1234567890')
    // No apiUser claim is minted anymore.
    expect((payload as unknown as Record<string, unknown>).apiUser).toBeUndefined()
  })

  it('rejects unsupported grant_type', async () => {
    const res = await request(testServer.baseUrl)
      .post('/oauth/token')
      .type('form')
      .send({
        grant_type: 'client_credentials',
        code: 'any',
        code_verifier: TEST_CODE_VERIFIER,
        redirect_uri: LOCALHOST_REDIRECT,
      })

    expect(res.status).toBe(400)
    expect(JSON.parse(res.text).error).toBe('unsupported_grant_type')
  })

  it('rejects an invalid authorization code', async () => {
    const res = await request(testServer.baseUrl)
      .post('/oauth/token')
      .type('form')
      .send({
        grant_type: 'authorization_code',
        code: 'not.a.valid.jwt',
        code_verifier: TEST_CODE_VERIFIER,
        redirect_uri: LOCALHOST_REDIRECT,
      })

    expect(res.status).toBe(401)
    expect(JSON.parse(res.text).error).toBe('invalid_grant')
  })

  it('rejects a wrong code_verifier (PKCE mismatch)', async () => {
    const code = await getCode('pk_test_valid_key_1234567890')

    const res = await request(testServer.baseUrl)
      .post('/oauth/token')
      .type('form')
      .send({
        grant_type: 'authorization_code',
        code,
        code_verifier: 'wrong-verifier-does-not-match-challenge',
        redirect_uri: LOCALHOST_REDIRECT,
      })

    expect(res.status).toBe(401)
    expect(JSON.parse(res.text).error).toBe('invalid_grant')
  })

  it('rejects a redirect_uri that does not match the one in the auth code', async () => {
    const code = await getCode('pk_test_valid_key_1234567890')

    const res = await request(testServer.baseUrl)
      .post('/oauth/token')
      .type('form')
      .send({
        grant_type: 'authorization_code',
        code,
        code_verifier: TEST_CODE_VERIFIER,
        redirect_uri: 'http://localhost:8888/different',
      })

    expect(res.status).toBe(401)
    expect(JSON.parse(res.text).error).toBe('invalid_grant')
  })

  it('rejects missing code_verifier', async () => {
    const code = await getCode('pk_test_valid_key_1234567890')

    const res = await request(testServer.baseUrl)
      .post('/oauth/token')
      .type('form')
      .send({
        grant_type: 'authorization_code',
        code,
        redirect_uri: LOCALHOST_REDIRECT,
        // code_verifier omitted
      })

    expect(res.status).toBe(400)
    expect(JSON.parse(res.text).error).toBe('invalid_request')
  })

  it('rejects an authorization code that has already been redeemed (single-use)', async () => {
    const code = await getCode('pk_test_replay_key_1234567890')

    const first = await request(testServer.baseUrl)
      .post('/oauth/token')
      .type('form')
      .send({
        grant_type: 'authorization_code',
        code,
        code_verifier: TEST_CODE_VERIFIER,
        redirect_uri: LOCALHOST_REDIRECT,
      })

    expect(first.status).toBe(200)

    const second = await request(testServer.baseUrl)
      .post('/oauth/token')
      .type('form')
      .send({
        grant_type: 'authorization_code',
        code,
        code_verifier: TEST_CODE_VERIFIER,
        redirect_uri: LOCALHOST_REDIRECT,
      })

    expect(second.status).toBe(401)
    expect(JSON.parse(second.text).error).toBe('invalid_grant')
    expect(JSON.parse(second.text).error_description).toMatch(/already been used/i)
  })

  it('sets Cache-Control: no-store and Pragma: no-cache on success responses', async () => {
    const code = await getCode('pk_test_cache_key_1234567890')

    const res = await request(testServer.baseUrl)
      .post('/oauth/token')
      .type('form')
      .send({
        grant_type: 'authorization_code',
        code,
        code_verifier: TEST_CODE_VERIFIER,
        redirect_uri: LOCALHOST_REDIRECT,
      })

    expect(res.status).toBe(200)
    expect(res.headers['cache-control']).toBe('no-store')
    expect(res.headers['pragma']).toBe('no-cache')
  })

  it('sets Cache-Control: no-store and Pragma: no-cache on error responses', async () => {
    const res = await request(testServer.baseUrl)
      .post('/oauth/token')
      .type('form')
      .send({
        grant_type: 'authorization_code',
        code: 'not.a.valid.jwt',
        code_verifier: TEST_CODE_VERIFIER,
        redirect_uri: LOCALHOST_REDIRECT,
      })

    expect(res.status).toBe(401)
    expect(res.headers['cache-control']).toBe('no-store')
    expect(res.headers['pragma']).toBe('no-cache')
  })
})

// ─── XSS protection in /oauth/authorize ───────────────────────────────────────

describe('GET /oauth/authorize — XSS protection', () => {
  it('escapes `</script>` in reflected `state` so it cannot break out of the inline script', async () => {
    const malicious = `</script><script>window.__pwned=1</script>`

    const res = await request(testServer.baseUrl)
      .get('/oauth/authorize')
      .query({
        response_type: 'code',
        redirect_uri: LOCALHOST_REDIRECT,
        state: malicious,
        code_challenge: TEST_CODE_CHALLENGE,
        code_challenge_method: 'S256',
      })

    expect(res.status).toBe(200)
    // Literal `</script>` must not appear inside the rendered <script> block
    // before its legitimate closing tag — if it did, a real browser would
    // terminate the first <script> early and parse the attacker payload as
    // new HTML.
    const firstScriptOpen = res.text.indexOf('<script>')
    const firstScriptClose = res.text.indexOf('</script>', firstScriptOpen)
    const innerScript = res.text.slice(firstScriptOpen + '<script>'.length, firstScriptClose)
    expect(innerScript).not.toContain('</script>')
    // The escaped form should appear instead (only `<` is encoded — `>` is
    // unaffected, since the `</script>` breakout depends solely on `<`).
    expect(innerScript).toContain('\\u003C/script>')
  })
})

// ─── MCP route — Bearer token path ────────────────────────────────────────────

describe('MCP route — Bearer token credential resolution', () => {
  it('uses the apiKey from a Bearer access token when no x-paubox headers are set', async () => {
    const bearerKey = 'brk_test_bearer_key_1234567890'
    const accessToken = await signAccessToken({ apiKey: bearerKey })

    const res = await request(testServer.baseUrl)
      .post('/mcp')
      .set('Content-Type', 'application/json')
      .set('Accept', 'application/json, text/event-stream')
      .set('Authorization', `Bearer ${accessToken}`)
      .send({
        jsonrpc: '2.0', id: 1,
        method: 'tools/call',
        params: { name: 'validate_credentials', arguments: {} },
      })

    expect(res.status).toBe(200)
    const match = res.text.match(/data: (.+)/)
    expect(match).toBeTruthy()
    if (match) {
      const data = JSON.parse(match[1])
      expect(data.result.content[0].text).toContain('✅ Credentials validated successfully')
      expect(data.result.content[0].text).toContain(masked(bearerKey))
    }
  })

  it('x-paubox-api-key header takes priority over a Bearer token (legacy x-paubox-api-user is ignored)', async () => {
    const bearerKey = 'brk_test_bearer_key_1234567890'
    const headerKey = 'hdr_test_header_key_0987654321'
    const accessToken = await signAccessToken({ apiKey: bearerKey })

    const res = await request(testServer.baseUrl)
      .post('/mcp')
      .set('Content-Type', 'application/json')
      .set('Accept', 'application/json, text/event-stream')
      .set('Authorization', `Bearer ${accessToken}`)
      .set('x-paubox-api-key', headerKey)
      // Legacy clients may still send this header — it must be ignored,
      // never required, never an error.
      .set('x-paubox-api-user', 'legacy-header-user@example.com')
      .send({
        jsonrpc: '2.0', id: 2,
        method: 'tools/call',
        params: { name: 'validate_credentials', arguments: {} },
      })

    expect(res.status).toBe(200)
    const match = res.text.match(/data: (.+)/)
    expect(match).toBeTruthy()
    if (match) {
      const data = JSON.parse(match[1])
      expect(data.result.content[0].text).toContain(masked(headerKey))
      expect(data.result.content[0].text).not.toContain(masked(bearerKey))
    }
  })

  it('returns 401 with resource_metadata WWW-Authenticate when no auth is provided (RFC 9728)', async () => {
    // Temporarily clear env-var fallback so the unauthenticated path triggers.
    const savedKey = process.env.PAUBOX_API_KEY
    delete process.env.PAUBOX_API_KEY

    try {
      const res = await request(testServer.baseUrl)
        .post('/mcp')
        .set('Content-Type', 'application/json')
        .set('Accept', 'application/json, text/event-stream')
        .send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '1' } } })

      expect(res.status).toBe(401)
      expect(res.headers['www-authenticate']).toBe(
        `Bearer realm="Paubox MCP", resource_metadata="${testServer.baseUrl}/.well-known/oauth-protected-resource"`
      )
    } finally {
      process.env.PAUBOX_API_KEY = savedKey
    }
  })

  it('advertises the public origin in resource_metadata behind a load balancer, not the instance hostname', async () => {
    const savedKey = process.env.PAUBOX_API_KEY
    delete process.env.PAUBOX_API_KEY

    try {
      const res = await request(testServer.baseUrl)
        .post('/mcp')
        .set('Host', 'mcp.paubox.com')
        .set('X-Forwarded-Proto', 'https')
        .set('Content-Type', 'application/json')
        .set('Accept', 'application/json, text/event-stream')
        .send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '1' } } })

      expect(res.status).toBe(401)
      expect(res.headers['www-authenticate']).toBe(
        'Bearer realm="Paubox MCP", resource_metadata="https://mcp.paubox.com/.well-known/oauth-protected-resource"'
      )
    } finally {
      process.env.PAUBOX_API_KEY = savedKey
    }
  })

  it('returns 401 with WWW-Authenticate for an invalid Bearer token (RFC 6750 §3.1)', async () => {
    const res = await request(testServer.baseUrl)
      .post('/mcp')
      .set('Content-Type', 'application/json')
      .set('Accept', 'application/json, text/event-stream')
      .set('Authorization', 'Bearer not.a.valid.token')
      .send({
        jsonrpc: '2.0', id: 3,
        method: 'tools/call',
        params: { name: 'validate_credentials', arguments: {} },
      })

    expect(res.status).toBe(401)
    expect(res.headers['www-authenticate']).toMatch(/Bearer error="invalid_token"/)
  })

  it('accepts a lowercase `bearer` scheme (RFC 7235 §2.1 case-insensitive match)', async () => {
    const lowercaseKey = 'lcb_test_lowercase_bearer_1234567890'
    const accessToken = await signAccessToken({ apiKey: lowercaseKey })

    const res = await request(testServer.baseUrl)
      .post('/mcp')
      .set('Content-Type', 'application/json')
      .set('Accept', 'application/json, text/event-stream')
      .set('Authorization', `bearer ${accessToken}`)
      .send({
        jsonrpc: '2.0', id: 99,
        method: 'tools/call',
        params: { name: 'validate_credentials', arguments: {} },
      })

    expect(res.status).toBe(200)
    const match = res.text.match(/data: (.+)/)
    expect(match).toBeTruthy()
    if (match) {
      const data = JSON.parse(match[1])
      expect(data.result.content[0].text).toContain(masked(lowercaseKey))
    }
  })
})

// ─── Refresh-token grant ──────────────────────────────────────────────────────

describe('POST /oauth/token — refresh_token grant', () => {
  async function getInitialTokens(apiKey: string) {
    const authRes = await request(testServer.baseUrl)
      .post('/oauth/authorize')
      .type('form')
      .send({
        redirect_uri: LOCALHOST_REDIRECT,
        state: 'state',
        code_challenge: TEST_CODE_CHALLENGE,
        code_challenge_method: 'S256',
        response_type: 'code',
        apiKey,
      })
    const code = new URL(authRes.headers['location'] as string).searchParams.get('code')!

    const tokenRes = await request(testServer.baseUrl)
      .post('/oauth/token')
      .type('form')
      .send({
        grant_type: 'authorization_code',
        code,
        code_verifier: TEST_CODE_VERIFIER,
        redirect_uri: LOCALHOST_REDIRECT,
      })
    return JSON.parse(tokenRes.text) as {
      access_token: string
      refresh_token: string
      expires_in: number
    }
  }

  it('exchanges a refresh_token for a new access_token and rotated refresh_token', async () => {
    const initial = await getInitialTokens('pk_test_rt_1234567890')

    const res = await request(testServer.baseUrl)
      .post('/oauth/token')
      .type('form')
      .send({
        grant_type: 'refresh_token',
        refresh_token: initial.refresh_token,
      })

    expect(res.status).toBe(200)
    const body = JSON.parse(res.text)
    expect(body.access_token).toEqual(expect.any(String))
    expect(body.access_token).not.toBe(initial.access_token)
    expect(body.refresh_token).toEqual(expect.any(String))
    expect(body.refresh_token).not.toBe(initial.refresh_token)
    expect(body.expires_in).toBe(ACCESS_TOKEN_TTL_SECONDS)

    const payload = await verifyAccessToken(body.access_token)
    expect(payload.apiKey).toBe('pk_test_rt_1234567890')
  })

  it('stateless JWE refresh tokens are reusable until expiry (trade-off for multi-instance)', async () => {
    // JWE refresh tokens are stateless — there is no shared revocation store,
    // so the same token can be exchanged multiple times. Each exchange still
    // issues a fresh access + refresh token pair. The trade-off is acceptable
    // because (a) tokens are encrypted, (b) they expire in 30 days, and (c)
    // users can revoke access by rotating their Paubox API key.
    const initial = await getInitialTokens('pk_test_rt_replay_1234567890')

    const first = await request(testServer.baseUrl)
      .post('/oauth/token')
      .type('form')
      .send({ grant_type: 'refresh_token', refresh_token: initial.refresh_token })
    expect(first.status).toBe(200)
    const firstBody = JSON.parse(first.text)
    expect(firstBody.access_token).toBeTruthy()
    expect(firstBody.refresh_token).not.toBe(initial.refresh_token)

    // Original token still works — stateless JWE has no usage tracking.
    const second = await request(testServer.baseUrl)
      .post('/oauth/token')
      .type('form')
      .send({ grant_type: 'refresh_token', refresh_token: initial.refresh_token })
    expect(second.status).toBe(200)
  })

  it('rejects an unknown refresh_token', async () => {
    const res = await request(testServer.baseUrl)
      .post('/oauth/token')
      .type('form')
      .send({ grant_type: 'refresh_token', refresh_token: 'not-a-real-token' })

    expect(res.status).toBe(401)
    expect(JSON.parse(res.text).error).toBe('invalid_grant')
  })

  it('rejects refresh_token grant without a refresh_token parameter', async () => {
    const res = await request(testServer.baseUrl)
      .post('/oauth/token')
      .type('form')
      .send({ grant_type: 'refresh_token' })

    expect(res.status).toBe(400)
    expect(JSON.parse(res.text).error).toBe('invalid_request')
  })
})

// ─── Access-token expiry ──────────────────────────────────────────────────────

describe('signAccessToken', () => {
  it('sets a finite exp claim (1h)', async () => {
    const token = await signAccessToken({ apiKey: 'k' })
    // Token is a JWE — decrypt with the same scheme `getEncryptionKey`
    // uses so the test reads `exp`/`iat` without relying on JWS layout.
    const { payload } = await jwtDecrypt(token, encryptionKey(), {
      keyManagementAlgorithms: ['dir'],
      contentEncryptionAlgorithms: ['A256GCM'],
    })
    expect(payload.exp).toEqual(expect.any(Number))
    expect(payload.iat).toEqual(expect.any(Number))
    expect((payload.exp as number) - (payload.iat as number)).toBe(ACCESS_TOKEN_TTL_SECONDS)
  })
})

// ─── Token-payload confidentiality (JWE) ──────────────────────────────────────

describe('signAuthCode — payload confidentiality', () => {
  it('produces an opaque token; apiKey is not base64-decodable from any segment', async () => {
    const secretKey = 'pk_super_secret_must_not_leak_1234567890'
    const token = await signAuthCode({
      apiKey: secretKey,
      codeChallenge: TEST_CODE_CHALLENGE,
      redirectUri: LOCALHOST_REDIRECT,
    })

    // JWE compact serialization: header.encrypted_key.iv.ciphertext.tag
    expect(token.split('.')).toHaveLength(5)

    for (const segment of token.split('.')) {
      if (!segment) continue
      const decoded = Buffer.from(segment, 'base64url').toString('binary')
      expect(decoded).not.toContain(secretKey)
    }
  })
})

describe('signAccessToken — payload confidentiality', () => {
  it('produces an opaque token; apiKey is not base64-decodable from any segment', async () => {
    const secretKey = 'pk_super_secret_must_not_leak_in_access_token'
    const token = await signAccessToken({ apiKey: secretKey })

    expect(token.split('.')).toHaveLength(5)

    for (const segment of token.split('.')) {
      if (!segment) continue
      const decoded = Buffer.from(segment, 'base64url').toString('binary')
      expect(decoded).not.toContain(secretKey)
    }
  })
})

// ─── Anti-clickjacking on /oauth/authorize ────────────────────────────────────

describe('GET /oauth/authorize — anti-clickjacking headers', () => {
  it('sets X-Frame-Options: DENY and CSP frame-ancestors none', async () => {
    const res = await request(testServer.baseUrl)
      .get('/oauth/authorize')
      .query({
        response_type: 'code',
        redirect_uri: LOCALHOST_REDIRECT,
        code_challenge: TEST_CODE_CHALLENGE,
        code_challenge_method: 'S256',
      })

    expect(res.status).toBe(200)
    expect(res.headers['x-frame-options']).toBe('DENY')
    expect(res.headers['content-security-policy']).toContain("frame-ancestors 'none'")
  })
})

// ─── Malformed POST body to /oauth/authorize ──────────────────────────────────

describe('POST /oauth/authorize — robustness', () => {
  it('returns 400 when the body cannot be parsed as form data', async () => {
    const res = await request(testServer.baseUrl)
      .post('/oauth/authorize')
      .set('Content-Type', 'application/json')
      .send('{"not":"form-encoded"}')

    expect(res.status).toBe(400)
  })
})
