import { revokeAuthorizedApp } from '../../../lib/iam-keys'
import { keyInToken } from '../../../lib/oauth-jwt'
import { readCappedBody } from '../../../lib/read-capped-body'

const NO_STORE_HEADERS = { 'Cache-Control': 'no-store', 'Pragma': 'no-cache' } as const

// A revocation request is one form-encoded token of a few hundred bytes. The
// endpoint needs no credentials, so cap the body rather than buffer whatever
// an anonymous caller sends.
const MAX_BODY_BYTES = 16 * 1024

function tooLarge(): Response {
  return Response.json(
    { error: 'invalid_request', error_description: 'Request body too large' },
    { status: 413, headers: NO_STORE_HEADERS },
  )
}

// RFC 7009 token revocation. Disconnecting revokes the authorized app whose key
// the token holds (ADR-054 §6), which deletes the key, so the client's other
// token stops working too. Our tokens are stateless, so nothing else is kept.
export async function POST(request: Request) {
  const body = await readCappedBody(request, MAX_BODY_BYTES).catch(() => '')
  if (body === null) return tooLarge()
  const token = new URLSearchParams(body).get('token')
  if (!token) {
    return Response.json(
      { error: 'invalid_request', error_description: 'Missing token' },
      { status: 400, headers: NO_STORE_HEADERS },
    )
  }
  const apiKey = await keyInToken(token)
  // RFC 7009 §2.2.1: 503 tells the client the token may still be valid, so it can retry.
  if (apiKey && (await revokeAuthorizedApp(apiKey)) === 'failed') {
    return Response.json(
      { error: 'temporarily_unavailable', error_description: 'Paubox could not revoke this connection. Try again.' },
      { status: 503, headers: { ...NO_STORE_HEADERS, 'Retry-After': '30' } },
    )
  }
  // RFC 7009 §2.2: an invalid or unknown token is answered 200 too.
  return new Response(null, { status: 200, headers: NO_STORE_HEADERS })
}
