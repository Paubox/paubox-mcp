import { errorsDetail, forbiddenMessage, FORBIDDEN_HINT, WEBHOOK_FORBIDDEN_HINT } from '../src/api-errors'
import { sendEmail, HttpRequest } from '../lib/paubox-email'
import { createWebhookClient } from '../lib/paubox-webhooks'

// Bodies as pb_email_api's V1Error renders them.
const v1Error = (code: number, title: string, details?: string) => ({
  errors: [{ code, title, ...(details === undefined ? {} : { details }) }],
})

const respond = (status: number, data: unknown): HttpRequest => async () => ({ status, data })

describe('errorsDetail', () => {
  it('prefers details over title', () => {
    expect(errorsDetail(v1Error(400, 'Bad Request', 'From domain is not verified'))).toBe(
      'From domain is not verified',
    )
  })

  it('falls back to the title when there are no details', () => {
    expect(errorsDetail(v1Error(400, 'Bad Request'))).toBe('Bad Request')
    expect(errorsDetail(v1Error(400, 'Bad Request', ''))).toBe('Bad Request')
  })

  it('is empty when an entry has neither', () => {
    expect(errorsDetail({ errors: [{ code: 400 }] })).toBe('')
    expect(errorsDetail({ errors: [] })).toBe('')
    expect(errorsDetail({ message: 'not an errors array' })).toBe('')
    expect(errorsDetail('Bad Request')).toBe('')
    expect(errorsDetail(null)).toBe('')
  })

  it('joins several entries and accepts plain strings and message/detail entries', () => {
    expect(
      errorsDetail({ errors: [{ title: 'A', details: 'first' }, 'second', { message: 'third' }, { detail: 'fourth' }] }),
    ).toBe('first; second; third; fourth')
  })
})

describe('forbiddenMessage', () => {
  it('passes the detail through and says what to check, not that the key was rejected', () => {
    const message = forbiddenMessage('Email API', 'api_customer_under_signup_hold')
    expect(message).toBe(
      `Paubox Email API refused the request (HTTP 403): api_customer_under_signup_hold. ${FORBIDDEN_HINT}`,
    )
    expect(message).not.toMatch(/rejected the API key/)
  })

  it('omits the colon when the API gave no detail, and takes a specific hint', () => {
    expect(forbiddenMessage('Webhook API', '', WEBHOOK_FORBIDDEN_HINT)).toBe(
      `Paubox Webhook API refused the request (HTTP 403). ${WEBHOOK_FORBIDDEN_HINT}`,
    )
  })

  it("does not double the API's own full stop", () => {
    expect(forbiddenMessage('Email API', 'Account is under review.')).toBe(
      `Paubox Email API refused the request (HTTP 403): Account is under review. ${FORBIDDEN_HINT}`,
    )
  })
})

describe('sendEmail errors', () => {
  const options = {
    from: 'sender@clinic.example',
    to: ['patient@example.com'],
    subject: 'Lab results for Jane',
    textContent: 'Your A1C is 6.1',
    htmlContent: '<p>Your A1C is 6.1</p>',
  }

  it("shows the API's details for an unverified sending domain instead of the title", async () => {
    const error = (await sendEmail(
      'key',
      options,
      respond(400, v1Error(400, 'Bad Request', 'From domain is not verified')),
    ).catch((e) => e)) as Error
    expect(error.message).toBe('Paubox Email API error (HTTP 400): From domain is not verified')
    expect(error.message).not.toContain('Bad Request')
    // Only what the API returned: none of the message's own fields.
    for (const value of [options.from, options.to[0], options.subject, options.textContent]) {
      expect(error.message).not.toContain(value)
    }
  })

  it('falls back to the title when the API sent no details', async () => {
    await expect(sendEmail('key', options, respond(400, v1Error(400, 'Bad Request')))).rejects.toThrow(
      /^Paubox Email API error \(HTTP 400\): Bad Request$/,
    )
  })

  it('falls back to the generic message when the API sent no body', async () => {
    await expect(sendEmail('key', options, respond(400, ''))).rejects.toThrow(
      /^Paubox Email API error \(HTTP 400\)$/,
    )
  })

  it("shows the API's own body when its entries carry neither details nor title", async () => {
    await expect(sendEmail('key', options, respond(400, { errors: [{ code: 400 }] }))).rejects.toThrow(
      /^Paubox Email API error \(HTTP 400\): \{"errors":\[\{"code":400\}\]\}$/,
    )
  })

  it('reports a 403 as a refusal with the reason, not a rejected key', async () => {
    const error = (await sendEmail(
      'key',
      options,
      respond(403, v1Error(403, 'Account Under Review', 'api_customer_under_signup_hold')),
    ).catch((e) => e)) as Error
    expect(error.message).toBe(forbiddenMessage('Email API', 'api_customer_under_signup_hold'))
    expect(error.message).not.toMatch(/rejected the API key/)
  })

  it('still reports a 401 as a rejected key, with the details', async () => {
    await expect(
      sendEmail(
        'key',
        options,
        respond(401, v1Error(401, 'Invalid Access Token', 'Access token is missing or does not match endpoint username')),
      ),
    ).rejects.toThrow(
      /^Paubox Email API rejected the API key \(HTTP 401\): Access token is missing or does not match endpoint username$/,
    )
  })
})

describe('webhook client errors', () => {
  const list = (status: number, data: unknown): Promise<Error> =>
    createWebhookClient({ apiKey: 'key', http: respond(status, data) })
      .listWebhookEndpoints()
      .then(
        () => {
          throw new Error('expected the call to reject')
        },
        (e: Error) => e,
      )

  it("keeps the service's own message", async () => {
    expect((await list(422, { message: 'target_url must be https' })).message).toBe(
      'Paubox Webhook API error (HTTP 422): target_url must be https',
    )
  })

  it('prefers details over title in an errors array', async () => {
    expect((await list(422, v1Error(422, 'Unprocessable Entity', 'unknown event'))).message).toBe(
      'Paubox Webhook API error (HTTP 422): unknown event',
    )
  })

  it('falls back to the title, then the generic message', async () => {
    expect((await list(422, v1Error(422, 'Unprocessable Entity'))).message).toBe(
      'Paubox Webhook API error (HTTP 422): Unprocessable Entity',
    )
    expect((await list(500, {})).message).toBe('Paubox Webhook API error (HTTP 500)')
  })

  it('reports a 403 as an event-scope refusal, not a rejected key', async () => {
    const error = await list(403, { message: 'not scoped for email.inbound.received' })
    expect(error.message).toBe(
      `Paubox Webhook API refused the request (HTTP 403): not scoped for email.inbound.received. ${WEBHOOK_FORBIDDEN_HINT}`,
    )
    expect(error.message).not.toMatch(/rejected the API key/)
  })

  it('still reports a 401 as a rejected key', async () => {
    expect((await list(401, {})).message).toBe('Paubox Webhook API rejected the API key (HTTP 401).')
  })
})
