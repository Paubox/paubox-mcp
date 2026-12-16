import { GET } from '../app/.well-known/openai-apps-challenge/route'

describe('/.well-known/openai-apps-challenge', () => {
  const saved = process.env.OPENAI_APPS_CHALLENGE
  afterEach(() => {
    if (saved === undefined) delete process.env.OPENAI_APPS_CHALLENGE
    else process.env.OPENAI_APPS_CHALLENGE = saved
  })

  it('serves the token as plain text', async () => {
    process.env.OPENAI_APPS_CHALLENGE = '  abc123  '
    const res = await GET()
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toMatch(/^text\/plain/)
    expect(await res.text()).toBe('abc123')
  })

  it('answers 404 when no token is set', async () => {
    delete process.env.OPENAI_APPS_CHALLENGE
    expect((await GET()).status).toBe(404)
  })
})
