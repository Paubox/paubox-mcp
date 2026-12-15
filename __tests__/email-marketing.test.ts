import {
  PauboxEmailMarketingError,
  createEmailMarketingApi,
  emailMarketingError,
  queryString,
  refSegment,
  registerEmailMarketingTools,
  uuidSegment,
} from '../lib/email-marketing'
import { instrumentToolRegistration, pauboxFetch, userAgent } from '../src/client-identity'
import { TOOL_ANNOTATIONS, registerAnnotatedTools } from '../lib/tool-annotations'
import { TOOL_SCOPES } from '../lib/tool-scopes'
import expectedTools from '../tools.json'

const BASE = 'https://api.paubox.com/v1/email'
const KEY = 'pk_test_marketing_1234567890'
const UUID = '0190a6c4-1111-7222-8333-444455556666'
const UUID2 = '0190a6c4-9999-7222-8333-444455556666'

type Call = { method: string; url: URL; headers: Headers; body: unknown }
type Answer = { status: number; body?: unknown }

function fakeFetch(respond: (call: Call) => Answer = () => ({ status: 200, body: { object: 'ok' } })) {
  const calls: Call[] = []
  const fetch = async (url: string, init: RequestInit) => {
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : init.body
    const call = { method: init.method ?? 'GET', url: new URL(url), headers: new Headers(init.headers), body }
    calls.push(call)
    const answer = respond(call)
    const raw = answer.body === undefined ? '' : typeof answer.body === 'string' ? answer.body : JSON.stringify(answer.body)
    return new Response(raw, { status: answer.status })
  }
  return { fetch, calls }
}

type Handler = (args: Record<string, unknown>) => Promise<{ content: Array<{ type: string; text: string }> }>

function toolServer(fetch: ReturnType<typeof fakeFetch>['fetch'], apiKey: string | null = KEY) {
  const handlers: Record<string, Handler> = {}
  const registrations: unknown[][] = []
  const server = {
    tool: (...args: unknown[]) => {
      registrations.push(args)
      handlers[args[0] as string] = args[args.length - 1] as Handler
    },
  }
  registerAnnotatedTools(server)
  registerEmailMarketingTools(server, {
    getApi: () => (apiKey ? createEmailMarketingApi({ apiKey, baseUrl: BASE, fetch }) : null),
    missingKeyText: 'No key.',
  })
  const call = async (name: string, args: Record<string, unknown> = {}) => (await handlers[name](args)).content[0].text
  return { registrations, call }
}

const NEW_TOOLS = [...TOOL_SCOPES].filter(([, scopes]) => scopes.join(',') === 'email_api,marketing').map(([name]) => name)

describe('createEmailMarketingApi', () => {
  it('calls /v1/email with the Bearer key, and sends JSON only when there is a body', async () => {
    const { fetch, calls } = fakeFetch()
    const api = createEmailMarketingApi({ apiKey: ` ${KEY} `, baseUrl: `${BASE}/`, fetch })
    await api.get('/topics')
    await api.post('/topics', { name: 'News', default_subscription: 'opt_in' })
    await api.post(`/broadcasts/${UUID}/cancel`)
    expect(calls.map((c) => `${c.method} ${c.url.href}`)).toEqual([
      `GET ${BASE}/topics`,
      `POST ${BASE}/topics`,
      `POST ${BASE}/broadcasts/${UUID}/cancel`,
    ])
    expect(calls[0].headers.get('authorization')).toBe(`Bearer ${KEY}`)
    expect(calls[0].headers.get('accept')).toBe('application/json')
    expect(calls[0].headers.get('content-type')).toBeNull()
    expect(calls[1].headers.get('content-type')).toBe('application/json')
    expect(calls[1].body).toEqual({ name: 'News', default_subscription: 'opt_in' })
    expect(calls[2].body).toBeUndefined()
  })

  it('builds the paging query, joins lists with commas and leaves out empty values', () => {
    expect(queryString({ limit: 100, after: UUID, before: undefined, status: ['subscribed', 'deleted'], deleted: false, search: null })).toBe(
      `?limit=100&after=${UUID}&status=subscribed%2Cdeleted&deleted=false`
    )
    expect(queryString({ status: [] })).toBe('')
  })

  it('returns an empty object for an empty 2xx body', async () => {
    const { fetch } = fakeFetch(() => ({ status: 202 }))
    expect(await createEmailMarketingApi({ apiKey: KEY, baseUrl: BASE, fetch }).post('/events/send', {})).toEqual({})
  })

  it('maps the {statusCode, name, message} envelope, keeping name as code', async () => {
    const { fetch } = fakeFetch(() => ({
      status: 409,
      body: { statusCode: 409, name: 'conflict', message: 'the broadcast is scheduled' },
    }))
    const error = await createEmailMarketingApi({ apiKey: KEY, baseUrl: BASE, fetch })
      .post(`/broadcasts/${UUID}/send`, {})
      .catch((e: unknown) => e)
    expect(error).toBeInstanceOf(PauboxEmailMarketingError)
    expect(error).toMatchObject({
      status: 409,
      code: 'conflict',
      message: 'Paubox Email API error (HTTP 409, conflict): the broadcast is scheduled',
    })
  })

  it('says which scopes a refused key needs, and to back off on 429 and 503', () => {
    expect(emailMarketingError(403, JSON.stringify({ statusCode: 403, name: 'invalid_api_key', message: 'invalid API key' })).message).toBe(
      'Paubox Email API error (HTTP 403, invalid_api_key): invalid API key. The API key needs the email_api or marketing scope.'
    )
    expect(emailMarketingError(503, JSON.stringify({ statusCode: 503, name: 'service_unavailable', message: 'try later.' })).message).toBe(
      'Paubox Email API error (HTTP 503, service_unavailable): try later. Retry with backoff.'
    )
  })

  it('reads the Email API errors envelope and plain-text bodies too', () => {
    expect(emailMarketingError(422, JSON.stringify({ errors: [{ title: 'Unprocessable', details: 'bad reason' }] })).message).toBe(
      'Paubox Email API error (HTTP 422): bad reason'
    )
    expect(emailMarketingError(502, '<html>Bad Gateway</html>').message).toBe('Paubox Email API error (HTTP 502): <html>Bad Gateway</html>')
    expect(emailMarketingError(500, '').code).toBeUndefined()
  })
})

describe('path segments', () => {
  it('accepts only UUIDs for UUID ids', () => {
    expect(uuidSegment(` ${UUID} `, 'broadcast_id')).toBe(UUID)
    expect(() => uuidSegment('../settings', 'broadcast_id')).toThrow('broadcast_id must be a UUID.')
    expect(() => uuidSegment(' ', 'broadcast_id')).toThrow('broadcast_id is required.')
  })

  it('encodes ids, emails and names so they stay one path segment', () => {
    expect(refSegment('jane@example.com', 'contact')).toBe('jane%40example.com')
    expect(refSegment('a/b?c#d', 'event')).toBe('a%2Fb%3Fc%23d')
    expect(() => refSegment('..', 'template')).toThrow('template is not a valid id.')
  })
})

describe('registerEmailMarketingTools', () => {
  it('registers every Email API marketing tool, each scoped and annotated', () => {
    const { registrations } = toolServer(fakeFetch().fetch)
    const names = registrations.map((r) => r[0] as string)
    expect(names).toHaveLength(97)
    expect([...names].sort()).toEqual([...NEW_TOOLS].sort())
    for (const name of names) expect(expectedTools).toContain(name)
    for (const r of registrations) expect(r[3]).toBe(TOOL_ANNOTATIONS[r[0] as string])
  })

  it.each([
    ['list_contacts', { status: ['subscribed', 'deleted'], limit: 50, after: UUID }, 'GET', `/contacts?status=subscribed%2Cdeleted&limit=50&after=${UUID}`, undefined],
    ['get_contact', { contact: 'jane@example.com' }, 'GET', '/contacts/jane%40example.com', undefined],
    ['update_contact', { contact: UUID, properties: { plan: 'pro', seats: null } }, 'PATCH', `/contacts/${UUID}`, { properties: { plan: 'pro', seats: null } }],
    ['update_contact_topics', { contact: UUID, topics: [{ id: UUID2, subscription: 'opt_out' }] }, 'PATCH', `/contacts/${UUID}/topics`, { topics: [{ id: UUID2, subscription: 'opt_out' }] }],
    ['add_contact_to_segment', { contact: 'jane@example.com', segment_id: UUID }, 'POST', `/contacts/jane%40example.com/segments/${UUID}`, undefined],
    ['create_contact_property', { key: 'plan', type: 'string', fallback_value: 'free' }, 'POST', '/contact-properties', { key: 'plan', type: 'string', fallback_value: 'free' }],
    ['start_contact_import', { import_id: UUID, column_map: { email: 'Email' }, on_conflict: 'upsert' }, 'POST', `/contacts/imports/${UUID}/start`, { column_map: { email: 'Email' }, on_conflict: 'upsert' }],
    ['preview_contact_import', { import_id: UUID }, 'GET', `/contacts/imports/${UUID}/preview`, undefined],
    ['get_segment_metrics', { dimensions: ['segment'], segment_id: [UUID, UUID2] }, 'GET', `/segments/metrics?dimensions=segment&segment_id=${UUID}%2C${UUID2}`, undefined],
    ['link_form_to_segment', { segment_id: UUID, form_id: 'form-1' }, 'POST', `/segments/${UUID}/forms`, { form_id: 'form-1' }],
    ['unlink_form_from_segment', { segment_id: UUID, form_id: 'form-1' }, 'DELETE', `/segments/${UUID}/forms/form-1`, undefined],
    ['create_topic', { name: 'News', default_subscription: 'opt_in', visibility: 'public' }, 'POST', '/topics', { name: 'News', default_subscription: 'opt_in', visibility: 'public' }],
    ['send_event', { event: 'plan_upgraded', email: 'jane@example.com', payload: { plan: 'pro' } }, 'POST', '/events/send', { event: 'plan_upgraded', email: 'jane@example.com', payload: { plan: 'pro' } }],
    ['get_event', { event: 'plan upgraded/v2' }, 'GET', '/events/plan%20upgraded%2Fv2', undefined],
    ['create_broadcast', { segment_id: UUID, from: 'news@example.com', subject: 'Hi', html: '<p>Hi</p>' }, 'POST', '/broadcasts', { segment_id: UUID, from: 'news@example.com', subject: 'Hi', html: '<p>Hi</p>' }],
    ['get_broadcast_audience', { broadcast_id: UUID }, 'GET', `/broadcasts/${UUID}/audience`, undefined],
    ['send_broadcast', { broadcast_id: UUID, expected_recipients_count: 1200, scheduled_at: 'in 2 hours' }, 'POST', `/broadcasts/${UUID}/send`, { expected_recipients_count: 1200, scheduled_at: 'in 2 hours' }],
    ['cancel_broadcast', { broadcast_id: UUID }, 'POST', `/broadcasts/${UUID}/cancel`, undefined],
    ['send_test_broadcast', { broadcast_id: UUID, to: ['qa@example.com'] }, 'POST', `/broadcasts/${UUID}/test`, { to: ['qa@example.com'] }],
    ['get_broadcast_metrics', { granularity: 'daily', broadcast_id: [UUID] }, 'GET', `/broadcasts/metrics?granularity=daily&broadcast_id=${UUID}`, undefined],
    ['list_broadcast_recipients', { broadcast_id: UUID, type: 'opened', limit: 10 }, 'GET', `/broadcasts/${UUID}/recipients?type=opened&limit=10`, undefined],
    ['update_automation', { automation_id: UUID, status: 'enabled' }, 'PATCH', `/automations/${UUID}`, { status: 'enabled' }],
    ['stop_automation', { automation_id: UUID, cancel_runs: true }, 'POST', `/automations/${UUID}/stop`, { cancel_runs: true }],
    ['get_automation_metrics', { dimensions: ['step'], automation_id: [UUID] }, 'GET', `/automations/metrics?dimensions=step&automation_id=${UUID}`, undefined],
    ['get_automation_run', { automation_id: UUID, run_id: UUID2 }, 'GET', `/automations/${UUID}/runs/${UUID2}`, undefined],
    ['create_export', { type: 'contacts', segment_id: UUID }, 'POST', '/exports', { type: 'contacts', segment_id: UUID }],
    ['get_export', { export_id: UUID }, 'GET', `/exports/${UUID}`, undefined],
    ['list_audit_log', { action: 'broadcast.sent', start_date: '2026-10-01', limit: 50 }, 'GET', '/audit-log?action=broadcast.sent&start_date=2026-10-01&limit=50', undefined],
    ['update_marketing_settings', { business: { physical_address: '1 Main St' } }, 'PATCH', '/settings', { business: { physical_address: '1 Main St' } }],
    ['get_template', { template: 'welcome' }, 'GET', '/templates/welcome', undefined],
    ['publish_template', { template: 'welcome' }, 'POST', '/templates/welcome/publish', undefined],
    ['revert_template', { template: UUID, version_id: UUID2 }, 'POST', `/templates/${UUID}/revert`, { version_id: UUID2 }],
    ['update_template_folder', { folder_id: UUID, name: 'Newsletters' }, 'PATCH', `/template-folders/${UUID}`, { name: 'Newsletters' }],
    ['add_suppressions', { emails: ['a@example.com', 'b@example.com'] }, 'POST', '/suppressions/batch/add', { emails: ['a@example.com', 'b@example.com'] }],
    ['delete_suppression', { suppression: 'a@example.com' }, 'DELETE', '/suppressions/a%40example.com', undefined],
  ])('%s calls %s %s', async (name: string, args: Record<string, unknown>, method: string, path: string, body: unknown) => {
    const { fetch, calls } = fakeFetch()
    const text = await toolServer(fetch).call(name, args)
    expect(JSON.parse(text)).toEqual({ object: 'ok' })
    expect(calls).toHaveLength(1)
    expect(`${calls[0].method} ${calls[0].url.href}`).toBe(`${method} ${BASE}${path}`)
    expect(calls[0].body).toEqual(body)
  })

  it('passes the list envelope and the delete envelope through unchanged', async () => {
    const list = { object: 'list', has_more: true, data: [{ object: 'topic', id: UUID }] }
    const deleted = { object: 'contact', id: UUID, deleted: true, restorable_until: '2027-01-14T00:00:00Z' }
    const { fetch } = fakeFetch((c) => ({ status: 200, body: c.method === 'DELETE' ? deleted : list }))
    const { call } = toolServer(fetch)
    expect(JSON.parse(await call('list_topics', { limit: 1 }))).toEqual(list)
    expect(JSON.parse(await call('delete_contact', { contact: UUID }))).toEqual(deleted)
  })

  it('reports an API error with its status and name', async () => {
    const { fetch } = fakeFetch(() => ({ status: 404, body: { statusCode: 404, name: 'not_found', message: 'broadcast not found' } }))
    expect(await toolServer(fetch).call('get_broadcast', { broadcast_id: UUID })).toBe(
      'Failed to get broadcast: Paubox Email API error (HTTP 404, not_found): broadcast not found'
    )
  })

  it.each([
    ['list_contacts', { after: UUID, before: UUID2 }, 'Failed to list contacts: Pass after or before, not both.'],
    ['get_broadcast', { broadcast_id: 'not-a-uuid' }, 'Failed to get broadcast: broadcast_id must be a UUID.'],
    ['get_template', { template: '..' }, 'Failed to get template: template is not a valid id.'],
    ['send_event', { event: 'x', email: 'a@example.com', segment_id: UUID }, 'Failed to send event: Pass exactly one of contact_id, email or segment_id.'],
    ['remove_suppressions', {}, 'Failed to remove suppressions: Pass exactly one of emails or ids.'],
    ['create_contact_import', { file_name: 'contacts.csv' }, 'Failed to create contact import: Pass csv, or all of file_name, content_type and size_bytes.'],
  ])('%s refuses %j without calling Paubox', async (name: string, args: Record<string, unknown>, message: string) => {
    const { fetch, calls } = fakeFetch()
    expect(await toolServer(fetch).call(name, args)).toBe(message)
    expect(calls).toHaveLength(0)
  })

  it('answers with the missing-key text when there is no key', async () => {
    const { fetch, calls } = fakeFetch()
    expect(await toolServer(fetch, null).call('list_contacts')).toBe('No key.')
    expect(calls).toHaveLength(0)
  })

  it('sends csv as a one-call multipart import, with JSON-encoded options', async () => {
    const { fetch, calls } = fakeFetch()
    await toolServer(fetch).call('create_contact_import', {
      csv: 'Email,First name\njane@example.com,Jane\n',
      column_map: { email: 'Email', first_name: 'First name' },
      on_conflict: 'skip',
      segments: [{ id: UUID }],
    })
    const form = calls[0].body as FormData
    expect(form).toBeInstanceOf(FormData)
    expect(calls[0].headers.get('content-type')).toBeNull()
    expect(await (form.get('file') as File).text()).toBe('Email,First name\njane@example.com,Jane\n')
    expect(JSON.parse(form.get('column_map') as string)).toEqual({ email: 'Email', first_name: 'First name' })
    expect(form.get('on_conflict')).toBe('skip')
    expect(JSON.parse(form.get('segments') as string)).toEqual([{ id: UUID }])
  })

  it('creates a presigned import from the file details', async () => {
    const { fetch, calls } = fakeFetch()
    await toolServer(fetch).call('create_contact_import', { file_name: 'big.csv', content_type: 'text/csv', size_bytes: 48213 })
    expect(calls[0].body).toEqual({ file_name: 'big.csv', content_type: 'text/csv', size_bytes: 48213 })
  })
})

describe.each(['stdio', 'http'] as const)('the %s transport', (transport) => {
  const realFetch = global.fetch
  afterEach(() => {
    global.fetch = realFetch
  })

  it('sends Email API marketing calls with the key and the client identity headers', async () => {
    const seen: Array<{ url: string; headers: Headers }> = []
    global.fetch = (async (input: string | URL, init?: RequestInit) => {
      seen.push({ url: String(input), headers: new Headers(init?.headers) })
      return new Response(JSON.stringify({ object: 'list', has_more: false, data: [] }), { status: 200 })
    }) as typeof fetch
    const handlers: Record<string, Handler> = {}
    const server = { tool: (...args: unknown[]) => { handlers[args[0] as string] = args[args.length - 1] as Handler } }
    instrumentToolRegistration(server)
    registerAnnotatedTools(server)
    registerEmailMarketingTools(server, {
      getApi: () => createEmailMarketingApi({ apiKey: KEY, baseUrl: BASE, fetch: (url, init) => pauboxFetch(transport, url, init) }),
      missingKeyText: 'No key.',
    })
    const result = await handlers.list_topics({ limit: 5 })
    expect(JSON.parse(result.content[0].text)).toEqual({ object: 'list', has_more: false, data: [] })
    expect(seen[0].url).toBe(`${BASE}/topics?limit=5`)
    expect(seen[0].headers.get('authorization')).toBe(`Bearer ${KEY}`)
    expect(seen[0].headers.get('user-agent')).toBe(userAgent(transport))
    expect(seen[0].headers.get('x-paubox-client-command')).toBe('list_topics')
  })
})
