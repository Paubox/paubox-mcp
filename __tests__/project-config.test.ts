import {
  applyProject,
  createProjectApi,
  loadProject,
  parseProject,
  planProject,
  ProjectConfigError,
  pullProject,
  slugify,
  PROJECT_TOOL_DESCRIPTIONS,
} from '../lib/project-config'
import { TOOL_ANNOTATIONS } from '../lib/tool-annotations'

const BASE = 'https://api.paubox.com'
const HOOK_ID = '11111111-2222-3333-4444-555555555555'

interface Call {
  method: string
  path: string
  body?: unknown
}

/**
 * An in-memory Paubox: enough of the domains, webhooks, receiving, templates
 * and forms endpoints to pull, plan and apply against, with every request
 * recorded.
 */
function fakePaubox() {
  const state = {
    domains: [
      {
        id: 7,
        name: 'mail.example.com',
        status: 'verified',
        dns_records: [
          {
            purpose: 'dkim', type: 'TXT', name: 'paubox._domainkey.mail.example.com',
            value: 'v=DKIM1; p=KEY', required: true, status: 'verified', failure_reason: null,
          },
        ],
      },
    ] as Record<string, unknown>[],
    webhooks: [
      { id: HOOK_ID, target_url: 'https://hooks.example.com/paubox', status: 'active', events: ['forms.submission.created'] },
    ] as Record<string, unknown>[],
    receiving: [{ id: 3, domain: 'acme.inbound.paubox.com' }],
    mailboxes: { 3: [{ id: 9, name: 'intake' }] } as Record<number, Record<string, unknown>[]>,
    templates: [{ id: 5, name: 'welcome', body: 'Hello {{name}}' }] as Record<string, unknown>[],
    forms: [
      {
        id: 'form-1', title: 'Patient Intake', description: 'New patients', recipient: 'intake@example.com',
        active: true, vanity_url: null, subscription_list_id: null, customer_id: 42, form_json: { fields: [] },
      },
    ] as Record<string, unknown>[],
  }
  const calls: Call[] = []
  let failOn: { prefix: string; status: number } | null = null

  const json = (status: number, body: unknown) =>
    new Response(body === undefined ? '' : JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })

  async function fetch(url: string, init: RequestInit): Promise<Response> {
    const parsed = new URL(url)
    const path = parsed.pathname
    const method = init.method ?? 'GET'
    let body: unknown
    if (init.body instanceof FormData) {
      body = { name: init.body.get('data[name]'), body: await (init.body.get('data[body]') as Blob | null)?.text() }
    } else if (typeof init.body === 'string') {
      body = JSON.parse(init.body)
    }
    calls.push({ method, path, body })
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer test-key')
    if (failOn && `${method} ${path}`.startsWith(failOn.prefix)) return json(failOn.status, { message: 'nope' })

    if (method === 'GET' && path === '/v1/email/domains') return json(200, { data: state.domains })
    if (method === 'GET' && path === '/v1/webhooks/endpoints') {
      return json(200, { data: state.webhooks, page_info: { count: state.webhooks.length, items: 100 } })
    }
    if (method === 'POST' && path === '/v1/webhooks/endpoints') {
      const created = { id: '99999999-2222-3333-4444-555555555555', status: 'active', ...(body as object) }
      return json(201, { data: { ...created, signing_secret: 'whsec_test' } })
    }
    if (method === 'PATCH' && path.startsWith('/v1/webhooks/endpoints/')) return json(200, { data: {} })
    if (method === 'DELETE' && path.startsWith('/v1/webhooks/endpoints/')) return json(204, undefined)
    if (method === 'GET' && path === '/v1/email/receiving/domains') return json(200, { data: state.receiving })
    const mailboxes = /^\/v1\/email\/receiving\/domains\/(\d+)\/mailboxes$/.exec(path)
    if (method === 'GET' && mailboxes) return json(200, { data: state.mailboxes[Number(mailboxes[1])] ?? [] })
    if (method === 'POST' && mailboxes) return json(201, { data: { id: 10 } })
    if (method === 'GET' && path === '/v1/email/dynamic_templates') return json(200, { templates: state.templates })
    if (path.startsWith('/v1/email/dynamic_templates')) return json(200, { id: 6 })
    if (method === 'GET' && path === '/v1/forms/api/forms') {
      return json(200, { results: state.forms, page_info: { count: state.forms.length, pages: 1, page: 1, items: 100 } })
    }
    if (method === 'PUT' && path.startsWith('/v1/forms/api/forms/')) return json(200, { detail: 'ok' })
    if (method === 'POST' && path.endsWith('/archive')) return json(200, { detail: 'ok' })
    return json(404, { message: `no route ${method} ${path}` })
  }

  return {
    state,
    calls,
    failOn: (prefix: string, status = 422) => (failOn = { prefix, status }),
    api: createProjectApi({ apiKey: 'test-key', baseUrl: BASE, fetch }),
    writes: () => calls.filter((c) => c.method !== 'GET'),
  }
}

describe('parseProject', () => {
  it('collects every problem with its key path', async () => {
    const text = `
version = 1
[[webhooks]]
url = "http://insecure.example.com"
evnets = ["x"]

[[receiving]]
[[receiving.mailboxes]]
name = "intake"
password = "hunter2"
`
    const error = await parseProject(text).catch((e) => e)
    expect(error).toBeInstanceOf(ProjectConfigError)
    expect(error.problems).toEqual(
      expect.arrayContaining([
        expect.stringContaining('webhooks[0].evnets: unknown key'),
        expect.stringContaining('webhooks[0].events: is required'),
        expect.stringContaining('webhooks[0].url: must be an https URL'),
        expect.stringContaining('receiving[0]: needs `domain`'),
        expect.stringContaining('receiving[0].mailboxes[0].password: unknown key'),
      ])
    )
  })

  it('rejects invalid TOML and a missing version', async () => {
    await expect(parseProject('version = ')).rejects.toThrow(/not valid TOML/)
    await expect(parseProject('')).rejects.toThrow(/version/)
  })

  it('names files that paubox.toml points at but the call left out', async () => {
    await expect(
      loadProject({ 'paubox.toml': 'version = 1\n[[templates]]\nname = "a"\nfile = "t/a.hbs"\n' })
    ).rejects.toThrow('templates[0].file: "t/a.hbs" is not in files')
    await expect(loadProject({})).rejects.toThrow(/must include "paubox.toml"/)
  })
})

describe('pull_project_config', () => {
  it('returns paubox.toml plus the template and form files', async () => {
    const paubox = fakePaubox()
    const { files, skipped } = await pullProject(paubox.api, {})
    expect(Object.keys(files).sort()).toEqual([
      'paubox.toml', 'paubox/forms/patient-intake.json', 'paubox/templates/welcome.hbs',
    ])
    expect(files['paubox/templates/welcome.hbs']).toBe('Hello {{name}}')
    expect(files['paubox.toml']).toContain('forms_customer_id = 42')
    expect(files['paubox.toml']).toContain(`id = "${HOOK_ID}"`)
    expect(skipped).toEqual([])
    expect(paubox.writes()).toEqual([])
  })

  it('round-trips: a fresh pull plans no changes', async () => {
    const paubox = fakePaubox()
    const { files } = await pullProject(paubox.api, {})
    const plan = await planProject(paubox.api, { files, prune: true })
    expect(plan).toMatchObject({ changes: [], unmanaged: [], errors: [], warnings: [] })
  })

  it('refreshes only the sections current_toml manages', async () => {
    const paubox = fakePaubox()
    const { files } = await pullProject(paubox.api, { current_toml: 'version = 1\ntemplates = []\n' })
    expect(files['paubox.toml']).toContain('[[templates]]')
    expect(files['paubox.toml']).not.toContain('[[webhooks]]')
    expect(paubox.calls.map((c) => c.path)).toEqual(['/v1/email/dynamic_templates'])
  })

  it('skips forms rather than failing when the key cannot list them', async () => {
    const paubox = fakePaubox()
    paubox.failOn('GET /v1/forms', 403)
    const { skipped } = await pullProject(paubox.api, { sections: ['forms'] })
    expect(skipped).toEqual([{ section: 'forms', reason: expect.stringContaining('forms scope or full access') }])
  })
})

describe('plan and apply', () => {
  async function editedFiles(paubox: ReturnType<typeof fakePaubox>) {
    const { files } = await pullProject(paubox.api, {})
    files['paubox.toml'] = files['paubox.toml']
      .replace('enabled = true', 'enabled = false')
      .replace('title = "Patient Intake"', 'title = "Patient Intake v2"')
      .concat('\n[[webhooks]]\nurl = "https://new.example.com/hook"\nevents = ["api_mail_log_opened"]\n')
    files['paubox/templates/welcome.hbs'] = 'Hi {{name}}'
    return files
  }

  it('plans the edits without writing anything', async () => {
    const paubox = fakePaubox()
    const plan = await planProject(paubox.api, { files: await editedFiles(paubox) })
    expect(plan.changes.map((c) => `${c.action} ${c.section} ${c.target}`)).toEqual([
      'create webhooks https://new.example.com/hook',
      'update webhooks https://hooks.example.com/paubox',
      'update templates welcome (5)',
      'update forms Patient Intake v2',
    ])
    expect(plan.plan_id).toMatch(/^plan_[0-9a-f]{16}$/)
    expect(paubox.writes()).toEqual([])
  })

  it('applies exactly the reviewed plan', async () => {
    const paubox = fakePaubox()
    const files = await editedFiles(paubox)
    const { plan_id } = await planProject(paubox.api, { files })
    const result = await applyProject(paubox.api, { files, plan_id })

    expect(result.status).toBe('applied')
    expect(paubox.writes()).toEqual([
      { method: 'POST', path: '/v1/webhooks/endpoints', body: { target_url: 'https://new.example.com/hook', events: ['api_mail_log_opened'] } },
      { method: 'PATCH', path: `/v1/webhooks/endpoints/${HOOK_ID}`, body: { status: 'disabled' } },
      { method: 'PATCH', path: '/v1/email/dynamic_templates/5', body: { name: 'welcome', body: 'Hi {{name}}' } },
      { method: 'PUT', path: '/v1/forms/api/forms/form-1', body: { title: 'Patient Intake v2' } },
    ])
    expect(JSON.stringify(result)).toContain('whsec_test')
  })

  it('refuses when the plan changed since it was reviewed', async () => {
    const paubox = fakePaubox()
    const files = await editedFiles(paubox)
    const { plan_id } = await planProject(paubox.api, { files })
    paubox.state.templates[0].body = 'Changed in the dashboard'
    const result = await applyProject(paubox.api, { files, plan_id })
    expect(result).toMatchObject({ status: 'refused', reason: expect.stringContaining('plan changed') })
    expect(result.status === 'refused' && result.plan_id).not.toBe(plan_id)
    expect(paubox.writes()).toEqual([])
  })

  it('refuses while the plan has errors', async () => {
    const paubox = fakePaubox()
    const { files } = await pullProject(paubox.api, {})
    files['paubox.toml'] = files['paubox.toml'].replace(HOOK_ID, '22222222-2222-3333-4444-555555555555')
    const plan = await planProject(paubox.api, { files })
    expect(plan.errors).toEqual([expect.stringContaining('no subscription 22222222')])
    const result = await applyProject(paubox.api, { files, plan_id: plan.plan_id })
    expect(result.status).toBe('refused')
    expect(paubox.writes()).toEqual([])
  })

  it('keeps remote-only resources unless pruning, then deletes them last', async () => {
    const paubox = fakePaubox()
    const files: Record<string, string> = {}
    files['paubox.toml'] = 'version = 1\nwebhooks = []\n'

    const kept = await planProject(paubox.api, { files })
    expect(kept.changes).toEqual([])
    expect(kept.unmanaged).toEqual([{ section: 'webhooks', target: 'https://hooks.example.com/paubox' }])

    const pruned = await planProject(paubox.api, { files, prune: true })
    expect(pruned.changes).toEqual([expect.objectContaining({ action: 'delete', destructive: true })])
    await applyProject(paubox.api, { files, prune: true, plan_id: pruned.plan_id })
    expect(paubox.writes()).toEqual([{ method: 'DELETE', path: `/v1/webhooks/endpoints/${HOOK_ID}`, body: undefined }])
  })

  it('creates a new mailbox with only its name', async () => {
    const paubox = fakePaubox()
    const { files } = await pullProject(paubox.api, {})
    files['paubox.toml'] = files['paubox.toml'].replace(
      'name = "intake"\n',
      'name = "intake"\n\n[[receiving.mailboxes]]\nname = "billing"\n'
    )

    const plan = await planProject(paubox.api, { files })
    expect(plan.errors).toEqual([])
    await applyProject(paubox.api, { files, plan_id: plan.plan_id })
    expect(paubox.writes()).toEqual([
      { method: 'POST', path: '/v1/email/receiving/domains/3/mailboxes', body: { name: 'billing' } },
    ])
  })

  it('verifies an unverified domain and warns on DNS drift', async () => {
    const paubox = fakePaubox()
    const { files } = await pullProject(paubox.api, {})
    const record = (paubox.state.domains[0].dns_records as Record<string, unknown>[])[0]
    paubox.state.domains[0].status = 'pending'
    Object.assign(record, { value: 'v=DKIM1; p=ROTATED', status: 'pending', failure_reason: 'record_not_found' })
    const plan = await planProject(paubox.api, { files })
    expect(plan.changes).toEqual([
      expect.objectContaining({ action: 'verify', target: 'mail.example.com', details: expect.arrayContaining([expect.stringContaining('record_not_found')]) }),
    ])
    expect(plan.warnings).toEqual([expect.stringContaining('different DNS records')])
  })

  it('reports which changes landed when one fails', async () => {
    const paubox = fakePaubox()
    const files = await editedFiles(paubox)
    const { plan_id } = await planProject(paubox.api, { files })
    paubox.failOn('PUT /v1/forms')
    const result = await applyProject(paubox.api, { files, plan_id })
    expect(result).toMatchObject({
      status: 'partial',
      applied: [expect.anything(), expect.anything(), expect.anything()],
      failed: { index: 3, section: 'forms', error: 'HTTP 422: nope' },
    })
  })
})

describe('staging findings', () => {
  const dupes = [
    { id: 11, name: 'secure_message_template', body: 'one' },
    { id: 12, name: 'secure_message_template', body: 'two' },
    { id: 13, name: 'secure_message_template', body: 'three' },
  ]

  it('pulls same-named templates to separate files, keyed by id, and round-trips', async () => {
    const paubox = fakePaubox()
    paubox.state.templates = dupes
    const { files } = await pullProject(paubox.api, { sections: ['templates'] })
    expect(Object.keys(files).sort()).toEqual([
      'paubox.toml',
      'paubox/templates/secure-message-template-2.hbs',
      'paubox/templates/secure-message-template-3.hbs',
      'paubox/templates/secure-message-template.hbs',
    ])
    expect(files['paubox.toml']).toContain('id = 13')
    const plan = await planProject(paubox.api, { files, prune: true })
    expect(plan).toMatchObject({ changes: [], unmanaged: [], errors: [] })

    files['paubox/templates/secure-message-template-2.hbs'] = 'TWO'
    const edited = await planProject(paubox.api, { files })
    await applyProject(paubox.api, { files, plan_id: edited.plan_id })
    expect(paubox.writes()).toEqual([
      { method: 'PATCH', path: '/v1/email/dynamic_templates/12', body: { name: 'secure_message_template', body: 'TWO' } },
    ])
  })

  it('refuses to guess which same-named template an id-less entry means', async () => {
    const paubox = fakePaubox()
    paubox.state.templates = dupes
    const plan = await planProject(paubox.api, {
      files: {
        'paubox.toml': 'version = 1\n[[templates]]\nname = "secure_message_template"\nfile = "t.hbs"\n',
        't.hbs': 'x',
      },
    })
    expect(plan.errors).toEqual([expect.stringContaining('(ids 11, 12, 13)')])
  })

  it('lists at most ten ids per same-name error, and adopts a lone match once', async () => {
    const paubox = fakePaubox()
    paubox.state.templates = [
      ...Array.from({ length: 25 }, (_, k) => ({ id: 100 + k, name: 'dup', body: 'b' })),
      { id: 5, name: 'welcome', body: 'Hello {{name}}' },
    ]
    const entry = (name: string) => `[[templates]]\nname = "${name}"\nfile = "t.hbs"\n`
    const plan = await planProject(paubox.api, {
      files: { 'paubox.toml': `version = 1\n${entry('dup')}${entry('dup')}${entry('welcome')}${entry('welcome')}`, 't.hbs': 'x' },
    })
    const message = (i: number) =>
      `templates[${i}]: 25 templates on this account are named "dup" ` +
      '(ids 100, 101, 102, 103, 104, 105, 106, 107, 108, 109 and 15 more). Add the id of the one this entry is.'
    expect(plan.errors).toEqual([message(0), message(1)])
    expect(plan.changes.map((c) => `${c.action} ${c.target}`)).toEqual(['create welcome', 'update welcome (5)'])
    expect(paubox.writes()).toEqual([])
  })

  it('renames in place, and rejects duplicate ids but not duplicate names', async () => {
    const paubox = fakePaubox()
    const { files } = await pullProject(paubox.api, { sections: ['templates'] })
    files['paubox.toml'] = files['paubox.toml'].replace('name = "welcome"', 'name = "welcome-v2"')
    const plan = await planProject(paubox.api, { files })
    expect(plan.changes).toEqual([expect.objectContaining({ action: 'update', details: ['name: "welcome" → "welcome-v2"'] })])

    await expect(
      parseProject('version = 1\n[[templates]]\nid = 1\nname = "a"\nfile = "a"\n[[templates]]\nid = 1\nname = "b"\nfile = "b"\n')
    ).rejects.toThrow(/duplicate id "1"/)
    await expect(
      parseProject('version = 1\n[[templates]]\nname = "a"\nfile = "a"\n[[templates]]\nname = "a"\nfile = "b"\n')
    ).resolves.toBeTruthy()
  })

  it('skips forms on a 401 with a key-scope hint, and fails on other errors', async () => {
    const paubox = fakePaubox()
    paubox.failOn('GET /v1/forms', 401)
    const { skipped } = await pullProject(paubox.api, { sections: ['forms'] })
    expect(skipped[0].reason).toContain('forms scope or full access')
    expect(skipped[0].reason).not.toContain('customer')

    const other = fakePaubox()
    other.failOn('GET /v1/forms', 500)
    await expect(pullProject(other.api, { sections: ['forms'] })).rejects.toThrow('HTTP 500')
  })

  it('leaves out domains with receiving turned off', async () => {
    const paubox = fakePaubox()
    paubox.state.receiving = [
      { id: 3, domain: 'acme.inbound.paubox.com', capabilities: { receiving: true } },
      { id: 4, domain: 'mail.example.com', capabilities: { receiving: false } },
    ] as typeof paubox.state.receiving
    const { files } = await pullProject(paubox.api, { sections: ['receiving'] })
    expect(files['paubox.toml']).toContain('acme.inbound.paubox.com')
    expect(files['paubox.toml']).not.toContain('mail.example.com')
    expect(paubox.calls.map((c) => c.path)).not.toContain('/v1/email/receiving/domains/4/mailboxes')
  })
})

describe('tool metadata', () => {
  it('classifies apply as destructive and pull/plan as read-only', () => {
    expect(TOOL_ANNOTATIONS.pull_project_config.readOnlyHint).toBe(true)
    expect(TOOL_ANNOTATIONS.plan_project_config.readOnlyHint).toBe(true)
    expect(TOOL_ANNOTATIONS.apply_project_config.destructiveHint).toBe(true)
    expect(PROJECT_TOOL_DESCRIPTIONS.apply_project_config).toContain('plan_id')
  })

  it('slugifies file names safely', () => {
    expect(slugify('../../etc', 'x')).toBe('etc')
    expect(slugify('***', 'fallback')).toBe('fallback')
  })
})
