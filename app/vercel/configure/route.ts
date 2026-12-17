import { type NextRequest } from 'next/server'
import { messagePage } from '../../../lib/client-redirect'
import { getPublicOrigin } from '../../../lib/origin'
import { signInConfig } from '../../../lib/paubox-sign-in'
import { INSTALLATION_ID, vercelConfig } from '../../../lib/vercel'
import { startVercelSignIn } from '../../../lib/vercel-flow'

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
  return startVercelSignIn(config, getPublicOrigin(request), { installationId, mode: 'configure', next: null })
}
