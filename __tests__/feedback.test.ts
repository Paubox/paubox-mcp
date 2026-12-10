import { jest } from '@jest/globals'
import {
  DEFAULT_FEEDBACK_URL,
  RATE_LIMIT_MAX,
  allowRequest,
  emailSinkFromEnv,
  formatFeedback,
  handleFeedbackRequest,
  postFeedback,
  resetRateLimit,
  resolveFeedbackUrl,
  scrubText,
  setFeedbackSink,
  submitFeedback,
  validateFeedback,
  type FeedbackPayload,
} from '../lib/feedback'

const valid = {
  category: 'docs',
  message: 'The forms auth page says Token token=, but the API wants Bearer.',
  source: 'cli',
  client_version: '2.1.1',
}

function feedbackRequest(body: unknown, headers: Record<string, string> = {}) {
  return new Request('http://localhost/api/feedback', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-forwarded-for': '203.0.113.7', ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  })
}

describe('scrubText', () => {
  it.each([
    ['send to jane.doe@clinic.org failed', 'send to [email] failed'],
    ['SSN 123-45-6789 in the body', 'SSN [ssn] in the body'],
    ['DOB 1984-03-17 and appt 3/4/2027', 'DOB [date] and appt [date]'],
    ['call (808) 555-1234 or 808.555.1234', 'call [phone] or [phone]'],
    ['MRN 00482913 rejected', 'MRN [number] rejected'],
    ['key pk_live_abcdefghijklmnopqrstuvwxyz0123456789 leaked', 'key [token] leaked'],
  ])('redacts %s', (input, expected) => {
    expect(scrubText(input)).toBe(expected)
  })

  it('keeps docs links but drops their query strings and fragments', () => {
    expect(scrubText('See https://docs.paubox.com/forms/authentication?email=a@b.co#top.')).toBe(
      'See https://docs.paubox.com/forms/authentication.'
    )
  })

  it('redacts URLs that carry credentials', () => {
    expect(scrubText('https://user:pw@example.com/x')).toBe('[url]')
  })

  it('leaves ordinary text and version numbers alone', () => {
    const text = 'send_secure_email returned 422 on version 2.1.2'
    expect(scrubText(text)).toBe(text)
  })
})

describe('validateFeedback', () => {
  it('accepts a minimal payload and scrubs the message', () => {
    const result = validateFeedback({ ...valid, message: 'Bounce for bob@example.com was not reported' })
    expect(result).toEqual({
      ok: true,
      payload: { ...valid, message: 'Bounce for [email] was not reported' },
    })
  })

  it('reports every problem at once', () => {
    const result = validateFeedback({ category: 'rant', message: 'short', source: 'web', client_version: '' })
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.errors).toHaveLength(4)
  })

  it('rejects free text smuggled into identifier fields', () => {
    const result = validateFeedback({
      ...valid,
      tool: 'patient Jane Doe',
      request_id: 'not-an-id',
      error_code: 'see bob@example.com',
    })
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.errors.join(' ')).toMatch(/request_id/)
      expect(result.errors.join(' ')).toMatch(/error_code/)
    }
  })

  it('normalizes doc_url and keeps valid optional fields', () => {
    const result = validateFeedback({
      ...valid,
      tool: 'forms submit',
      doc_url: 'https://docs.paubox.com/forms/index?x=1',
      request_id: 'pbcli-123e4567-e89b-12d3-a456-426614174000',
      error_code: 'ValidationError',
      agent: 'claude-code',
    })
    expect(result.ok && result.payload).toMatchObject({
      tool: 'forms submit',
      doc_url: 'https://docs.paubox.com/forms/index',
      request_id: 'pbcli-123e4567-e89b-12d3-a456-426614174000',
    })
  })

  it('rejects a non-https doc_url', () => {
    expect(validateFeedback({ ...valid, doc_url: 'http://docs.paubox.com' }).ok).toBe(false)
  })
})

describe('resolveFeedbackUrl', () => {
  it('defaults to the hosted endpoint', () => {
    expect(resolveFeedbackUrl({})).toBe(DEFAULT_FEEDBACK_URL)
  })
  it('honors an https override', () => {
    expect(resolveFeedbackUrl({ PAUBOX_FEEDBACK_URL: 'https://staging.paubox.net/api/feedback' })).toBe(
      'https://staging.paubox.net/api/feedback'
    )
  })
  it('ignores a plain-http override to a remote host', () => {
    expect(resolveFeedbackUrl({ PAUBOX_FEEDBACK_URL: 'http://evil.example/api' })).toBe(DEFAULT_FEEDBACK_URL)
  })
})

describe('formatFeedback', () => {
  it('includes identifiers and a Graylog hint', () => {
    const text = formatFeedback('pbfb-1', {
      ...(valid as FeedbackPayload),
      request_id: 'pbcli-123e4567-e89b-12d3-a456-426614174000',
    })
    expect(text).toContain('Feedback ID: pbfb-1')
    expect(text).toContain('request_id:"pbcli-123e4567-e89b-12d3-a456-426614174000"')
  })
})

describe('postFeedback', () => {
  it('returns the feedback id on 202', async () => {
    const fetchImpl = jest.fn().mockResolvedValue(
      new Response(JSON.stringify({ feedback_id: 'pbfb-abc' }), { status: 202 })
    )
    await expect(postFeedback('https://x.paubox.com/api/feedback', valid as FeedbackPayload, fetchImpl)).resolves.toBe(
      'pbfb-abc'
    )
    expect(JSON.parse(fetchImpl.mock.calls[0][1].body)).toEqual(valid)
  })

  it('surfaces validation errors from the server', async () => {
    const fetchImpl = jest.fn().mockResolvedValue(
      new Response(JSON.stringify({ error: 'invalid_feedback', errors: ['message too short'] }), { status: 400 })
    )
    await expect(postFeedback('https://x', valid as FeedbackPayload, fetchImpl)).rejects.toThrow('message too short')
  })
})

describe('emailSinkFromEnv', () => {
  it('is undefined unless key, sender and recipient are all set', () => {
    expect(emailSinkFromEnv({})).toBeUndefined()
    expect(emailSinkFromEnv({ PAUBOX_FEEDBACK_API_KEY: 'k', PAUBOX_FEEDBACK_FROM: 'a@paubox.com' })).toBeUndefined()
    expect(
      typeof emailSinkFromEnv({
        PAUBOX_FEEDBACK_API_KEY: 'k',
        PAUBOX_FEEDBACK_FROM: 'a@paubox.com',
        PAUBOX_FEEDBACK_TO: 'feedback@paubox.com, eng@paubox.com',
      })
    ).toBe('function')
  })
})

describe('submitFeedback', () => {
  const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {})
  const errSpy = jest.spyOn(console, 'error').mockImplementation(() => {})
  afterEach(() => setFeedbackSink(undefined))
  afterAll(() => {
    logSpy.mockRestore()
    errSpy.mockRestore()
  })

  it('delivers scrubbed feedback and returns a pbfb- id', async () => {
    const sink = jest.fn().mockResolvedValue(undefined)
    setFeedbackSink(sink)
    const result = await submitFeedback({ ...valid, message: 'Recipient 808-555-1234 got nothing at all' })
    expect(result.ok).toBe(true)
    if (result.ok) expect(result.feedbackId).toMatch(/^pbfb-[0-9a-f-]{36}$/)
    expect(sink.mock.calls[0][1].message).toBe('Recipient [phone] got nothing at all')
  })

  it('answers 503 when delivery is not configured', async () => {
    setFeedbackSink(null)
    expect(await submitFeedback(valid)).toEqual({ ok: false, status: 503, error: 'feedback_unavailable' })
  })

  it('answers 502 when delivery fails, and never logs the message', async () => {
    setFeedbackSink(jest.fn().mockRejectedValue(new Error('upstream quoted: secret message')))
    expect(await submitFeedback(valid)).toMatchObject({ ok: false, status: 502 })
    const logged = errSpy.mock.calls.flat().join(' ')
    expect(logged).not.toContain('secret message')
    expect(logged).not.toContain(valid.message)
  })
})

describe('handleFeedbackRequest', () => {
  const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {})
  beforeEach(() => {
    resetRateLimit()
    setFeedbackSink(jest.fn().mockResolvedValue(undefined))
  })
  afterEach(() => setFeedbackSink(undefined))
  afterAll(() => logSpy.mockRestore())

  it('accepts valid feedback with 202', async () => {
    const res = await handleFeedbackRequest(feedbackRequest(valid))
    expect(res.status).toBe(202)
    expect((await res.json()).feedback_id).toMatch(/^pbfb-/)
  })

  it('rejects malformed JSON, wrong content type and oversized bodies', async () => {
    expect((await handleFeedbackRequest(feedbackRequest('{nope'))).status).toBe(400)
    expect((await handleFeedbackRequest(feedbackRequest(valid, { 'Content-Type': 'text/plain' }))).status).toBe(415)
    expect(
      (await handleFeedbackRequest(feedbackRequest({ ...valid, message: 'x'.repeat(20000) }))).status
    ).toBe(413)
  })

  it('stops reading a chunked body without Content-Length at the cap', async () => {
    const chunk = new TextEncoder().encode('x'.repeat(4096))
    let pulled = 0
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled++
        controller.enqueue(chunk)
      },
    })
    const req = new Request('http://localhost/api/feedback', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-forwarded-for': '203.0.113.8' },
      body,
      duplex: 'half',
    } as RequestInit)
    expect(req.headers.get('content-length')).toBeNull()
    expect((await handleFeedbackRequest(req)).status).toBe(413)
    expect(pulled).toBeLessThan(10)
  })

  it.each(['mcp-hosted', ' mcp-hosted ', 'mcp-hosted\n'])('does not let HTTP callers claim the hosted source (%j)', async (source) => {
    const res = await handleFeedbackRequest(feedbackRequest({ ...valid, source }))
    expect(res.status).toBe(400)
  })

  it('accepts only the application/json media type, so browsers must preflight', async () => {
    const send = (contentType: string) => handleFeedbackRequest(feedbackRequest(valid, { 'Content-Type': contentType }))
    expect((await send('text/plain; charset=application/json')).status).toBe(415)
    expect((await send('application/jsonx')).status).toBe(415)
    expect((await send('Application/JSON; charset=utf-8')).status).toBe(202)
  })

  it('rate limits per client address', async () => {
    for (let i = 0; i < RATE_LIMIT_MAX; i++) {
      expect((await handleFeedbackRequest(feedbackRequest(valid))).status).toBe(202)
    }
    const limited = await handleFeedbackRequest(feedbackRequest(valid))
    expect(limited.status).toBe(429)
    expect(limited.headers.get('retry-after')).toBe('600')
    expect((await handleFeedbackRequest(feedbackRequest(valid, { 'x-forwarded-for': '198.51.100.1' }))).status).toBe(202)
  })

  it('keys on the address the load balancer appended, not a spoofed leftmost entry', async () => {
    for (let i = 0; i < RATE_LIMIT_MAX; i++) {
      await handleFeedbackRequest(feedbackRequest(valid, { 'x-forwarded-for': `10.0.0.${i}, 203.0.113.9` }))
    }
    const spoofed = feedbackRequest(valid, { 'x-forwarded-for': '10.9.9.9, 203.0.113.9' })
    expect((await handleFeedbackRequest(spoofed)).status).toBe(429)
  })
})

describe('allowRequest', () => {
  it('lets requests through again once the window passes', () => {
    resetRateLimit()
    for (let i = 0; i < RATE_LIMIT_MAX; i++) allowRequest('k', 0)
    expect(allowRequest('k', 1)).toBe(false)
    expect(allowRequest('k', 10 * 60 * 1000 + 1)).toBe(true)
  })
})
