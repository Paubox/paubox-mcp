// PAUBOX_API_BASE_URL is read when the clients load, so it is set before the
// dynamic imports below. The default (api.paubox.com) is covered by the
// FORMS_BASE_URL and MARKETING_BASE_URL tests, which load with it unset.
process.env.PAUBOX_API_BASE_URL = 'https://api.stg.pauboxlab.com/emailapi/'
// jest.setup.js bypasses the key check for the integration suites.
delete process.env.PAUBOX_BYPASS_CRED_VALIDATION

import type { HttpGet } from '../lib/paubox-credentials'

const PAUBOXLAB = 'https://api.stg.pauboxlab.com/emailapi'

describe('PAUBOX_API_BASE_URL', () => {
  it('drops the trailing slash', async () => {
    const { PAUBOX_API_BASE_URL } = await import('../lib/paubox-api')
    expect(PAUBOX_API_BASE_URL).toBe(PAUBOXLAB)
  })

  it('is the base of every hosted client, path prefix included', async () => {
    expect((await import('../lib/paubox-email')).EMAIL_API_BASE_URL).toBe(`${PAUBOXLAB}/v1/email`)
    expect((await import('../lib/paubox-forms')).FORMS_BASE_URL).toBe(`${PAUBOXLAB}/v1/forms`)
    expect((await import('../lib/paubox-marketing')).MARKETING_BASE_URL).toBe(`${PAUBOXLAB}/v1/marketing`)
    expect((await import('../lib/paubox-webhooks')).WEBHOOKS_API_BASE_URL).toBe(`${PAUBOXLAB}/v1/webhooks`)
  })

  it('sends the authorize page key check to the configured environment, not production', async () => {
    const { checkPauboxCredentials } = await import('../lib/paubox-credentials')
    const urls: string[] = []
    const httpGet: HttpGet = async (url) => {
      urls.push(url)
      return { status: 404, data: {} }
    }

    await checkPauboxCredentials('pk_test', httpGet)

    expect(urls).toHaveLength(1)
    expect(urls[0].startsWith(`${PAUBOXLAB}/v1/email/message_receipt?`)).toBe(true)
  })
})

describe('parseApiBase', () => {
  it.each([
    [undefined, 'https://api.paubox.com'],
    ['', 'https://api.paubox.com'],
    ['https://api.staging.paubox.net', 'https://api.staging.paubox.net'],
    ['https://api.stg.pauboxlab.com/emailapi//', PAUBOXLAB],
    ['http://localhost:8080', 'http://localhost:8080'],
    ['http://127.0.0.1:8080/', 'http://127.0.0.1:8080'],
  ])('accepts %p as %s', async (raw: string | undefined, base: string) => {
    const { parseApiBase } = await import('../lib/paubox-api')
    expect(parseApiBase(raw)).toBe(base)
  })

  it.each([
    ['no scheme', 'api.stg.pauboxlab.com/emailapi'],
    ['plain http to a remote host, which would send keys in the clear', 'http://api.paubox.com'],
    ['a query string', 'https://api.paubox.com?x=1'],
    ['a fragment', 'https://api.paubox.com#x'],
  ])('refuses %s', async (_label: string, raw: string) => {
    const { parseApiBase } = await import('../lib/paubox-api')
    expect(() => parseApiBase(raw)).toThrow(/PAUBOX_API_BASE_URL/)
  })
})
