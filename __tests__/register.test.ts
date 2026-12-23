import { jest } from '@jest/globals'
import { POST } from '../app/register/route'

const REGISTER_URL = 'http://127.0.0.1/register'

function registerRequest(body?: string) {
  return new Request(REGISTER_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    ...(body === undefined ? {} : { body }),
  })
}

describe('POST /register', () => {
  it('issues a client and echoes the metadata it was sent', async () => {
    const res = await POST(
      registerRequest(
        JSON.stringify({ redirect_uris: ['http://127.0.0.1:3000/callback'], client_name: 'Test client', scope: 'mcp' })
      )
    )
    expect(res.status).toBe(201)
    const body = await res.json()
    expect(typeof body.client_id).toBe('string')
    expect(body.redirect_uris).toEqual(['http://127.0.0.1:3000/callback'])
    expect(body.client_name).toBe('Test client')
    expect(body.scope).toBe('mcp')
  })

  it('still issues a client for an empty or malformed body', async () => {
    for (const body of [undefined, '', '{nope']) {
      const res = await POST(registerRequest(body))
      expect(res.status).toBe(201)
      expect((await res.json()).redirect_uris).toBeUndefined()
    }
  })

  it('accepts a body just under the cap', async () => {
    const name = 'x'.repeat(16 * 1024 - 100)
    const res = await POST(registerRequest(JSON.stringify({ client_name: name })))
    expect(res.status).toBe(201)
    expect((await res.json()).client_name).toBe(name)
  })

  it('refuses an oversized body with 413', async () => {
    const res = await POST(
      registerRequest(JSON.stringify({ redirect_uris: Array(5000).fill('http://127.0.0.1:3000/callback') }))
    )
    expect(res.status).toBe(413)
    const body = await res.json()
    expect(body.error).toBe('invalid_client_metadata')
    expect(body.redirect_uris).toBeUndefined()
  })

  it('refuses a declared oversized Content-Length without reading the body', async () => {
    const getReader = jest.fn()
    const req = {
      headers: new Headers({ 'content-type': 'application/json', 'content-length': String(500 * 1024 * 1024) }),
      body: { getReader },
    } as unknown as Request
    const res = await POST(req)
    expect(res.status).toBe(413)
    expect(getReader).not.toHaveBeenCalled()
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
    const req = new Request(REGISTER_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body,
      duplex: 'half',
    } as RequestInit)
    expect(req.headers.get('content-length')).toBeNull()
    expect((await POST(req)).status).toBe(413)
    expect(pulled).toBeLessThan(10)
  })
})
