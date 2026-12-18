import {
  CONFIRMATION_TTL_SECONDS,
  PauboxEmailMarketingError,
  checkBroadcastConfirmation,
  createEmailMarketingApi,
  emailMarketingError,
  issueBroadcastConfirmation,
  queryString,
  refSegment,
  registerEmailMarketingTools,
  uuidSegment,
  type ElicitingServer,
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

function toolServer(fetch: ReturnType<typeof fakeFetch>['fetch'], apiKey: string | null = KEY, elicit?: ElicitingServer) {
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
    elicit,
  })
  const call = async (name: string, args: Record<string, unknown> = {}) => (await handlers[name](args)).content[0].text
  return { registrations, call }
}

const LEGACY_MARKETING_TOOLS = [
  'validate_marketing_access', 'list_subscribers', 'get_subscriber', 'create_subscriber',
  'update_subscriber', 'get_subscribed_count', 'list_marketing_lists', 'list_subscription_lists',
  'create_subscription_list', 'list_dynamic_lists', 'list_subscriber_custom_fields',
  'list_campaign_sends', 'list_campaign_deliveries', 'get_campaign_analytics',
  'get_marketing_bulk_job',
]
const NEW_TOOLS = [...TOOL_SCOPES]
  .filter(([name, scopes]) => scopes.join(',') === 'email_api,marketing' && !LEGACY_MARKETING_TOOLS.includes(name))
  .map(([name]) => name)
const ACCOUNT = createEmailMarketingApi({ apiKey: KEY, baseUrl: BASE, fetch: fakeFetch().fetch }).account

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
    expect(queryString({ search: 'jane doe+1', resource_name: 'Spring news' })).toBe('?search=jane%20doe%2B1&resource_name=Spring%20news')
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

  it('maps the real Marketing auth failure, with the scope hint', () => {
    const error = emailMarketingError(403, '{"statusCode":403,"name":"invalid_api_key","message":"API key is invalid"}')
    expect(error).toMatchObject({
      status: 403,
      code: 'invalid_api_key',
      message: 'Paubox Email API error (HTTP 403, invalid_api_key): API key is invalid. The API key needs the email_api or marketing scope.',
    })
  })

  it('maps the real templates and suppressions auth failure from errors[0].title and details', async () => {
    const raw =
      '{"errors":[{"code":401,"details":"Access token is missing or does not match endpoint username","title":"Invalid Access Token"}]}'
    const { fetch } = fakeFetch(() => ({ status: 401, body: raw }))
    const error = await createEmailMarketingApi({ apiKey: KEY, baseUrl: BASE, fetch }).get('/templates').catch((e: unknown) => e)
    expect(error).toMatchObject({
      status: 401,
      code: 'Invalid Access Token',
      message:
        'Paubox Email API error (HTTP 401, Invalid Access Token): Access token is missing or does not match endpoint username. ' +
        'Check that the API key is valid and its Paubox account is active.',
    })
  })

  it('backs off on 429 and 503', () => {
    expect(emailMarketingError(503, JSON.stringify({ statusCode: 503, name: 'service_unavailable', message: 'try later.' })).message).toBe(
      'Paubox Email API error (HTTP 503, service_unavailable): try later. Retry with backoff.'
    )
  })

  it('reads the errors envelope without a title, and plain-text bodies too', () => {
    expect(emailMarketingError(422, JSON.stringify({ errors: [{ title: 'Unprocessable', details: 'bad reason' }] })).message).toBe(
      'Paubox Email API error (HTTP 422, Unprocessable): bad reason'
    )
    expect(emailMarketingError(422, JSON.stringify({ errors: ['bad reason'] })).message).toBe('Paubox Email API error (HTTP 422): bad reason')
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
    expect(refSegment('plan upgraded', 'event')).toBe('plan%20upgraded')
    expect(() => refSegment('..', 'template')).toThrow('template is not a valid id.')
    expect(() => refSegment(' . ', 'contact')).toThrow('contact is not a valid id.')
    expect(() => refSegment('', 'contact')).toThrow('contact is required.')
  })
})

describe('registerEmailMarketingTools', () => {
  it('registers every Email API marketing tool, each scoped and annotated', () => {
    const { registrations } = toolServer(fakeFetch().fetch)
    const names = registrations.map((r) => r[0] as string)
    expect(names).toHaveLength(63)
    expect([...names].sort()).toEqual([...NEW_TOOLS].sort())
    for (const name of names) expect(expectedTools).toContain(name)
    for (const r of registrations) expect(r[3]).toBe(TOOL_ANNOTATIONS[r[0] as string])
  })

  it.each([
    ['list_contacts', { status: ['subscribed', 'deleted'], limit: 50, after: UUID }, 'GET', `/contacts?status=subscribed%2Cdeleted&limit=50&after=${UUID}`, undefined],
    ['get_contact', { contact: 'jane@example.com' }, 'GET', '/contacts/jane%40example.com', undefined],
    ['get_contact', { contact: UUID, view: 'segments', limit: 5 }, 'GET', `/contacts/${UUID}/segments?limit=5`, undefined],
    ['get_contact', { contact: UUID, view: 'topics' }, 'GET', `/contacts/${UUID}/topics`, undefined],
    ['get_contact', { contact: UUID, view: 'activity', type: 'email.opened' }, 'GET', `/contacts/${UUID}/activity?type=email.opened`, undefined],
    ['get_contact', { contact: UUID, view: 'engagement' }, 'GET', `/contacts/${UUID}/engagement`, undefined],
    ['get_contact', { contact: UUID, view: 'consent_history' }, 'GET', `/contacts/${UUID}/consent-history`, undefined],
    ['update_contact', { contact: UUID, properties: { plan: 'pro', seats: null } }, 'PATCH', `/contacts/${UUID}`, { properties: { plan: 'pro', seats: null } }],
    ['restore_contact', { contact: UUID }, 'POST', `/contacts/${UUID}/restore`, undefined],
    ['update_contact_topics', { contact: UUID, topics: [{ id: UUID2, subscription: 'opt_out' }] }, 'PATCH', `/contacts/${UUID}/topics`, { topics: [{ id: UUID2, subscription: 'opt_out' }] }],
    ['update_contact_segments', { contact: 'jane@example.com', action: 'add', segment_id: UUID }, 'POST', `/contacts/jane%40example.com/segments/${UUID}`, undefined],
    ['update_contact_segments', { contact: UUID, action: 'remove', segment_id: UUID2 }, 'DELETE', `/contacts/${UUID}/segments/${UUID2}`, undefined],
    ['list_contact_properties', { limit: 10 }, 'GET', '/contact-properties?limit=10', undefined],
    ['list_contact_properties', { property_id: UUID }, 'GET', `/contact-properties/${UUID}`, undefined],
    ['manage_contact_property', { action: 'create', key: 'plan', type: 'string', fallback_value: 'free' }, 'POST', '/contact-properties', { key: 'plan', type: 'string', fallback_value: 'free' }],
    ['manage_contact_property', { action: 'update', property_id: UUID, label: null }, 'PATCH', `/contact-properties/${UUID}`, { label: null }],
    ['manage_contact_property', { action: 'delete', property_id: UUID }, 'DELETE', `/contact-properties/${UUID}`, undefined],
    ['list_contact_imports', { status: 'failed' }, 'GET', '/contacts/imports?status=failed', undefined],
    ['list_contact_imports', { import_id: UUID }, 'GET', `/contacts/imports/${UUID}`, undefined],
    ['start_contact_import', { import_id: UUID, column_map: { email: 'Email' }, on_conflict: 'upsert' }, 'POST', `/contacts/imports/${UUID}/start`, { column_map: { email: 'Email' }, on_conflict: 'upsert' }],
    ['preview_contact_import', { import_id: UUID }, 'GET', `/contacts/imports/${UUID}/preview`, undefined],
    ['list_segments', { type: 'static' }, 'GET', '/segments?type=static', undefined],
    ['list_segments', { segment_id: UUID }, 'GET', `/segments/${UUID}`, undefined],
    ['list_segment_contacts', { segment_id: UUID }, 'GET', `/segments/${UUID}/contacts`, undefined],
    ['get_segment_metrics', { dimensions: ['segment'], segment_id: [UUID, UUID2] }, 'GET', `/segments/metrics?dimensions=segment&segment_id=${UUID}%2C${UUID2}`, undefined],
    ['manage_segment', { action: 'create', name: 'VIPs' }, 'POST', '/segments', { name: 'VIPs' }],
    ['manage_segment', { action: 'update', segment_id: UUID, name: 'VIP' }, 'PATCH', `/segments/${UUID}`, { name: 'VIP' }],
    ['manage_segment', { action: 'delete', segment_id: UUID }, 'DELETE', `/segments/${UUID}`, undefined],
    ['manage_segment', { action: 'link_form', segment_id: UUID, form_id: 'form-1' }, 'POST', `/segments/${UUID}/forms`, { form_id: 'form-1' }],
    ['manage_segment', { action: 'unlink_form', segment_id: UUID, form_id: 'form 1' }, 'DELETE', `/segments/${UUID}/forms/form%201`, undefined],
    ['list_topics', { topic_id: UUID }, 'GET', `/topics/${UUID}`, undefined],
    ['manage_topic', { action: 'create', name: 'News', default_subscription: 'opt_in', visibility: 'public' }, 'POST', '/topics', { name: 'News', default_subscription: 'opt_in', visibility: 'public' }],
    ['manage_topic', { action: 'update', topic_id: UUID, visibility: 'private' }, 'PATCH', `/topics/${UUID}`, { visibility: 'private' }],
    ['send_event', { event: 'plan_upgraded', email: 'jane@example.com', payload: { plan: 'pro' } }, 'POST', '/events/send', { event: 'plan_upgraded', email: 'jane@example.com', payload: { plan: 'pro' } }],
    ['list_events', { event: 'plan upgraded/v2' }, 'GET', '/events/plan%20upgraded%2Fv2', undefined],
    ['list_events', { system: false, search: 'plan up' }, 'GET', '/events?system=false&search=plan%20up', undefined],
    ['manage_event', { action: 'create', name: 'plan_upgraded', schema: { plan: 'string' } }, 'POST', '/events', { name: 'plan_upgraded', schema: { plan: 'string' } }],
    ['manage_event', { action: 'update', event: 'plan_upgraded', schema: null }, 'PATCH', '/events/plan_upgraded', { schema: null }],
    ['manage_event', { action: 'delete', event: UUID }, 'DELETE', `/events/${UUID}`, undefined],
    ['list_broadcasts', { status: 'sent' }, 'GET', '/broadcasts?status=sent', undefined],
    ['list_broadcasts', { broadcast_id: UUID }, 'GET', `/broadcasts/${UUID}`, undefined],
    ['create_broadcast', { segment_id: UUID, from: 'news@example.com', subject: 'Hi', html: '<p>Hi</p>' }, 'POST', '/broadcasts', { segment_id: UUID, from: 'news@example.com', subject: 'Hi', html: '<p>Hi</p>' }],
    ['get_broadcast_audience', { broadcast_id: UUID }, 'GET', `/broadcasts/${UUID}/audience`, undefined],
    ['cancel_broadcast', { broadcast_id: UUID }, 'POST', `/broadcasts/${UUID}/cancel`, undefined],
    ['send_test_broadcast', { broadcast_id: UUID, to: ['qa@example.com'] }, 'POST', `/broadcasts/${UUID}/test`, { to: ['qa@example.com'] }],
    ['get_broadcast_metrics', { granularity: 'daily', broadcast_id: [UUID] }, 'GET', `/broadcasts/metrics?granularity=daily&broadcast_id=${UUID}`, undefined],
    ['list_broadcast_recipients', { broadcast_id: UUID, type: 'opened', limit: 10 }, 'GET', `/broadcasts/${UUID}/recipients?type=opened&limit=10`, undefined],
    ['list_automations', { automation_id: UUID }, 'GET', `/automations/${UUID}`, undefined],
    ['update_automation', { automation_id: UUID, status: 'enabled' }, 'PATCH', `/automations/${UUID}`, { status: 'enabled' }],
    ['stop_automation', { automation_id: UUID, cancel_runs: true }, 'POST', `/automations/${UUID}/stop`, { cancel_runs: true }],
    ['get_automation_metrics', { dimensions: ['step'], automation_id: [UUID] }, 'GET', `/automations/metrics?dimensions=step&automation_id=${UUID}`, undefined],
    ['list_automation_runs', { automation_id: UUID, status: ['failed'] }, 'GET', `/automations/${UUID}/runs?status=failed`, undefined],
    ['list_automation_runs', { automation_id: UUID, run_id: UUID2 }, 'GET', `/automations/${UUID}/runs/${UUID2}`, undefined],
    ['create_export', { type: 'contacts', segment_id: UUID }, 'POST', '/exports', { type: 'contacts', segment_id: UUID }],
    ['list_exports', { export_id: UUID }, 'GET', `/exports/${UUID}`, undefined],
    ['list_audit_log', { action: 'broadcast.sent', start_date: '2026-10-01', limit: 50 }, 'GET', '/audit-log?action=broadcast.sent&start_date=2026-10-01&limit=50', undefined],
    ['update_marketing_settings', { business: { physical_address: '1 Main St' } }, 'PATCH', '/settings', { business: { physical_address: '1 Main St' } }],
    ['list_templates', { template: 'welcome' }, 'GET', '/templates/welcome', undefined],
    ['list_templates', { folder_id: UUID }, 'GET', `/templates?folder_id=${UUID}`, undefined],
    ['publish_template', { template: 'welcome' }, 'POST', '/templates/welcome/publish', undefined],
    ['publish_template', { template: UUID, version_id: UUID2 }, 'POST', `/templates/${UUID}/revert`, { version_id: UUID2 }],
    ['list_template_versions', { template: 'welcome', version_id: UUID2 }, 'GET', `/templates/welcome/versions/${UUID2}`, undefined],
    ['list_template_folders', { folder_id: UUID }, 'GET', `/template-folders/${UUID}`, undefined],
    ['manage_template_folder', { action: 'create', name: 'Newsletters' }, 'POST', '/template-folders', { name: 'Newsletters' }],
    ['manage_template_folder', { action: 'update', folder_id: UUID, name: 'Newsletters' }, 'PATCH', `/template-folders/${UUID}`, { name: 'Newsletters' }],
    ['manage_template_folder', { action: 'delete', folder_id: UUID }, 'DELETE', `/template-folders/${UUID}`, undefined],
    ['list_suppressions', { suppression: 'a@example.com' }, 'GET', '/suppressions/a%40example.com', undefined],
    ['add_suppressions', { emails: ['a@example.com'], reason: 'complaint' }, 'POST', '/suppressions', { email: 'a@example.com', reason: 'complaint' }],
    ['add_suppressions', { emails: ['a@example.com', 'b@example.com'] }, 'POST', '/suppressions/batch/add', { emails: ['a@example.com', 'b@example.com'] }],
    ['remove_suppressions', { emails: ['a@example.com'] }, 'DELETE', '/suppressions/a%40example.com', undefined],
    ['remove_suppressions', { ids: [UUID, UUID2] }, 'POST', '/suppressions/batch/remove', { ids: [UUID, UUID2] }],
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
    expect(await toolServer(fetch).call('list_broadcasts', { broadcast_id: UUID })).toBe(
      'Failed to list broadcasts: Paubox Email API error (HTTP 404, not_found): broadcast not found'
    )
  })

  it.each([
    ['list_contacts', { after: UUID, before: UUID2 }, 'Failed to list contacts: Pass after or before, not both.'],
    ['list_broadcasts', { broadcast_id: 'not-a-uuid' }, 'Failed to list broadcasts: broadcast_id must be a UUID.'],
    ['list_templates', { template: '..' }, 'Failed to list templates: template is not a valid id.'],
    ['get_contact', { contact: '.' }, 'Failed to get contact: contact is not a valid id.'],
    ['update_contact_segments', { contact: 'c1', action: 'remove', segment_id: '..' }, 'Failed to update contact segments: segment_id must be a UUID.'],
    ['manage_segment', { action: 'unlink_form', segment_id: UUID, form_id: '..' }, 'Failed to manage segment: form_id is not a valid id.'],
    ['manage_segment', { action: 'create' }, 'Failed to manage segment: name is required for action create.'],
    ['manage_segment', { action: 'link_form', segment_id: UUID }, 'Failed to manage segment: form_id is required for action link_form.'],
    ['manage_contact_property', { action: 'create', key: 'plan' }, 'Failed to manage contact property: type is required for action create.'],
    ['manage_contact_property', { action: 'update', property_id: UUID, type: 'number' }, "Failed to manage contact property: A contact property's key and type can't change."],
    ['manage_topic', { action: 'update', topic_id: UUID, default_subscription: 'opt_out' }, "Failed to manage topic: A topic's default_subscription can't change."],
    ['manage_event', { action: 'update', event: 'plan_upgraded' }, 'Failed to manage event: schema is required for action update.'],
    ['manage_template_folder', { action: 'delete' }, 'Failed to manage template folder: folder_id is required for action delete.'],
    ['send_event', { event: 'x', email: 'a@example.com', segment_id: UUID }, 'Failed to send event: Pass exactly one of contact_id, email or segment_id.'],
    ['remove_suppressions', {}, 'Failed to remove suppressions: Pass exactly one of emails or ids.'],
    ['remove_suppressions', { emails: ['..'] }, 'Failed to remove suppressions: suppression is not a valid id.'],
    ['add_suppressions', { emails: ['a@example.com', 'b@example.com'], reason: 'complaint' }, 'Failed to add suppressions: reason and source apply to one address; several addresses are suppressed with reason manual.'],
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

describe('broadcast send confirmation', () => {
  const AUDIENCE = { object: 'broadcast_audience', recipients_count: 1200, excluded: { unsubscribed: 3, topic_opted_out: 1 } }

  function sendFetch(send: Answer = { status: 200, body: { object: 'broadcast', id: UUID, status: 'scheduled' } }) {
    return fakeFetch((c) => (c.url.pathname.endsWith('/audience') ? { status: 200, body: AUDIENCE } : send))
  }

  async function confirmation(call: ReturnType<typeof toolServer>['call']) {
    return JSON.parse(await call('get_broadcast_audience', { broadcast_id: UUID })).confirmation as {
      confirmation_token: string
      recipients_count: number
      expires_at: string
    }
  }

  function elicitor(reply: () => Promise<{ action: 'accept' | 'decline' | 'cancel'; content?: Record<string, unknown> }>, capable = true) {
    const asked: string[] = []
    const server: ElicitingServer = {
      getClientCapabilities: () => (capable ? { elicitation: {} } : {}),
      elicitInput: async (params) => {
        asked.push(params.message)
        return reply()
      },
    }
    return { server, asked }
  }

  it('signs tokens to the account, broadcast, count and expiry', () => {
    const now = Date.parse('2026-12-15T12:00:00Z')
    const { token, expires_at } = issueBroadcastConfirmation(ACCOUNT, UUID, 1200, now)
    expect(expires_at).toBe(new Date(now + CONFIRMATION_TTL_SECONDS * 1000).toISOString())
    expect(checkBroadcastConfirmation(token, ACCOUNT, UUID.toUpperCase(), 1200, now)).toBeNull()
    expect(checkBroadcastConfirmation(token, ACCOUNT, UUID, 5000, now)).toMatch(/doesn't match this broadcast and expected_recipients_count/)
    expect(checkBroadcastConfirmation(token, ACCOUNT, UUID2, 1200, now)).toMatch(/doesn't match/)
    expect(checkBroadcastConfirmation(token, 'another-account', UUID, 1200, now)).toMatch(/doesn't match/)
    expect(checkBroadcastConfirmation(token, ACCOUNT, UUID, 1200, now + CONFIRMATION_TTL_SECONDS * 1000)).toMatch(/has expired/)
    const [prefix, expires, signature] = token.split('.')
    expect(checkBroadcastConfirmation(`${prefix}.${Number(expires) + 3600}.${signature}`, ACCOUNT, UUID, 1200, now)).toMatch(/doesn't match/)
    expect(checkBroadcastConfirmation('1200', ACCOUNT, UUID, 1200, now)).toMatch(/not one get_broadcast_audience issued/)
  })

  it('returns a confirmation token with the audience, and sends with it', async () => {
    const { fetch, calls } = sendFetch()
    const { call } = toolServer(fetch)
    const confirmed = await confirmation(call)
    expect(confirmed.recipients_count).toBe(1200)
    const text = await call('send_broadcast', {
      broadcast_id: UUID,
      expected_recipients_count: 1200,
      confirmation_token: confirmed.confirmation_token,
      scheduled_at: 'in 2 hours',
    })
    expect(JSON.parse(text)).toEqual({ object: 'broadcast', id: UUID, status: 'scheduled' })
    expect(`${calls[1].method} ${calls[1].url.pathname}`).toBe(`POST /v1/email/broadcasts/${UUID}/send`)
    expect(calls[1].body).toEqual({ expected_recipients_count: 1200, scheduled_at: 'in 2 hours' })
  })

  it.each([
    ['a larger count', (token: string) => ({ expected_recipients_count: 999999, confirmation_token: token })],
    ['a made-up token', () => ({ expected_recipients_count: 1200, confirmation_token: 'pbbc1.9999999999.AAAA' })],
    ['an empty token', () => ({ expected_recipients_count: 1200, confirmation_token: '' })],
  ])('refuses %s before calling Paubox', async (_label, args) => {
    const { fetch, calls } = sendFetch()
    const { call } = toolServer(fetch)
    const confirmed = await confirmation(call)
    const text = await call('send_broadcast', { broadcast_id: UUID, ...args(confirmed.confirmation_token) })
    expect(text).toMatch(/^Failed to send broadcast: confirmation_token .*Call get_broadcast_audience again/)
    expect(calls.filter((c) => c.method === 'POST')).toHaveLength(0)
  })

  it('refuses an expired token', async () => {
    const { fetch, calls } = sendFetch()
    const stale = issueBroadcastConfirmation(ACCOUNT, UUID, 1200, Date.now() - (CONFIRMATION_TTL_SECONDS + 1) * 1000)
    const text = await toolServer(fetch).call('send_broadcast', { broadcast_id: UUID, expected_recipients_count: 1200, confirmation_token: stale.token })
    expect(text).toMatch(/confirmation_token has expired/)
    expect(calls).toHaveLength(0)
  })

  it('does not hand the model the new count when Paubox answers 409', async () => {
    const { fetch } = sendFetch({
      status: 409,
      body: { statusCode: 409, name: 'conflict', message: 'the audience is 1500 recipients, more than 5% over the expected 1200' },
    })
    const { call } = toolServer(fetch)
    const confirmed = await confirmation(call)
    const text = await call('send_broadcast', { broadcast_id: UUID, expected_recipients_count: 1200, confirmation_token: confirmed.confirmation_token })
    expect(text).toMatch(/^Failed to send broadcast: Paubox refused the send \(HTTP 409, conflict\)/)
    expect(text).toMatch(/call get_broadcast_audience again, show the person the new recipients_count/)
    expect(text).not.toMatch(/1500/)
  })

  it('asks the person in a dialog when the client supports it, and sends only on yes', async () => {
    const yes = elicitor(async () => ({ action: 'accept', content: { approve: true } }))
    const { fetch, calls } = sendFetch()
    const { call } = toolServer(fetch, KEY, yes.server)
    const confirmed = await confirmation(call)
    await call('send_broadcast', { broadcast_id: UUID, expected_recipients_count: 1200, confirmation_token: confirmed.confirmation_token })
    expect(yes.asked).toEqual([`Send Paubox broadcast ${UUID} now to 1200 contacts? A sent broadcast can't be recalled.`])
    expect(calls.map((c) => c.method)).toEqual(['GET', 'POST'])
  })

  it.each([
    ['declines', async () => ({ action: 'decline' as const })],
    ['answers no', async () => ({ action: 'accept' as const, content: { approve: false } })],
    ['cancels', async () => ({ action: 'cancel' as const })],
    ['never answers', async () => { throw new Error('Request timed out') }],
  ])('sends nothing when the person %s', async (_label, reply) => {
    const { server } = elicitor(reply)
    const { fetch, calls } = sendFetch()
    const { call } = toolServer(fetch, KEY, server)
    const confirmed = await confirmation(call)
    const text = await call('send_broadcast', { broadcast_id: UUID, expected_recipients_count: 1200, confirmation_token: confirmed.confirmation_token })
    expect(text).toBe("Failed to send broadcast: The person didn't approve the send in the confirmation dialog. Nothing was sent.")
    expect(calls.map((c) => c.method)).toEqual(['GET'])
  })

  it('falls back to the token alone when the client has no elicitation', async () => {
    const { server, asked } = elicitor(async () => ({ action: 'decline' }), false)
    const { fetch, calls } = sendFetch()
    const { call } = toolServer(fetch, KEY, server)
    const confirmed = await confirmation(call)
    await call('send_broadcast', { broadcast_id: UUID, expected_recipients_count: 1200, confirmation_token: confirmed.confirmation_token })
    expect(asked).toEqual([])
    expect(calls.map((c) => c.method)).toEqual(['GET', 'POST'])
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
