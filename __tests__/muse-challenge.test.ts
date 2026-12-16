import { GET } from '../app/.well-known/muse-challenge/[token]/route'

const call = (token: string) =>
  GET(new Request(`https://mcp.paubox.com/.well-known/muse-challenge/${token}`), {
    params: Promise.resolve({ token }),
  })

describe('/.well-known/muse-challenge/[token]', () => {
  const saved = process.env.MUSE_CHALLENGE
  afterEach(() => {
    if (saved === undefined) delete process.env.MUSE_CHALLENGE
    else process.env.MUSE_CHALLENGE = saved
  })

  it('serves the challenge as plain text for the matching token', async () => {
    process.env.MUSE_CHALLENGE = '  abc123  '
    const res = await call('abc123')
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toMatch(/^text\/plain/)
    expect(await res.text()).toBe('muse-challenge=abc123')
  })

  it('answers 404 for any other token', async () => {
    process.env.MUSE_CHALLENGE = 'abc123'
    expect((await call('other')).status).toBe(404)
  })

  it('answers 404 when no token is set', async () => {
    delete process.env.MUSE_CHALLENGE
    expect((await call('abc123')).status).toBe(404)
  })
})
