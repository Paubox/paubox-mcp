import * as Sentry from '@sentry/nextjs'
import { type NextRequest } from 'next/server'
import { messagePage } from '../../../lib/client-redirect'
import { openVercelSession } from '../../../lib/oauth-jwt'
import { signInConfig } from '../../../lib/paubox-sign-in'
import { installationAccess, listProjects, logVercelFailure, projectsWithOurKey, removeApiKeyEnv, vercelConfig } from '../../../lib/vercel'
import {
  MAX_NEW_PROJECTS,
  startPauboxSignIn,
  VERCEL_COOKIE,
  vercelCookie,
  vercelDone,
} from '../../../lib/vercel-flow'

// The picker's submit, for both install and Configure. The installation comes only from the
// sealed cookie set after Vercel's install code or Sign in with Vercel proved it; the form
// names projects, never the installation.
export async function POST(request: NextRequest) {
  const config = vercelConfig()
  const signIn = signInConfig()
  const cookie = request.cookies.get(VERCEL_COOKIE)?.value
  const session = config && signIn && cookie ? await openVercelSession(cookie) : null
  if (!config || !signIn || !session?.verified || !session.team) {
    return messagePage(400, 'Session Expired', ['Open Paubox from your Vercel integrations and try again.'], undefined, {
      'Set-Cookie': vercelCookie('', 0),
    })
  }
  let form: FormData
  try {
    form = await request.formData()
  } catch {
    return new Response('invalid_request', { status: 400 })
  }
  const picked = new Set(form.getAll('project').map(String))

  try {
    const access = await installationAccess(config, session.installationId)
    const projects = await listProjects(access)
    const current = await projectsWithOurKey(access, projects, session.installationId)
    const chosen = projects.filter((p) => picked.has(p.id))
    const toAdd = chosen.filter((p) => !current.has(p.id))
    const toRemove = projects.filter((p) => current.has(p.id) && !picked.has(p.id))
    if (toAdd.length > MAX_NEW_PROJECTS) {
      return messagePage(400, 'Too Many Projects', [`Add up to ${MAX_NEW_PROJECTS} projects at a time.`])
    }

    const removed = await Promise.all(toRemove.map((p) => removeApiKeyEnv(access, p.id, session.installationId)))
    const notRemoved = toRemove.filter((_, i) => !removed[i])
    if (notRemoved.length) {
      return vercelDone(session.next, 'Some Projects Not Updated', [
        `Couldn't remove PAUBOX_API_KEY from ${notRemoved.map((p) => p.name).join(', ')}. Try again in a moment.`,
      ], false)
    }
    if (toAdd.length) return startPauboxSignIn(signIn, session.team, session.installationId, toAdd.map((p) => p.id), session.next)
    const lines = toRemove.length
      ? [`Removed PAUBOX_API_KEY from ${toRemove.map((p) => p.name).join(', ')}. Redeploy to stop using it.`]
      : ['Nothing changed.']
    return vercelDone(session.next, 'Projects Updated', lines, true, { 'Set-Cookie': vercelCookie('', 0) })
  } catch (err) {
    logVercelFailure('project update', err)
    Sentry.captureException(err)
    return vercelDone(session.next, 'Could Not Reach Vercel', ['Try again in a moment.'], false)
  }
}
