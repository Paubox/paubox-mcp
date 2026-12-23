// /oauth/token is unauthenticated, so it reads at most 16 KB of body: a larger
// one is refused with 413 before it is buffered or parsed. The route is called
// directly, with no server; a body under the cap with an unknown grant type
// gets its ordinary 400 without reaching IAM.
import { POST } from '../app/oauth/token/route'
import { readCappedBody } from '../lib/read-capped-body'

const CAP = 16 * 1024
const encoder = new TextEncoder()

// Serves the chunks one read at a time and counts them. highWaterMark 0: nothing
// is pulled until the reader asks.
function chunkedBody(chunks: Uint8Array[]) {
  const counter = { pulled: 0 }
  let next = 0
  const stream = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        if (next === chunks.length) return controller.close()
        counter.pulled++
        controller.enqueue(chunks[next++])
      },
    },
    { highWaterMark: 0 },
  )
  return { stream, counter }
}

function postRequest(body: ReadableStream<Uint8Array>, headers: Record<string, string> = {}): Request {
  // A stream body needs duplex: 'half'.
  return new Request('http://127.0.0.1/oauth/token', { method: 'POST', headers, body, duplex: 'half' } as RequestInit)
}

describe('/oauth/token body limit', () => {
  it('refuses a declared Content-Length over 16 KB without reading the body', async () => {
    const { stream, counter } = chunkedBody([encoder.encode('grant_type=refresh_token')])

    const res = await POST(postRequest(stream, { 'content-length': String(CAP + 1) }))

    expect(res.status).toBe(413)
    expect(res.headers.get('cache-control')).toBe('no-store')
    expect(await res.json()).toEqual({ error: 'invalid_request', error_description: 'Request body too large' })
    expect(counter.pulled).toBe(0)
  })

  it('stops reading a chunked body with no Content-Length once it passes 16 KB', async () => {
    const kb = new Uint8Array(1024).fill(0x61)
    // 1 MB offered; the route must stop at the 17th KB.
    const { stream, counter } = chunkedBody(Array.from({ length: 1024 }, () => kb))

    const res = await POST(postRequest(stream))

    expect(res.status).toBe(413)
    expect(counter.pulled).toBeLessThan(32)
  })

  it('still parses a body of exactly 16 KB', async () => {
    const prefix = 'grant_type=nope&pad='
    const body = encoder.encode(prefix + 'a'.repeat(CAP - prefix.length))
    const { stream } = chunkedBody([body.subarray(0, 5000), body.subarray(5000)])

    const res = await POST(postRequest(stream))

    expect(res.status).toBe(400)
    expect((await res.json()).error).toBe('unsupported_grant_type')
  })
})

describe('readCappedBody', () => {
  it('decodes UTF-8 split across chunks and drops a BOM, as request.text() does', async () => {
    const bytes = encoder.encode('﻿café ✓')
    const { stream } = chunkedBody([bytes.subarray(0, 5), bytes.subarray(5)])

    expect(await readCappedBody(postRequest(stream), CAP)).toBe('café ✓')
  })

  it('returns an empty string for a request with no body', async () => {
    expect(await readCappedBody(new Request('http://127.0.0.1/', { method: 'POST' }), CAP)).toBe('')
  })
})
