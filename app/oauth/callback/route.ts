import * as Sentry from '@sentry/nextjs'
import { type NextRequest } from 'next/server'
import { messagePage, redirectToClient } from '../../../lib/client-redirect'
import { checkApiKey } from '../../../lib/iam-keys'
import { redeemConnection } from '../../../lib/iam-connections'
import { type ConnectionState, openSignIn, signAuthCode } from '../../../lib/oauth-jwt'
import { getPublicOrigin } from '../../../lib/origin'
import {
  redeemGrant,
  SIGN_IN_COOKIE,
  signInCookie,
  signInConfig,
} from '../../../lib/paubox-sign-in'
import { finishVercelSignIn } from '../../../lib/vercel-flow'

// next.paubox.com sends the browser here after the approval page, with
// `?code&state` or `?error=access_denied&state`.
export async function GET(request: NextRequest) {
  const params = new URL(request.url).searchParams
  const config = signInConfig()
  const cookie = request.cookies.get(SIGN_IN_COOKIE)?.value
  const flow = config && cookie ? await openSignIn(cookie) : null
  const clearCookie = signInCookie('', 0)

  // Without a matching cookie we can't tell where to send the user, and a
  // code we didn't start must not be redeemed.
  if (!config || !flow || params.get('state') !== flow.state) {
    return messagePage(400, 'Sign-in expired', ['Return to your app and connect again.'], undefined, {
      'Set-Cookie': clearCookie,
    })
  }

  if (flow.kind === 'vercel') {
    return finishVercelSignIn(config, flow, params.get('code'), params.get('error'), {
      'Set-Cookie': clearCookie,
      'Cache-Control': 'no-store',
      'Referrer-Policy': 'no-referrer',
    })
  }

  const target = new URL(flow.redirectUri)
  if (flow.clientState) target.searchParams.set('state', flow.clientState)
  target.searchParams.set('iss', getPublicOrigin(request))

  const grant = params.get('code')
  const connectionCode = params.get('connection_code')
  if (!grant && !connectionCode) {
    target.searchParams.set('error', params.get('error') === 'access_denied' ? 'access_denied' : 'server_error')
  } else {
    try {
      let apiKey: string
      let connection: ConnectionState | undefined
      if (connectionCode) {
        const { accessToken, ...rest } = await redeemConnection(config, connectionCode, flow.verifier)
        apiKey = accessToken
        connection = rest
      } else {
        apiKey = await redeemGrant(config, grant as string, flow.verifier)
      }
      // Unread scopes are [], which lists only the credential-free tools, never everything.
      const check = await checkApiKey(apiKey)
      const code = await signAuthCode({
        apiKey,
        connection,
        codeChallenge: flow.codeChallenge,
        redirectUri: flow.redirectUri,
        scopes: check.kind === 'live' ? check.scopes : [],
      })
      target.searchParams.set('code', code)
    } catch (err) {
      Sentry.captureException(err)
      target.searchParams.set('error', 'server_error')
      target.searchParams.set('error_description', 'Paubox could not finish signing you in. Connect again.')
    }
  }

  return redirectToClient(target, flow.client, {
    'Set-Cookie': clearCookie,
    'Cache-Control': 'no-store',
    'Referrer-Policy': 'no-referrer',
  })
}
