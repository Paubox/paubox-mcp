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
  projectsWithOurKey,
  revokeUserToken,
  vercelConfig,
  type InstallationAccess,
} from '../../../../lib/vercel'
import { projectPicker, VERCEL_COOKIE, vercelCookie, vercelDone } from '../../../../lib/vercel-flow'

// Sign in with Vercel returns here with `?code&state` or `?error&state`.
export async function GET(request: NextRequest) {
  const config = vercelConfig()
  const signIn = signInConfig()
  const params = new URL(request.url).searchParams
  const cookie = request.cookies.get(VERCEL_COOKIE)?.value
  const session = config && cookie ? await openVercelSession(cookie) : null
  const code = params.get('code')
  const clearCookie = { 'Set-Cookie': vercelCookie('', 0) }
  if (!config || !signIn || !session || session.verified || !session.verifier || params.get('state') !== session.state) {
    return messagePage(400, 'Sign-In Expired', ['Open Configure from the Paubox integration in Vercel again.'], undefined, clearCookie)
  }
  if (!code) return vercelDone(null, 'Not Signed In', ['Sign in to Vercel to change which projects have Paubox.'], false, clearCookie)

  try {
    const userToken = await exchangeUserCode(config, code, session.verifier, `${getPublicOrigin(request)}/vercel/configure/callback`)
    let access: InstallationAccess
    let allowed: boolean
    try {
      access = await installationAccess(config, session.installationId)
      allowed = await canManageInstallation(userToken, session.installationId, access.teamId)
    } finally {
      await revokeUserToken(config, userToken)
    }
    if (!allowed) {
      return messagePage(
        403,
        'Not Allowed',
        ['Only an owner or member of the Vercel team that installed Paubox can change its projects.'],
        undefined,
        clearCookie,
      )
    }
    const [team, projects] = await Promise.all([installationTeam(access), listProjects(access)])
    const current = await projectsWithOurKey(access, projects, session.installationId)
    const verified = await sealVercelSession({ installationId: session.installationId, verified: true, team, next: null })
    return projectPicker(signIn, team, projects, current, 'configure', vercelCookie(verified, SIGN_IN_TTL_SECONDS))
  } catch (err) {
    Sentry.captureException(err)
    return vercelDone(null, 'Could Not Reach Vercel', ['Try again in a moment.'], false, clearCookie)
  }
}
