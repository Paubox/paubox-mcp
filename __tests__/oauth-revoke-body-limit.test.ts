// /oauth/revoke needs no credentials, so it reads at most 16 KB of body: a
// larger one is refused with 413 before it is buffered or parsed. The route is
// called directly, with no server, and every call must open no connection, look
// up no host and open no file outside the repository.
import dns from 'dns'
import fs from 'fs'
import net from 'net'
import path from 'path'
import { POST } from '../app/oauth/revoke/route'

const CAP = 16 * 1024
const encoder = new TextEncoder()

type Fn = (...args: unknown[]) => unknown

// Serves the chunks one read at a time and counts them. highWaterMark 0: nothing
// is pulled until the route reads.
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

function revokeRequest(body: ReadableStream<Uint8Array>, headers: Record<string, string> = {}): Request {
  // A stream body needs duplex: 'half'.
  return new Request('http://127.0.0.1/oauth/revoke', { method: 'POST', headers, body, duplex: 'half' } as RequestInit)
}

function outsideRepo(target: unknown): boolean {
  const p = target instanceof URL ? target.href : typeof target === 'string' ? target : Buffer.isBuffer(target) ? target.toString() : ''
  if (p.startsWith('file:')) return true
  if (!path.isAbsolute(p)) return p.split(/[\\/]/).includes('..')
  const rel = path.relative(process.cwd(), p)
  return rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)
}

// Runs POST with every connect, name lookup and outside-the-repo file open
// refused and recorded.
async function callRevoke(request: Request): Promise<{ res: Response; touched: string[] }> {
  const touched: string[] = []
  const restores: Array<() => void> = []
  const stub = (target: object, name: string, refuse: (args: unknown[]) => boolean) => {
    const obj = target as Record<string, Fn>
    const original = obj[name]
    obj[name] = function (this: unknown, ...args: unknown[]) {
      if (refuse(args)) {
        touched.push(`${name}(${String(args[0])})`)
        throw new Error(`unexpected ${name}`)
      }
      return original.apply(this, args)
    }
    restores.push(() => {
      obj[name] = original
    })
  }
  stub(globalThis, 'fetch', () => true)
  stub(net.Socket.prototype, 'connect', () => true)
  stub(dns, 'lookup', () => true)
  stub(dns.promises, 'lookup', () => true)
  for (const name of ['open', 'openSync', 'readFile', 'readFileSync', 'createReadStream']) stub(fs, name, (a) => outsideRepo(a[0]))
  for (const name of ['open', 'readFile']) stub(fs.promises, name, (a) => outsideRepo(a[0]))
  try {
    return { res: await POST(request), touched }
  } finally {
    for (const restore of restores.reverse()) restore()
  }
}

describe('/oauth/revoke body limit', () => {
  it('refuses a declared Content-Length over 16 KB without reading the body', async () => {
    const { stream, counter } = chunkedBody([encoder.encode('token=x')])

    const { res, touched } = await callRevoke(revokeRequest(stream, { 'content-length': String(CAP + 1) }))

    expect(res.status).toBe(413)
    expect(res.headers.get('cache-control')).toBe('no-store')
    expect(await res.json()).toEqual({ error: 'invalid_request', error_description: 'Request body too large' })
    expect(counter.pulled).toBe(0)
    expect(touched).toEqual([])
  })

  it('stops reading a chunked body with no Content-Length once it passes 16 KB', async () => {
    const kb = new Uint8Array(1024).fill(0x61)
    // 1 MB offered; the route must stop at the 17th KB.
    const { stream, counter } = chunkedBody(Array.from({ length: 1024 }, () => kb))

    const { res, touched } = await callRevoke(revokeRequest(stream))

    expect(res.status).toBe(413)
    expect(res.headers.get('cache-control')).toBe('no-store')
    expect(counter.pulled).toBeLessThan(32)
    expect(touched).toEqual([])
  })

  it('still reads a body of exactly 16 KB sent in chunks', async () => {
    const body = encoder.encode(`token=${'a'.repeat(CAP - 'token='.length)}`)
    const { stream } = chunkedBody([body.subarray(0, 5000), body.subarray(5000, 12000), body.subarray(12000)])

    const { res, touched } = await callRevoke(revokeRequest(stream))

    // The token was read (a missing one is a 400) and is not ours: RFC 7009's 200.
    expect(res.status).toBe(200)
    expect(touched).toEqual([])
  })
})
