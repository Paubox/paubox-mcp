import { type NextRequest } from 'next/server'
import { messagePage } from '../../../lib/client-redirect'
import { sealVercelSession, SIGN_IN_TTL_SECONDS } from '../../../lib/oauth-jwt'
import { getPublicOrigin } from '../../../lib/origin'
import { newPkcePair, newState, signInConfig } from '../../../lib/paubox-sign-in'
import { INSTALLATION_ID, vercelConfig, vercelSignInUrl } from '../../../lib/vercel'
import { vercelCookie } from '../../../lib/vercel-flow'

// The integration's Configuration URL. Vercel sends only `?configurationId`, which anyone
// could type, so Sign in with Vercel must prove the visitor manages that installation first.
export async function GET(request: NextRequest) {
  const config = vercelConfig()
  if (!config || !signInConfig()) {
    return messagePage(404, 'Not Available', ['The Paubox integration for Vercel is not set up here.'])
  }
  const installationId = new URL(request.url).searchParams.get('configurationId') ?? ''
  if (!INSTALLATION_ID.test(installationId)) {
    return messagePage(400, 'Link Not Valid', ['Open Configure from the Paubox integration in Vercel.'])
  }
  const pkce = newPkcePair()
  const state = newState()
  const session = await sealVercelSession({ installationId, verified: false, next: null, verifier: pkce.verifier, state })
  const callback = `${getPublicOrigin(request)}/vercel/configure/callback`
  return new Response(null, {
    status: 302,
    headers: {
      Location: vercelSignInUrl(config, callback, pkce.challenge, state),
      'Set-Cookie': vercelCookie(session, SIGN_IN_TTL_SECONDS),
      'Cache-Control': 'no-store',
    },
  })
}
