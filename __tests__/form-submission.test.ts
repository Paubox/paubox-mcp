import {
  SubmissionResponse,
  isCaptchaRequired,
  submitWithKeyIfRequired,
} from '../src/form-submission'

const REQUIRED: SubmissionResponse = { status: 422, data: { message: 'x', code: 'captcha_required' } }
const STORED: SubmissionResponse = { status: 201, data: '' }

async function submit(answers: SubmissionResponse[], apiKey?: string) {
  const sent: Record<string, string>[] = []
  const response = await submitWithKeyIfRequired(async (headers) => {
    sent.push(headers)
    return answers[sent.length - 1]
  }, apiKey)
  return { response, sent }
}

describe('submitWithKeyIfRequired', () => {
  it('never sends the key to a form that takes the response without it', async () => {
    expect(await submit([STORED], 'pk_key')).toEqual({ response: STORED, sent: [{}] })
  })

  it('sends the key once a form requires hCaptcha', async () => {
    const { response, sent } = await submit([REQUIRED, STORED], ' pk_key ')
    expect(response).toBe(STORED)
    expect(sent).toEqual([{}, { Authorization: 'Bearer pk_key' }])
  })

  it('gives up after a key that cannot access the form', async () => {
    const { response, sent } = await submit([REQUIRED, REQUIRED], 'pk_key')
    expect(isCaptchaRequired(response)).toBe(true)
    expect(sent).toHaveLength(2)
  })

  it.each([undefined, '', '  '])('does not try again without a key (%j)', async (apiKey) => {
    const { response, sent } = await submit([REQUIRED], apiKey)
    expect(isCaptchaRequired(response)).toBe(true)
    expect(sent).toHaveLength(1)
  })

  it.each<SubmissionResponse>([
    { status: 422, data: { code: 'captcha_failed' } },
    { status: 422, data: null },
    { status: 422, data: 'plain text' },
    { status: 404, data: { code: 'captcha_required' } },
    { status: 500, data: {} },
  ])('does not send the key after any other answer: %j', async (answer) => {
    const { response, sent } = await submit([answer], 'pk_key')
    expect(response).toBe(answer)
    expect(sent).toEqual([{}])
  })
})
