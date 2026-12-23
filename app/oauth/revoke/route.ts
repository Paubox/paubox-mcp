import { revokeAuthorizedApp } from '../../../lib/iam-keys'
import { isConnectionToken, revokeConnection } from '../../../lib/iam-connections'
import { keyInToken } from '../../../lib/oauth-jwt'
import { signInConfig } from '../../../lib/paubox-sign-in'

async function revoke(credential: string): Promise<'done' | 'failed'> {
  if (!isConnectionToken(credential)) return revokeAuthorizedApp(credential)
  const config = signInConfig()
  return config ? revokeConnection(config, credential) : 'done'
}

const NO_STORE_HEADERS = { 'Cache-Control': 'no-store', 'Pragma': 'no-cache' } as const

// RFC 7009 token revocation. Disconnecting revokes the authorized app whose key
// the token holds (ADR-054 §6), which deletes the key, so the client's other
// token stops working too. Our tokens are stateless, so nothing else is kept.
export async function POST(request: Request) {
  const token = new URLSearchParams(await request.text().catch(() => '')).get('token')
  if (!token) {
    return Response.json(
      { error: 'invalid_request', error_description: 'Missing token' },
      { status: 400, headers: NO_STORE_HEADERS },
    )
  }
  const credential = await keyInToken(token)
  // RFC 7009 §2.2.1: 503 tells the client the token may still be valid, so it can retry.
  if (credential && (await revoke(credential)) === 'failed') {
    return Response.json(
      { error: 'temporarily_unavailable', error_description: 'Paubox could not revoke this connection. Try again.' },
      { status: 503, headers: { ...NO_STORE_HEADERS, 'Retry-After': '30' } },
    )
  }
  // RFC 7009 §2.2: an invalid or unknown token is answered 200 too.
  return new Response(null, { status: 200, headers: NO_STORE_HEADERS })
}
