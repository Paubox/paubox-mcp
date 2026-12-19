import * as Sentry from '@sentry/nextjs'
import { type NextRequest } from 'next/server'
import { messagePage } from '../../../../lib/client-redirect'
import { openVercelSession, sealVercelSession, SIGN_IN_TTL_SECONDS } from '../../../../lib/oauth-jwt'
import { getPublicOrigin } from '../../../../lib/origin'
import { signInConfig } from '../../../../lib/paubox-sign-in'
import {
  canManageInstallation,
  exchangeUserCode,
  installationAccess,
  installationTeam,
  listProjects,
  logVercelFailure,
  projectsWithOurKey,
  revokeUserToken,
  signedInUser,
  vercelConfig,
} from '../../../../lib/vercel'
import {
  projectPicker,
  VERCEL_COOKIE,
  VERCEL_INTEGRATIONS,
  VERCEL_SIGN_IN_CALLBACK,
  vercelCookie,
  vercelDone,
} from '../../../../lib/vercel-flow'

// Sign in with Vercel returns here, for install and Configure, with `?code&state` or `?error&state`.
export async function GET(request: NextRequest) {
  const config = vercelConfig()
  const signIn = signInConfig()
  const params = new URL(request.url).searchParams
  const cookie = request.cookies.get(VERCEL_COOKIE)?.value
  const session = config && cookie ? await openVercelSession(cookie) : null
  const code = params.get('code')
  const clearCookie = { 'Set-Cookie': vercelCookie('', 0) }
  // No Set-Cookie here: a refreshed or stray callback mustn't end a sign-in still in progress.
  if (!config || !signIn || !session || session.verified || !session.verifier || params.get('state') !== session.state) {
    return messagePage(400, 'Sign-In Expired', ['Open Paubox from your Vercel integrations and try again.'])
  }
  const { installationId, mode, next } = session
  // The install code is spent by now, so an install that stops here continues from Configure.
  const retry =
    mode === 'install'
      ? 'Paubox is installed, but no project has a key yet. Use Configure on the Paubox integration in Vercel to pick projects.'
      : 'Open Configure on the Paubox integration in Vercel to try again.'
  if (!code) return vercelDone(next, 'Not Signed In', [`You didn't sign in to Vercel. ${retry}`], false, clearCookie)

  try {
    const userToken = await exchangeUserCode(config, code, session.verifier, `${getPublicOrigin(request)}${VERCEL_SIGN_IN_CALLBACK}`)
    let userId: string
    try {
      userId = await signedInUser(userToken)
    } finally {
      await revokeUserToken(config, userToken)
    }
    const access = await installationAccess(config, installationId)
    const allowed = await canManageInstallation(access, userId)
    if (!allowed) {
      return messagePage(
        403,
        'Not Allowed',
        [
          'Only an owner or member of the Vercel team that installed Paubox can choose its projects.',
          'Signed in to Vercel with another account? Sign in with the right one, then use Configure on the Paubox integration.',
        ],
        // Not `next`: an outsider's `next` came with a forwarded link.
        { url: VERCEL_INTEGRATIONS, label: 'Return to Vercel', auto: false },
        clearCookie,
      )
    }
    const [team, projects] = await Promise.all([installationTeam(access), listProjects(access)])
    // Projects that have our key stay checked on install too, so Continue never removes one.
    const checked = await projectsWithOurKey(access, projects, installationId)
    const first = projects.find((p) => p.id === session.preselect) ?? projects[0]
    if (mode === 'install' && first) checked.add(first.id)
    const verified = await sealVercelSession({ installationId, verified: true, mode, team, next })
    return projectPicker(signIn, team, projects, checked, mode, vercelCookie(verified, SIGN_IN_TTL_SECONDS))
  } catch (err) {
    logVercelFailure('team check', err)
    Sentry.captureException(err)
    return vercelDone(next, 'Could Not Reach Vercel', [retry], false, clearCookie)
  }
}
