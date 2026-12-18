import * as Sentry from '@sentry/nextjs'
import { type NextRequest } from 'next/server'
import { messagePage } from '../../../lib/client-redirect'
import { getPublicOrigin } from '../../../lib/origin'
import { signInConfig } from '../../../lib/paubox-sign-in'
import { exchangeInstallCode, logVercelFailure, VercelError, vercelConfig } from '../../../lib/vercel'
import { startVercelSignIn, vercelNextUrl } from '../../../lib/vercel-flow'

// The integration's Redirect URL: Vercel opens it in a popup after a team installs Paubox,
// with `?code&configurationId&teamId&next` (and `currentProjectId` from a Deploy button).
export async function GET(request: NextRequest) {
  const config = vercelConfig()
  if (!config || !signInConfig()) {
    return messagePage(404, 'Not Available', ['The Paubox integration for Vercel is not set up here.'])
  }
  const params = new URL(request.url).searchParams
  const code = params.get('code')
  const next = vercelNextUrl(params.get('next'))
  if (!code || !next) {
    return messagePage(400, 'Install Link Not Valid', ['Close this window and install Paubox from Vercel again.'])
  }

  // configurationId in the query is never trusted: the code names the installation.
  let installationId: string
  try {
    installationId = await exchangeInstallCode(config, code, `${getPublicOrigin(request)}/vercel/install`)
  } catch (err) {
    // A 4xx is a spent or expired code (a refreshed popup); anything else is Vercel failing.
    logVercelFailure('install code exchange', err)
    if (!(err instanceof VercelError && err.status < 500)) Sentry.captureException(err)
    return messagePage(400, 'Install Link Expired', [
      'Close this window. If Paubox now shows in your Vercel integrations, use Configure on it to pick projects; otherwise install it again.',
    ])
  }

  // The code isn't tied to this browser, and a copied link works anywhere, so the person
  // here must still show they manage the team before seeing or keying its projects.
  const preselect = params.get('currentProjectId')?.slice(0, 64)
  return startVercelSignIn(config, getPublicOrigin(request), { installationId, mode: 'install', next, preselect })
}
