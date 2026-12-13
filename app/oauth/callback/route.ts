import * as Sentry from '@sentry/nextjs'
import { type NextRequest } from 'next/server'
import { connectionsConfig, redeemConnection } from '../../../lib/iam-connections'
import { openSignIn, signAuthCode } from '../../../lib/oauth-jwt'
import { getPublicOrigin } from '../../../lib/origin'
import {
  redeemGrant,
  SIGN_IN_COOKIE,
  signInCookie,
  signInConfig,
} from '../../../lib/paubox-sign-in'

// next.paubox.com sends the browser here after the approval page, with
// `?code&state` or `?error=access_denied&state`. While connection tokens are on
// it may add `connection_code` (ADR-054), and `code` (the API key's) may be
// missing: a non-admin's or a read-only approval gets a connection alone.
export async function GET(request: NextRequest) {
  const params = new URL(request.url).searchParams
  const config = signInConfig()
  const cookie = request.cookies.get(SIGN_IN_COOKIE)?.value
  const flow = config && cookie ? await openSignIn(cookie) : null
  const clearCookie = signInCookie('', 0)

  // Without a matching cookie we can't tell where to send the user, and a
  // code we didn't start must not be redeemed.
  if (!config || !flow || params.get('state') !== flow.state) {
    return new Response('Sign-in expired. Return to your app and connect again.', {
      status: 400,
      headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Set-Cookie': clearCookie },
    })
  }

  const target = new URL(flow.redirectUri)
  if (flow.clientState) target.searchParams.set('state', flow.clientState)
  target.searchParams.set('iss', getPublicOrigin(request))

  const grant = params.get('code')
  const connectionCode = connectionsConfig() ? params.get('connection_code') : null
  if (!grant && !connectionCode) {
    target.searchParams.set('error', params.get('error') === 'access_denied' ? 'access_denied' : 'server_error')
  } else {
    try {
      // The key first: if it fails, the connection code is never redeemed and lapses at IAM.
      const apiKey = grant ? await redeemGrant(config, grant, flow.verifier) : undefined
      const connection = connectionCode
        ? await redeemConnection(config, connectionCode, flow.verifier).catch((err) => {
            // Losing the connection must never cost the user the key: with one, it is only reported.
            if (!apiKey) throw err
            Sentry.captureException(err)
            return undefined
          })
        : undefined
      const code = await signAuthCode({
        apiKey,
        connection,
        codeChallenge: flow.codeChallenge,
        redirectUri: flow.redirectUri,
      })
      target.searchParams.set('code', code)
    } catch (err) {
      Sentry.captureException(err)
      target.searchParams.set('error', 'server_error')
      target.searchParams.set('error_description', 'Paubox could not finish signing you in. Connect again.')
    }
  }

  return new Response(null, {
    status: 302,
    headers: {
      Location: target.toString(),
      'Set-Cookie': clearCookie,
      'Cache-Control': 'no-store',
      'Referrer-Policy': 'no-referrer',
    },
  })
}
