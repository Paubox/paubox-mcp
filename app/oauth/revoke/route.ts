import * as Sentry from '@sentry/nextjs'
import { connectionsConfig, revokeConnection } from '../../../lib/iam-connections'
import { consumeRefreshToken, verifyAccessToken } from '../../../lib/oauth-jwt'

const NO_STORE_HEADERS = { 'Cache-Control': 'no-store', 'Pragma': 'no-cache' } as const

// RFC 7009, advertised only while connection tokens are on (ADR-054 §8). Our own
// tokens are stateless and can't be revoked: ending the IAM connection inside
// them ends the session at its next refresh. A key-only token has nothing to end.
export async function POST(request: Request) {
  const config = connectionsConfig()
  if (!config) return new Response('Not Found', { status: 404 })

  const token = new URLSearchParams(await request.text().catch(() => '')).get('token')
  if (!token) {
    return Response.json(
      { error: 'invalid_request', error_description: 'Missing token' },
      { status: 400, headers: NO_STORE_HEADERS },
    )
  }

  const iamToken =
    (await verifyAccessToken(token).catch(() => null))?.connectionToken ??
    (await consumeRefreshToken(token))?.connectionRefreshToken
  if (iamToken) {
    try {
      await revokeConnection(config, iamToken)
    } catch (err) {
      Sentry.captureException(err)
      // RFC 7009 §2.2.1: the client should retry later.
      return Response.json(
        { error: 'temporarily_unavailable', error_description: 'Paubox could not end the connection. Try again shortly.' },
        { status: 503, headers: NO_STORE_HEADERS },
      )
    }
  }
  return new Response(null, { status: 200, headers: NO_STORE_HEADERS })
}
