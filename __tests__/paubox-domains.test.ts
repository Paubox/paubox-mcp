import {
  createDomainsClient,
  DomainsHttpRequest,
  PauboxDomainsError,
} from '../lib/paubox-domains'
import { EMAIL_API_BASE_URL } from '../lib/paubox-email'
import { DOMAIN_TOOL_DESCRIPTIONS } from '../lib/domain-tools'
import { TOOL_ANNOTATIONS } from '../lib/tool-annotations'

type HttpConfig = Parameters<DomainsHttpRequest>[0]
type HttpResponse = Awaited<ReturnType<DomainsHttpRequest>>

const DOMAIN = {
  id: 1000560,
  name: 'mail.example.com',
  status: 'not_started',
  failure_reason: null,
  created_at: 'Tue, 08 Dec 2026 18:17:31 +0000',
  dns_records: [
    {
      purpose: 'dkim',
      type: 'TXT',
      name: 'paubox._domainkey.mail.example.com',
      value: 'v=DKIM1; k=rsa; p=KEY',
      ttl: 'Auto',
      required: true,
      status: 'not_started',
      failure_reason: null,
      observed: [],
    },
  ],
}

function v1Error(code: number, title: string, details: string) {
  return { errors: [{ code, title, details }] }
}

function fakeHttp(
  impl: (config: HttpConfig) => Promise<HttpResponse> = async () => ({ status: 200, data: {} }),
) {
  const calls: HttpConfig[] = []
  const fn: DomainsHttpRequest = async (config) => {
    calls.push(config)
    return impl(config)
  }
  return { fn, calls }
}

function client(fn: DomainsHttpRequest, apiKey = 'pk_domains_test') {
  return createDomainsClient({ apiKey, http: fn })
}

async function captureError(promise: Promise<unknown>): Promise<PauboxDomainsError> {
  const error = await promise.then(
    () => {
      throw new Error('expected the call to reject')
    },
    (e) => e,
  )
  expect(error).toBeInstanceOf(PauboxDomainsError)
  return error as PauboxDomainsError
}

describe('sending domains client', () => {
  it('lists domains from the Email API with a Bearer key', async () => {
    const { fn, calls } = fakeHttp(async () => ({ status: 200, data: { data: [DOMAIN] } }))

    expect(await client(fn, 'pk_my_key').listDomains()).toEqual({ data: [DOMAIN] })
    expect(calls[0]).toMatchObject({
      method: 'get',
      url: `${EMAIL_API_BASE_URL}/domains`,
      headers: { Authorization: 'Bearer pk_my_key' },
    })
  })

  it('adds a domain and reports whether it was new', async () => {
    const created = fakeHttp(async () => ({ status: 201, data: { data: DOMAIN } }))
    expect(await client(created.fn).addDomain('mail.example.com')).toEqual({ created: true, domain: DOMAIN })
    expect(created.calls[0]).toMatchObject({
      method: 'post',
      url: `${EMAIL_API_BASE_URL}/domains`,
      data: { name: 'mail.example.com' },
    })

    const existing = fakeHttp(async () => ({ status: 200, data: { data: DOMAIN } }))
    expect(await client(existing.fn).addDomain('mail.example.com')).toEqual({ created: false, domain: DOMAIN })
  })

  it('gets, verifies and deletes by id, encoding it into the path', async () => {
    const { fn, calls } = fakeHttp(async () => ({ status: 200, data: { data: DOMAIN } }))

    await client(fn).getDomain('1000560')
    await client(fn).verifyDomain('1000560')
    await client(fn).deleteDomain('a/b')

    expect(calls.map((c) => [c.method, c.url])).toEqual([
      ['get', `${EMAIL_API_BASE_URL}/domains/1000560`],
      ['post', `${EMAIL_API_BASE_URL}/domains/1000560/verify`],
      ['delete', `${EMAIL_API_BASE_URL}/domains/a%2Fb`],
    ])
  })

  it("passes the API's full-access refusal through", async () => {
    const { fn } = fakeHttp(async () => ({
      status: 403,
      data: v1Error(
        403,
        'Forbidden',
        "This API key can't manage domains. Use a full-access API key to add or remove a domain.",
      ),
    }))

    const error = await captureError(client(fn).addDomain('mail.example.com'))

    expect(error.status).toBe(403)
    expect(error.message).toContain('Use a full-access API key')
  })

  it('points an unknown id at list_sending_domains', async () => {
    const { fn } = fakeHttp(async () => ({ status: 404, data: v1Error(404, 'Not Found', 'Domain not found') }))

    const error = await captureError(client(fn).getDomain('42'))

    expect(error.status).toBe(404)
    expect(error.message).toBe('Domain not found. Use list_sending_domains to see the domains this API key can see.')
  })

  it('names a rejected key and passes conflicts and refusals through', async () => {
    const rejected = fakeHttp(async () => ({ status: 401, data: v1Error(401, 'Invalid Access Token', 'Access token is missing') }))
    expect((await captureError(client(rejected.fn).listDomains())).message).toMatch(/rejected the API key/)

    const taken = fakeHttp(async () => ({
      status: 409,
      data: v1Error(409, 'Conflict', 'This domain belongs to another Paubox account.'),
    }))
    expect((await captureError(client(taken.fn).addDomain('taken.com'))).message).toBe(
      'Paubox Email API error (HTTP 409): This domain belongs to another Paubox account.',
    )

    const reserved = fakeHttp(async () => ({
      status: 422,
      data: v1Error(422, 'Unprocessable Entity', 'name: gmail.com is a public mailbox provider'),
    }))
    expect((await captureError(client(reserved.fn).addDomain('gmail.com'))).message).toContain(
      'gmail.com is a public mailbox provider',
    )
  })
})

describe('sending domain tools', () => {
  it('has a description and an annotation for every tool', () => {
    for (const name of Object.keys(DOMAIN_TOOL_DESCRIPTIONS)) {
      expect(TOOL_ANNOTATIONS[name]).toBeDefined()
    }
  })

  it('asks before removing a domain but not before reading one', () => {
    expect(TOOL_ANNOTATIONS.delete_sending_domain.destructiveHint).toBe(true)
    expect(TOOL_ANNOTATIONS.list_sending_domains.readOnlyHint).toBe(true)
    expect(TOOL_ANNOTATIONS.get_sending_domain.readOnlyHint).toBe(true)
    expect(TOOL_ANNOTATIONS.add_sending_domain.destructiveHint).toBe(false)
  })
})
