// Unit tests for lib/email-body.ts (HTML rendering + attachment validation)
// and for the attachment pass-through in lib/paubox-email.ts. The email
// client takes an injected HttpRequest, same pattern as
// __tests__/paubox-forms.test.ts, so no network and no module mocks.

import {
  escapeHtml,
  normalizeAttachments,
  resolveAttachments,
  isPrivateAddress,
  renderHtmlBody,
  chooseHtmlBody,
  MAX_ATTACHMENT_BYTES,
} from '../lib/email-body'
import * as stdioCopy from '../src/email-body'
import { sendEmail, scheduleEmail, HttpRequest } from '../lib/paubox-email'
import { readFileSync } from 'fs'
import { join } from 'path'

// ESM test files have no __dirname; resolve from the repo root jest runs in.
const ROOT = process.cwd()

const PDF_B64 = Buffer.from('%PDF-1.4 fake').toString('base64')

describe('renderHtmlBody', () => {
  it('turns blank-line-separated text into paragraphs and single newlines into <br>', () => {
    const html = renderHtmlBody('Aloha,\n\nLine one\nLine two\n\nMahalo')
    expect(html).toBe('<p>Aloha,</p>\n<p>Line one<br>\nLine two</p>\n<p>Mahalo</p>')
  })

  it('escapes markup so message text cannot inject HTML', () => {
    const html = renderHtmlBody('<script>alert(1)</script> & "quotes"')
    expect(html).not.toContain('<script>')
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt; &amp; &quot;quotes&quot;')
  })

  it('links bare URLs and leaves trailing punctuation outside the anchor', () => {
    const html = renderHtmlBody('RSVP here: https://get.paubox.com/mixer.')
    expect(html).toBe(
      '<p>RSVP here: <a href="https://get.paubox.com/mixer">https://get.paubox.com/mixer</a>.</p>',
    )
  })

  it('leaves a run of trailing punctuation outside the anchor but keeps punctuation inside the URL', () => {
    expect(renderHtmlBody('(see https://x.test/a?b=1.c).')).toBe(
      '<p>(see <a href="https://x.test/a?b=1.c">https://x.test/a?b=1.c</a>).</p>',
    )
  })

  it('links each URL on a line', () => {
    expect(renderHtmlBody('http://a.test, https://b.test')).toBe(
      '<p><a href="http://a.test">http://a.test</a>, <a href="https://b.test">https://b.test</a></p>',
    )
  })

  // CWE-1333: `message` comes from the caller, and a lazy URL match followed by
  // a punctuation lookahead took time quadratic in the length of a dot run.
  it('links URLs containing long runs of dots in linear time', () => {
    const dots = '.'.repeat(100_000)
    const started = Date.now()
    const html = renderHtmlBody(`http://${dots}a and http://x.test${dots}`)
    expect(Date.now() - started).toBeLessThan(1000)
    expect(html).toBe(
      `<p><a href="http://${dots}a">http://${dots}a</a> and <a href="http://x.test">http://x.test</a>${dots}</p>`,
    )
    expect(stdioCopy.renderHtmlBody(`http://${dots}a`)).toBe(`<p><a href="http://${dots}a">http://${dots}a</a></p>`)
  })

  it('does not double-escape URLs containing query strings', () => {
    const url = 'https://docs.google.com/spreadsheets/d/abc/edit?gid=1&x=2#gid=1'
    const html = renderHtmlBody(url)
    expect(html).toContain(`href="${url.replace('&', '&amp;')}"`)
  })

  it('normalizes CRLF and trims surrounding whitespace', () => {
    expect(renderHtmlBody('\r\n a\r\nb \r\n')).toBe('<p>a<br>\nb</p>')
  })

  it('preserves non-ASCII text such as the ʻokina unchanged', () => {
    expect(renderHtmlBody('Hawaiʻi')).toBe('<p>Hawaiʻi</p>')
  })

  it('returns an empty string for whitespace-only input', () => {
    expect(renderHtmlBody('   \n\n ')).toBe('')
  })
})

describe('chooseHtmlBody', () => {
  it('uses the explicit html verbatim when provided', () => {
    const html = '<h2>Scholarship News</h2><p><a href="https://x.test">RSVP</a></p>'
    expect(chooseHtmlBody('plain fallback', html)).toBe(html)
  })

  it('falls back to rendering the plain-text message when html is missing or blank', () => {
    expect(chooseHtmlBody('a\n\nb', undefined)).toBe(renderHtmlBody('a\n\nb'))
    expect(chooseHtmlBody('a\n\nb', '   ')).toBe(renderHtmlBody('a\n\nb'))
  })
})

describe('escapeHtml', () => {
  it('escapes the five HTML-significant characters', () => {
    expect(escapeHtml(`<a href="x">&'</a>`)).toBe('&lt;a href=&quot;x&quot;&gt;&amp;&#39;&lt;/a&gt;')
  })
})

describe('normalizeAttachments', () => {
  it('returns an empty array for undefined or empty input', () => {
    expect(normalizeAttachments(undefined)).toEqual([])
    expect(normalizeAttachments([])).toEqual([])
  })

  it('trims fields and strips whitespace from base64 content', () => {
    const [att] = normalizeAttachments([
      { fileName: ' report.pdf ', contentType: ' application/pdf ', content: `${PDF_B64.slice(0, 4)}\n${PDF_B64.slice(4)}` },
    ])
    expect(att).toEqual({ fileName: 'report.pdf', contentType: 'application/pdf', content: PDF_B64 })
  })

  it('rejects a missing or path-like fileName', () => {
    expect(() =>
      normalizeAttachments([{ fileName: '', contentType: 'application/pdf', content: PDF_B64 }]),
    ).toThrow('attachments[0].fileName is required.')
    expect(() =>
      normalizeAttachments([{ fileName: '../x.pdf', contentType: 'application/pdf', content: PDF_B64 }]),
    ).toThrow('bare filename')
  })

  it('rejects an invalid MIME type', () => {
    expect(() =>
      normalizeAttachments([{ fileName: 'x.pdf', contentType: 'pdf', content: PDF_B64 }]),
    ).toThrow('attachments[0].contentType must be a MIME type')
  })

  it('rejects content that is empty or not base64', () => {
    expect(() =>
      normalizeAttachments([{ fileName: 'x.pdf', contentType: 'application/pdf', content: '' }]),
    ).toThrow('attachments[0].content is required.')
    expect(() =>
      normalizeAttachments([{ fileName: 'x.pdf', contentType: 'application/pdf', content: 'not base64!' }]),
    ).toThrow('must be base64-encoded')
  })

  it('reports the index of the offending attachment', () => {
    expect(() =>
      normalizeAttachments([
        { fileName: 'ok.txt', contentType: 'text/plain', content: PDF_B64 },
        { fileName: 'bad.txt', contentType: 'nope', content: PDF_B64 },
      ]),
    ).toThrow('attachments[1].contentType')
  })

  it('enforces the total decoded size limit across all attachments', () => {
    // Two attachments each just over half the cap.
    const half = Buffer.alloc(Math.floor(MAX_ATTACHMENT_BYTES / 2) + 1).toString('base64')
    expect(() =>
      normalizeAttachments([
        { fileName: 'a.bin', contentType: 'application/octet-stream', content: half },
        { fileName: 'b.bin', contentType: 'application/octet-stream', content: half },
      ]),
    ).toThrow('exceed the 25 MB total limit')
  })
})

describe('src/email-body.ts stays in sync with lib/email-body.ts', () => {
  it('has identical source apart from the header comment', () => {
    const strip = (s: string) => s.replace(/^\/\/.*\n/gm, '').trim()
    const lib = readFileSync(join(ROOT, 'lib', 'email-body.ts'), 'utf8')
    const src = readFileSync(join(ROOT, 'src', 'email-body.ts'), 'utf8')
    expect(strip(src)).toBe(strip(lib))
  })

  it('exports the same helpers', () => {
    expect(typeof stdioCopy.renderHtmlBody).toBe('function')
    expect(typeof stdioCopy.normalizeAttachments).toBe('function')
    expect(typeof stdioCopy.chooseHtmlBody).toBe('function')
    expect(typeof stdioCopy.resolveAttachments).toBe('function')
    expect(stdioCopy.renderHtmlBody('a\n\nb')).toBe(renderHtmlBody('a\n\nb'))
  })
})

describe('paubox-email attachments pass-through', () => {
  type HttpConfig = Parameters<HttpRequest>[0]
  function fakeHttp() {
    const calls: HttpConfig[] = []
    const fn: HttpRequest = async (config) => {
      calls.push(config)
      return { status: 200, data: { sourceTrackingId: 'trk_1', data: 'Service OK' } }
    }
    return { fn, calls }
  }
  const base = {
    from: 'hg@paubox.com',
    to: ['a@example.com'],
    subject: 'Hi',
    textContent: 'Body',
    htmlContent: '<p>Body</p>',
  }
  const attachment = { fileName: 'report.pdf', contentType: 'application/pdf', content: PDF_B64 }

  it('sendEmail sends an empty attachments array when none are given', async () => {
    const { fn, calls } = fakeHttp()
    await sendEmail('key', base, fn)
    const body = calls[0].data as { data: { message: { attachments: unknown } } }
    expect(body.data.message.attachments).toEqual([])
  })

  it('sendEmail forwards attachments verbatim in the message payload', async () => {
    const { fn, calls } = fakeHttp()
    await sendEmail('key', { ...base, attachments: [attachment] }, fn)
    const body = calls[0].data as { data: { message: { attachments: unknown } } }
    expect(body.data.message.attachments).toEqual([attachment])
  })

  // The Rust Email API (which already serves /schedule) refused "cc": null with a 400,
  // so empty cc/bcc are left out rather than sent as null.
  it.each([
    ['sendEmail', (fn: HttpRequest) => sendEmail('key', base, fn)],
    ['scheduleEmail', (fn: HttpRequest) => scheduleEmail('key', { ...base, scheduledAt: '2026-09-11T18:00:00Z' }, fn)],
  ])('%s leaves cc and bcc out when none are given', async (_name, call) => {
    const { fn, calls } = fakeHttp()
    await call(fn)
    const message = (calls[0].data as { data: { message: Record<string, unknown> } }).data.message
    expect(message).not.toHaveProperty('cc')
    expect(message).not.toHaveProperty('bcc')
    expect(JSON.stringify(calls[0].data)).not.toContain('"cc":null')
  })

  it('scheduleEmail leaves out empty cc/bcc arrays and sends non-empty ones', async () => {
    const { fn, calls } = fakeHttp()
    await scheduleEmail('key', { ...base, cc: [], bcc: ['b@example.com'], scheduledAt: '2026-09-11T18:00:00Z' }, fn)
    const message = (calls[0].data as { data: { message: Record<string, unknown> } }).data.message
    expect(message).not.toHaveProperty('cc')
    expect(message.bcc).toEqual(['b@example.com'])
  })

  it('sendEmail sends cc when given', async () => {
    const { fn, calls } = fakeHttp()
    await sendEmail('key', { ...base, cc: ['c@example.com'] }, fn)
    const message = (calls[0].data as { data: { message: Record<string, unknown> } }).data.message
    expect(message.cc).toEqual(['c@example.com'])
    expect(message).not.toHaveProperty('bcc')
  })

  it('sendEmail sends no Idempotency-Key or externalId unless given', async () => {
    const { fn, calls } = fakeHttp()
    await sendEmail('key', base, fn)
    expect(calls[0].headers).not.toHaveProperty('Idempotency-Key')
    expect((calls[0].data as { data: { message: Record<string, unknown> } }).data.message).not.toHaveProperty('externalId')
  })

  it('sendEmail sends the Idempotency-Key header and externalId when given', async () => {
    const { fn, calls } = fakeHttp()
    await sendEmail('key', { ...base, idempotencyKey: 'wf-8812-551-3', externalId: 'ghl:contact:551' }, fn)
    expect(calls[0].headers).toMatchObject({
      'Idempotency-Key': 'wf-8812-551-3',
      Authorization: 'Bearer key',
    })
    const message = (calls[0].data as { data: { message: Record<string, unknown> } }).data.message
    expect(message.externalId).toBe('ghl:contact:551')
  })

  it('sendEmail reports the error details, e.g. a reused Idempotency-Key', async () => {
    const fn: HttpRequest = async () => ({
      status: 422,
      data: {
        errors: [
          {
            code: 422,
            title: 'Unprocessable Entity',
            details: 'Idempotency-Key was already used with a different request',
          },
        ],
      },
    })
    await expect(sendEmail('key', { ...base, idempotencyKey: 'k' }, fn)).rejects.toThrow(
      'Paubox Email API error (HTTP 422): Unprocessable Entity - Idempotency-Key was already used with a different request',
    )
  })

  it('scheduleEmail forwards attachments too', async () => {
    const { fn, calls } = fakeHttp()
    await scheduleEmail('key', { ...base, attachments: [attachment], scheduledAt: '2026-09-11T18:00:00Z' }, fn)
    const body = calls[0].data as { data: { message: { attachments: unknown }; scheduled_at: string } }
    expect(body.data.message.attachments).toEqual([attachment])
    expect(body.data.scheduled_at).toBe('2026-09-11T18:00:00Z')
  })
})

describe('isPrivateAddress', () => {
  it('flags loopback, RFC1918, link-local, CGNAT, multicast and IPv6 private ranges', () => {
    for (const ip of ['127.0.0.1', '10.1.2.3', '172.16.0.1', '172.31.255.255', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '224.0.0.1', '::1', 'fe80::1', 'fd00::1', '::ffff:10.0.0.1']) {
      expect(isPrivateAddress(ip)).toBe(true)
    }
  })
  it('allows public addresses', () => {
    for (const ip of ['8.8.8.8', '172.32.0.1', '100.128.0.1', '2606:4700::1111']) {
      expect(isPrivateAddress(ip)).toBe(false)
    }
  })
})

describe('resolveAttachments (url form)', () => {
  const PDF = Buffer.from('%PDF-1.4 fake pdf bytes')
  const publicLookup = async () => ['93.184.216.34']
  const privateLookup = async () => ['10.0.0.5']

  function fakeFetch(responses: Record<string, () => Response>) {
    const calls: string[] = []
    const fn = (async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      calls.push(url)
      const make = responses[url]
      if (!make) return new Response('not found', { status: 404 })
      return make()
    }) as unknown as typeof fetch
    return { fn, calls }
  }

  it('downloads a url attachment, base64-encodes it and infers name and type', async () => {
    const { fn, calls } = fakeFetch({
      'https://example.com/files/Report-2026.pdf': () =>
        new Response(PDF, { status: 200, headers: { 'content-type': 'application/pdf; charset=binary' } }),
    })
    const out = await resolveAttachments([{ url: 'https://example.com/files/Report-2026.pdf' }], { fetch: fn, lookup: publicLookup })
    expect(calls).toEqual(['https://example.com/files/Report-2026.pdf'])
    expect(out).toEqual([{ fileName: 'Report-2026.pdf', contentType: 'application/pdf', content: PDF.toString('base64') }])
  })

  it('lets the caller override fileName and contentType', async () => {
    const { fn } = fakeFetch({ 'https://example.com/x': () => new Response(PDF, { status: 200 }) })
    const [out] = await resolveAttachments([{ url: 'https://example.com/x', fileName: 'openings.pdf', contentType: 'application/pdf' }], { fetch: fn, lookup: publicLookup })
    expect(out.fileName).toBe('openings.pdf')
    expect(out.contentType).toBe('application/pdf')
  })

  it('follows a redirect to another public host, re-validating it', async () => {
    const { fn, calls } = fakeFetch({
      'https://a.example.com/f.pdf': () => new Response(null, { status: 302, headers: { location: 'https://b.example.com/f.pdf' } }),
      'https://b.example.com/f.pdf': () => new Response(PDF, { status: 200, headers: { 'content-type': 'application/pdf' } }),
    })
    const [out] = await resolveAttachments([{ url: 'https://a.example.com/f.pdf' }], { fetch: fn, lookup: publicLookup })
    expect(calls).toEqual(['https://a.example.com/f.pdf', 'https://b.example.com/f.pdf'])
    expect(out.content).toBe(PDF.toString('base64'))
  })

  it('rejects http, credentials in the URL, localhost, and hosts that resolve to private addresses', async () => {
    const { fn } = fakeFetch({})
    await expect(resolveAttachments([{ url: 'http://example.com/f.pdf' }], { fetch: fn, lookup: publicLookup })).rejects.toThrow('must use https')
    await expect(resolveAttachments([{ url: 'https://user:pw@example.com/f.pdf' }], { fetch: fn, lookup: publicLookup })).rejects.toThrow('credentials')
    await expect(resolveAttachments([{ url: 'https://localhost/f.pdf' }], { fetch: fn, lookup: publicLookup })).rejects.toThrow('public host')
    await expect(resolveAttachments([{ url: 'https://internal.example.com/f.pdf' }], { fetch: fn, lookup: privateLookup })).rejects.toThrow('public host')
  })

  it('rejects a redirect that lands on a private address', async () => {
    const lookup = async (h: string) => (h === 'a.example.com' ? ['93.184.216.34'] : ['169.254.169.254'])
    const { fn } = fakeFetch({
      'https://a.example.com/f.pdf': () => new Response(null, { status: 302, headers: { location: 'https://meta.example.com/' } }),
    })
    await expect(resolveAttachments([{ url: 'https://a.example.com/f.pdf' }], { fetch: fn, lookup })).rejects.toThrow('public host')
  })

  it('surfaces non-2xx responses and empty bodies as errors', async () => {
    const { fn } = fakeFetch({
      'https://example.com/missing.pdf': () => new Response('nope', { status: 404 }),
      'https://example.com/empty.pdf': () => new Response(new Uint8Array(0), { status: 200 }),
    })
    await expect(resolveAttachments([{ url: 'https://example.com/missing.pdf' }], { fetch: fn, lookup: publicLookup })).rejects.toThrow('HTTP 404')
    await expect(resolveAttachments([{ url: 'https://example.com/empty.pdf' }], { fetch: fn, lookup: publicLookup })).rejects.toThrow('empty body')
  })

  it('enforces the size budget from Content-Length before downloading', async () => {
    const { fn } = fakeFetch({
      'https://example.com/huge.pdf': () => new Response(PDF, { status: 200, headers: { 'content-length': String(26 * 1024 * 1024) } }),
    })
    await expect(resolveAttachments([{ url: 'https://example.com/huge.pdf' }], { fetch: fn, lookup: publicLookup })).rejects.toThrow('25 MB')
  })

  it('requires exactly one of content or url', async () => {
    await expect(resolveAttachments([{ fileName: 'x.pdf', contentType: 'application/pdf' }])).rejects.toThrow('exactly one of content or url')
    await expect(resolveAttachments([{ fileName: 'x.pdf', contentType: 'application/pdf', content: 'QQ==', url: 'https://example.com/x' }])).rejects.toThrow('exactly one of content or url')
  })

  it('mixes inline and url attachments in one call without touching the network for inline ones', async () => {
    const { fn, calls } = fakeFetch({ 'https://example.com/b.pdf': () => new Response(PDF, { status: 200, headers: { 'content-type': 'application/pdf' } }) })
    const out = await resolveAttachments(
      [{ fileName: 'a.txt', contentType: 'text/plain', content: Buffer.from('hi').toString('base64') }, { url: 'https://example.com/b.pdf' }],
      { fetch: fn, lookup: publicLookup },
    )
    expect(out.map((a) => a.fileName)).toEqual(['a.txt', 'b.pdf'])
    expect(calls).toEqual(['https://example.com/b.pdf'])
  })
})
