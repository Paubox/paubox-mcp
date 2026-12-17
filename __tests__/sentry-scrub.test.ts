// Unit tests for lib/sentry-scrub.ts, the hooks every Sentry.init spreads.

import type { Breadcrumb, Event, Log } from '@sentry/nextjs'
import { SENTRY_SCRUB, scrubEvent } from '../lib/sentry-scrub'

const SECRET = 'pk_live_do_not_send_0123456789'
const SECRET_HEADERS = ['AuthoriZation', 'X-Paubox-API-Key', 'x-PAUBOX-api-user', 'COOKIE', 'Set-Cookie']
const SECRET_PARAMS = ['code', 'state', 'code_verifier', 'token', 'refresh_token']

const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value))

describe('scrubEvent: request headers and cookies', () => {
  it.each(SECRET_HEADERS)('drops the %s header', (name) => {
    const event = scrubEvent<Event>({
      request: { headers: { [name]: SECRET, 'User-Agent': 'claude', 'x-request-id': 'r1' } },
    })
    expect(event.request?.headers).toEqual({ 'User-Agent': 'claude', 'x-request-id': 'r1' })
  })

  it('drops request.cookies', () => {
    const event = scrubEvent<Event>({
      request: { method: 'GET', cookies: { '__Host-paubox-mcp-sign-in': SECRET } },
    })
    expect(event.request).toEqual({ method: 'GET' })
  })

  it('drops the request body, which carries tool arguments and token requests', () => {
    const event = scrubEvent<Event>({
      request: { method: 'POST', data: { grant_type: 'refresh_token', refresh_token: SECRET } },
    })
    expect(event.request).toEqual({ method: 'POST' })
  })
})

describe('scrubEvent: query parameters', () => {
  it.each(SECRET_PARAMS)('filters %s in a query_string string', (param) => {
    const event = scrubEvent<Event>({ request: { query_string: `${param}=${SECRET}&page=2` } })
    expect(event.request?.query_string).toBe(`${param}=[Filtered]&page=2`)
  })

  it.each(SECRET_PARAMS)('filters %s in a query_string object', (param) => {
    const event = scrubEvent<Event>({ request: { query_string: { [param]: SECRET, page: '2' } } })
    expect(event.request?.query_string).toEqual({ [param]: '[Filtered]', page: '2' })
  })

  it.each(SECRET_PARAMS)('filters %s in query_string pairs', (param) => {
    const event = scrubEvent<Event>({ request: { query_string: [[param, SECRET], ['page', '2']] } })
    expect(event.request?.query_string).toEqual([[param, '[Filtered]'], ['page', '2']])
  })

  it.each(SECRET_PARAMS)('filters %s in the request URL', (param) => {
    const event = scrubEvent<Event>({
      request: { url: `https://mcp.paubox.com/oauth/callback?${param}=${SECRET}&iss=x#top` },
    })
    expect(event.request?.url).toBe(`https://mcp.paubox.com/oauth/callback?${param}=[Filtered]&iss=x#top`)
  })

  it('filters a parameter whose name is in another case', () => {
    const event = scrubEvent<Event>({ request: { query_string: { Code: SECRET } } })
    expect(event.request?.query_string).toEqual({ Code: '[Filtered]' })
  })
})

describe('scrubEvent: transactions and contexts', () => {
  it('filters URLs and drops secret header attributes in span and trace data', () => {
    const event = scrubEvent<Event>({
      type: 'transaction',
      contexts: {
        trace: {
          trace_id: 't',
          span_id: 's',
          data: {
            'http.target': `/oauth/callback?code=${SECRET}&state=${SECRET}`,
            'http.request.header.x_paubox_api_key': SECRET,
            'http.request.header.cookie.__host-paubox-mcp-sign-in': SECRET,
            'http.request.header.user_agent': 'claude',
          },
        },
        nextjs: { request_path: `/oauth/callback?code=${SECRET}` },
      },
      spans: [{
        span_id: 'c', trace_id: 't', start_timestamp: 0,
        data: { 'url.full': `https://iam.paubox.net/redeem?token=${SECRET}`, 'http.response.header.set_cookie': SECRET },
      }],
    })
    expect(event.contexts?.trace?.data).toEqual({
      'http.target': '/oauth/callback?code=[Filtered]&state=[Filtered]',
      'http.request.header.user_agent': 'claude',
    })
    expect(event.contexts?.nextjs).toEqual({ request_path: '/oauth/callback?code=[Filtered]' })
    expect(event.spans?.[0].data).toEqual({ 'url.full': 'https://iam.paubox.net/redeem?token=[Filtered]' })
  })
})

describe('outgoing requests: only the scheme and host of the URL', () => {
  // A contact's email in the path, search text in the query.
  const CONTACT = 'patient.zero%40example.org'
  const SEARCH = 'search=Zero%20Patient'
  const PATH = `/v1/email/contacts/${CONTACT}`
  const CONTACT_URL = `https://api.paubox.com${PATH}`
  type Span = NonNullable<Event['spans']>[number]
  const span = (fields: Partial<Span>): Span => ({ span_id: 'c', trace_id: 't', start_timestamp: 0, data: {}, ...fields })
  const leaks = (value: unknown) => /patient|zero/i.test(JSON.stringify(value))

  it('scrubs a fetch span (native Node fetch instrumentation)', () => {
    const event = scrubEvent<Event>({
      type: 'transaction',
      spans: [span({
        op: 'http.client',
        description: `GET ${CONTACT_URL}`,
        data: {
          'sentry.op': 'http.client', 'otel.kind': 'CLIENT', 'sentry.origin': 'auto.http.otel.node_fetch',
          'http.request.method': 'GET', 'url.full': `${CONTACT_URL}?${SEARCH}`, 'url.path': PATH, 'url.query': `?${SEARCH}`,
          'url.scheme': 'https', url: CONTACT_URL, 'http.query': `?${SEARCH}`, 'server.address': 'api.paubox.com',
          'server.port': 443, 'http.response.status_code': 200, 'user_agent.original': 'paubox-mcp/2.9.0 (node/v22; linux x64; http)',
        },
      })],
    })
    expect(event.spans?.[0].description).toBe('GET https://api.paubox.com')
    expect(event.spans?.[0].data).toEqual({
      'sentry.op': 'http.client', 'otel.kind': 'CLIENT', 'sentry.origin': 'auto.http.otel.node_fetch',
      'http.request.method': 'GET', 'url.full': 'https://api.paubox.com', 'url.scheme': 'https',
      url: 'https://api.paubox.com', 'server.address': 'api.paubox.com', 'server.port': 443,
      'http.response.status_code': 200, 'user_agent.original': 'paubox-mcp/2.9.0 (node/v22; linux x64; http)',
    })
    expect(leaks(event)).toBe(false)
  })

  it('scrubs an http span (axios through the http module) and keeps its port', () => {
    const base = 'https://api.stg.pauboxlab.com:8443'
    const target = `/emailapi/v1/email/suppressions/${CONTACT}?${SEARCH}#x`
    const event = scrubEvent<Event>({
      type: 'transaction',
      spans: [span({
        description: `DELETE ${base}/emailapi/v1/email/suppressions/${CONTACT}`,
        data: {
          'sentry.op': 'http.client', 'http.method': 'DELETE', 'url.full': `${base}${target}`, 'http.url': `${base}${target}`,
          'http.target': target, 'url.path': `/emailapi/v1/email/suppressions/${CONTACT}`, 'url.query': `?${SEARCH}`,
          'url.fragment': '#x', 'net.peer.name': 'api.stg.pauboxlab.com', 'http.status_code': 404,
        },
      })],
    })
    expect(event.spans?.[0].description).toBe(`DELETE ${base}`)
    expect(event.spans?.[0].data).toEqual({
      'sentry.op': 'http.client', 'http.method': 'DELETE', 'url.full': base, 'http.url': base,
      'net.peer.name': 'api.stg.pauboxlab.com', 'http.status_code': 404,
    })
    expect(leaks(event)).toBe(false)
  })

  it('scrubs a transaction that is itself an outgoing request', () => {
    const event = scrubEvent<Event>({
      type: 'transaction',
      transaction: `PATCH ${CONTACT_URL}`,
      contexts: { trace: { trace_id: 't', span_id: 's', op: 'http.client', data: { 'url.full': CONTACT_URL, 'url.path': PATH } } },
    })
    expect(event.transaction).toBe('PATCH https://api.paubox.com')
    expect(event.contexts?.trace).toEqual({ trace_id: 't', span_id: 's', op: 'http.client', data: { 'url.full': 'https://api.paubox.com' } })
  })

  it('scrubs the http breadcrumb an outgoing request records', () => {
    const breadcrumb: Breadcrumb = {
      category: 'http', type: 'http', level: 'info',
      data: { status_code: 200, url: CONTACT_URL, 'http.method': 'GET', 'http.query': `?${SEARCH}`, 'http.fragment': '#x' },
    }
    expect(SENTRY_SCRUB.beforeBreadcrumb(breadcrumb)).toEqual({
      category: 'http', type: 'http', level: 'info',
      data: { status_code: 200, url: 'https://api.paubox.com', 'http.method': 'GET' },
    })
    expect(breadcrumb.data?.url).toBe(CONTACT_URL)
  })

  it('stays linear on a long run of scheme characters (ReDoS)', () => {
    const letters = 'a'.repeat(50_000)
    const started = Date.now()
    const event = scrubEvent<Event>({
      type: 'transaction',
      spans: [span({ op: 'http.client', description: `GET ${letters}`, data: { url: `1${letters}://h/x?q=${letters}` } })],
    })
    expect(Date.now() - started).toBeLessThan(1000)
    expect(event.spans?.[0].description).toBe(`GET ${letters}`)
    expect(event.spans?.[0].data).toEqual({ url: `1${letters}://h` })
  })

  it('leaves the incoming request and the spans that are not outgoing requests as they were', () => {
    const event: Event = {
      type: 'transaction',
      transaction: 'POST /[transport]',
      request: { method: 'POST', url: 'https://mcp.paubox.com/mcp' },
      contexts: { trace: { trace_id: 't', span_id: 's', op: 'http.server', data: { 'http.target': '/mcp', 'http.route': '/[transport]' } } },
      spans: [span({ op: 'function.nextjs', description: 'executing api route (app) /[transport]/route', data: { 'next.route': '/[transport]' } })],
    }
    expect(scrubEvent(clone(event))).toEqual(event)
  })
})

describe('scrubEvent: breadcrumbs', () => {
  it('filters URLs in breadcrumbs attached to an event', () => {
    const event = scrubEvent<Event>({
      breadcrumbs: [{ category: 'http', data: { url: `https://api.paubox.com/x?refresh_token=${SECRET}`, method: 'GET' } }],
    })
    expect(event.breadcrumbs).toEqual([
      { category: 'http', data: { url: 'https://api.paubox.com/x?refresh_token=[Filtered]', method: 'GET' } },
    ])
  })

  it('filters URLs when a breadcrumb is recorded', () => {
    const breadcrumb: Breadcrumb = {
      category: 'navigation',
      data: { from: `/oauth/authorize?state=${SECRET}`, to: '/', 'http.query': `?code_verifier=${SECRET}` },
    }
    expect(SENTRY_SCRUB.beforeBreadcrumb(breadcrumb)).toEqual({
      category: 'navigation',
      data: { from: '/oauth/authorize?state=[Filtered]', to: '/', 'http.query': '?code_verifier=[Filtered]' },
    })
  })
})

describe('scrubEvent: everything else', () => {
  it('leaves an event with no request unchanged', () => {
    const event: Event = { message: 'Paubox forms request failed', level: 'error', tags: { mcp_tool: 'list_forms' } }
    expect(scrubEvent(clone(event))).toEqual(event)
  })

  it('leaves unrelated fields, tags and look-alike parameters unchanged', () => {
    const event: Event = {
      message: 'GET /v1/forms?status_code=500&decode=1&page=2 failed',
      tags: { mcp_tool: 'send_secure_email', request_id: 'pbmcp-1234', product: 'email' },
      request: { method: 'POST', url: 'https://mcp.paubox.com/mcp', headers: { 'content-type': 'application/json' } },
      exception: { values: [{ type: 'AxiosError', value: 'Request failed with status code 503' }] },
      contexts: { response: { status_code: 503 } },
      extra: { attempts: 2, ok: false, nothing: null },
    }
    expect(scrubEvent(clone(event))).toEqual(event)
  })

  it('does not walk class instances or SDK metadata, and keeps cycles', () => {
    class Scope { headers = { authorization: SECRET } }
    const scope = new Scope()
    const cyclic: Record<string, unknown> = { url: `/x?token=${SECRET}` }
    cyclic.self = cyclic
    const event = scrubEvent<Event>({
      extra: { scope, cyclic },
      sdkProcessingMetadata: { normalizedRequest: { headers: { authorization: SECRET } } },
    })
    expect(event.extra?.scope).toBe(scope)
    expect(scope.headers.authorization).toBe(SECRET)
    expect(event.sdkProcessingMetadata?.normalizedRequest).toEqual({ headers: { authorization: SECRET } })
    const scrubbed = event.extra?.cyclic as Record<string, unknown>
    expect(scrubbed.url).toBe('/x?token=[Filtered]')
    expect(scrubbed.self).toBe(scrubbed)
  })

  it('leaves the objects it was given untouched, even frozen ones', () => {
    // Console breadcrumbs carry the app's own console.log arguments.
    const logged = Object.freeze({ authorization: SECRET, url: `/cb?code=${SECRET}` })
    const breadcrumb: Breadcrumb = { category: 'console', data: { arguments: [logged] } }
    expect(SENTRY_SCRUB.beforeBreadcrumb(breadcrumb).data).toEqual({ arguments: [{ url: '/cb?code=[Filtered]' }] })
    expect(logged).toEqual({ authorization: SECRET, url: `/cb?code=${SECRET}` })
    expect(breadcrumb.data?.arguments).toEqual([logged])

    const request = { headers: { authorization: SECRET }, query_string: [['code', SECRET]] as [string, string][], data: 'x' }
    scrubEvent<Event>({ request })
    expect(request).toEqual({ headers: { authorization: SECRET }, query_string: [['code', SECRET]], data: 'x' })
  })
})

describe('SENTRY_SCRUB', () => {
  it('keeps default PII off', () => {
    expect(SENTRY_SCRUB.sendDefaultPii).toBe(false)
  })

  it('scrubs errors and transactions with the same function', () => {
    expect(SENTRY_SCRUB.beforeSend).toBe(scrubEvent)
    expect(SENTRY_SCRUB.beforeSendTransaction).toBe(scrubEvent)
  })

  it('filters URLs and drops secret attributes in logs', () => {
    const log: Log = {
      level: 'info',
      message: `callback hit /oauth/callback?code=${SECRET}`,
      attributes: { url: `/oauth/callback?state=${SECRET}`, authorization: SECRET, route: '/oauth/callback' },
    }
    expect(SENTRY_SCRUB.beforeSendLog(log)).toEqual({
      level: 'info',
      message: 'callback hit /oauth/callback?code=[Filtered]',
      attributes: { url: '/oauth/callback?state=[Filtered]', route: '/oauth/callback' },
    })
  })
})
