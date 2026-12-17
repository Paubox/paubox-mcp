import * as Sentry from '@sentry/nextjs'
import { type NextRequest } from 'next/server'
import { messagePage } from '../../../lib/client-redirect'
import { sealVercelSession, SIGN_IN_TTL_SECONDS } from '../../../lib/oauth-jwt'
import { getPublicOrigin } from '../../../lib/origin'
import { signInConfig } from '../../../lib/paubox-sign-in'
import { exchangeInstallCode, installationAccess, installationTeam, listProjects, VercelError, vercelConfig } from '../../../lib/vercel'
import { projectPicker, vercelCookie, vercelDone, vercelNextUrl } from '../../../lib/vercel-flow'

// The integration's Redirect URL: Vercel opens it in a popup after a team installs Paubox,
// with `?code&configurationId&teamId&next` (and `currentProjectId` from a Deploy button).
export async function GET(request: NextRequest) {
  const config = vercelConfig()
  const signIn = signInConfig()
  if (!config || !signIn) {
    return messagePage(404, 'Not Available', ['The Paubox integration for Vercel is not set up here.'])
  }
  const params = new URL(request.url).searchParams
  const code = params.get('code')
  const next = vercelNextUrl(params.get('next'))
  if (!code || !next) {
    return messagePage(400, 'Install Link Not Valid', ['Close this window and install Paubox from Vercel again.'])
  }

  // The code is the only proof this browser installed it; configurationId in the query is never trusted.
  let installationId: string
  try {
    installationId = await exchangeInstallCode(config, code, `${getPublicOrigin(request)}/vercel/install`)
  } catch (err) {
    // A 4xx is a spent or expired code (a refreshed popup); anything else is Vercel failing.
    if (!(err instanceof VercelError && err.status < 500)) Sentry.captureException(err)
    return messagePage(400, 'Install Link Expired', [
      'Close this window. If Paubox now shows in your Vercel integrations, use Configure on it to pick projects; otherwise install it again.',
    ])
  }

  try {
    const access = await installationAccess(config, installationId)
    const [team, projects] = await Promise.all([installationTeam(access), listProjects(access)])
    const fromDeployButton = params.get('currentProjectId')
    const first = projects.find((p) => p.id === fromDeployButton) ?? projects[0]
    const session = await sealVercelSession({ installationId, verified: true, team, next })
    return projectPicker(signIn, team, projects, new Set(first ? [first.id] : []), 'install', vercelCookie(session, SIGN_IN_TTL_SECONDS))
  } catch (err) {
    // The code is spent, so there's no retrying here; Configure picks projects later.
    Sentry.captureException(err)
    return vercelDone(next, 'Could Not Reach Vercel', ['Paubox is installed, but no project has a key yet. Use Configure on the Paubox integration in Vercel to pick projects.'], false)
  }
}
