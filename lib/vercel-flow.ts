// The browser side of the Vercel integration: the project picker, the hand-off to
// Sign in with Paubox, and the pages that end an install or a Configure visit.
import { randomBytes } from 'crypto'
import * as Sentry from '@sentry/nextjs'
import { messagePage } from './client-redirect'
import { revokeAuthorizedApp } from './iam-keys'
import { sealSignIn, sealVercelSession, SIGN_IN_TTL_SECONDS, type VercelSession, type VercelSignInFlow } from './oauth-jwt'
import { buildApprovalUrl, newPkcePair, newState, redeemGrant, signInCookie, type SignInConfig } from './paubox-sign-in'
import {
  addApiKeyEnv,
  installationAccess,
  listProjects,
  logVercelFailure,
  vercelConfig,
  vercelSignInUrl,
  type Project,
  type VercelConfig,
} from './vercel'

export const VERCEL_COOKIE = '__Host-paubox-vercel'
// Install and Configure share it, so the Sign in with Vercel app registers one callback.
export const VERCEL_SIGN_IN_CALLBACK = '/vercel/configure/callback'
// Each new project's ID rides in the sign-in cookie, which must stay under 4 KB.
export const MAX_NEW_PROJECTS = 50
const VERCEL = 'https://vercel.com'
export const VERCEL_INTEGRATIONS = `${VERCEL}/dashboard/integrations`
// `next` rides in the sign-in cookie beside the project IDs.
const MAX_NEXT_LENGTH = 512

export function vercelCookie(value: string, maxAgeSeconds: number): string {
  return `${VERCEL_COOKIE}=${value}; Path=/; Max-Age=${maxAgeSeconds}; HttpOnly; Secure; SameSite=Lax`
}

/** Vercel's URL to finish an install. Only vercel.com, so it can't send the popup anywhere else. */
export function vercelNextUrl(raw: string | null): string | null {
  if (!raw) return null
  try {
    const url = new URL(raw).toString()
    return new URL(url).origin === VERCEL && url.length <= MAX_NEXT_LENGTH ? url : null
  } catch {
    return null
  }
}

const escapeHtml = (s: string) =>
  s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/'/g, '&#39;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

export function projectPicker(
  signIn: SignInConfig,
  team: string,
  projects: Project[],
  checked: Set<string>,
  mode: 'install' | 'configure',
  setCookie: string,
): Response {
  const nonce = randomBytes(16).toString('base64')
  const title = mode === 'install' ? 'Add Paubox to Your Projects' : 'Choose Projects'
  const intro =
    mode === 'install'
      ? 'Paubox saves an API key as PAUBOX_API_KEY in the projects you pick. Next, you sign in to Paubox to approve it.'
      : 'Checked projects have PAUBOX_API_KEY. Unchecking a project removes the variable, but its key stays valid until you uninstall Paubox or revoke the key in Paubox. Adding a project asks you to sign in to Paubox.'
  const list = projects.length
    ? projects
        .map(
          (p) =>
            `<label><input type="checkbox" name="project" value="${escapeHtml(p.id)}"${checked.has(p.id) ? ' checked' : ''}> <span>${escapeHtml(p.name)}</span></label>`,
        )
        .join('\n      ')
    : "<p>This installation can't reach any projects yet. Give it access to a project in Vercel, then try again.</p>"
  const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${title}</title>
  <style nonce="${nonce}">
    body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; background: #F2F2F2; margin: 0; min-height: 100vh; display: flex; align-items: center; justify-content: center; padding: 16px; box-sizing: border-box; }
    .card { background: #fff; border-radius: 20px; padding: 32px; max-width: 480px; width: 100%; box-shadow: 0 4px 32px rgba(0,0,0,0.10); }
    img { height: 28px; margin-bottom: 20px; }
    h1 { font-size: 20px; color: #111; margin: 0 0 12px; }
    p { font-size: 14px; color: #555; line-height: 1.5; margin: 0 0 16px; }
    .team { color: #111; overflow-wrap: anywhere; }
    .projects { max-height: 320px; overflow-y: auto; border: 1px solid #E5E7EB; border-radius: 8px; padding: 4px 12px; margin-bottom: 20px; }
    label { display: flex; gap: 8px; align-items: center; padding: 8px 0; font-size: 14px; color: #111; overflow-wrap: anywhere; }
    button { padding: 10px 20px; border: 0; border-radius: 8px; background: #0B5FFF; color: #fff; font-size: 14px; font-weight: 600; cursor: pointer; }
  </style>
</head>
<body>
  <form class="card" method="post" action="/vercel/projects">
    <img src="/paubox.png" alt="Paubox">
    <h1>${title}</h1>
    <p class="team">Vercel team: <strong>${escapeHtml(team)}</strong></p>
    <p>Only continue if this is your team. Everyone on it can read the key Paubox saves in its projects.</p>
    <p>${escapeHtml(intro)}</p>
    <div class="projects">
      ${list}
    </div>
    <button type="submit">Continue</button>
  </form>
</body>
</html>`
  return new Response(html, {
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Set-Cookie': setCookie,
      'Cache-Control': 'no-store',
      'Referrer-Policy': 'no-referrer',
      // Chrome checks form-action against the redirect that follows the POST too.
      'Content-Security-Policy': `default-src 'none'; style-src 'nonce-${nonce}'; img-src 'self'; form-action 'self' ${new URL(signIn.approvalUrl).origin} ${VERCEL}; base-uri 'none'; frame-ancestors 'none'`,
      'X-Frame-Options': 'DENY',
    },
  })
}

/**
 * Send the browser to Sign in with Vercel. Nothing about an installation is shown until
 * its callback has checked the user manages it: an install link works in any browser.
 */
export async function startVercelSignIn(
  config: VercelConfig,
  origin: string,
  session: Pick<VercelSession, 'installationId' | 'mode' | 'next' | 'preselect'>,
): Promise<Response> {
  const pkce = newPkcePair()
  const state = newState()
  const sealed = await sealVercelSession({ ...session, verified: false, verifier: pkce.verifier, state })
  return new Response(null, {
    status: 302,
    headers: {
      Location: vercelSignInUrl(config, `${origin}${VERCEL_SIGN_IN_CALLBACK}`, pkce.challenge, state),
      'Set-Cookie': vercelCookie(sealed, SIGN_IN_TTL_SECONDS),
      'Cache-Control': 'no-store',
    },
  })
}

/** Hand the browser to the approval page; /oauth/callback finishes with finishVercelSignIn. */
export async function startPauboxSignIn(
  config: SignInConfig,
  team: string,
  installationId: string,
  projectIds: string[],
  next: string | null,
): Promise<Response> {
  const pkce = newPkcePair()
  const state = newState()
  const flow: VercelSignInFlow = { kind: 'vercel', verifier: pkce.verifier, state, installationId, projectIds, next }
  const headers = new Headers({ Location: buildApprovalUrl(config, 'vercel', pkce.challenge, state, team), 'Cache-Control': 'no-store' })
  headers.append('Set-Cookie', signInCookie(await sealSignIn(flow), SIGN_IN_TTL_SECONDS))
  headers.append('Set-Cookie', vercelCookie('', 0))
  return new Response(null, { status: 302, headers })
}

/** An install that went through goes straight back to Vercel; anything else gets a page that links there. */
export function vercelDone(
  next: string | null,
  title: string,
  lines: string[],
  ok: boolean,
  headers: Record<string, string> = {},
): Response {
  if (next && ok) return new Response(null, { status: 302, headers: { ...headers, Location: next } })
  return messagePage(200, title, lines, { url: next ?? VERCEL_INTEGRATIONS, label: 'Return to Vercel', auto: false }, headers)
}

const plural = (n: number) => `${n} ${n === 1 ? 'project' : 'projects'}`

/** /oauth/callback's end of a Vercel flow: redeem the key and write it to the picked projects. */
export async function finishVercelSignIn(
  signIn: SignInConfig,
  flow: VercelSignInFlow,
  grant: string | null,
  error: string | null,
  headers: Record<string, string>,
): Promise<Response> {
  if (!grant && error === 'access_denied') {
    return vercelDone(flow.next, 'Paubox Not Connected', ['You canceled signing in to Paubox, so no project got a key.'], false, headers)
  }
  const config = vercelConfig()
  try {
    if (!grant) throw new Error(`The approval page answered ${error ?? 'without a code'}`)
    if (!config) throw new Error('The Vercel integration is not configured')
    // Before redeeming, so no key is minted for an installation we can't write to.
    const access = await installationAccess(config, flow.installationId)
    const apiKey = await redeemGrant(signIn, grant, flow.verifier, flow.installationId)
    const results = await Promise.all(flow.projectIds.map((id) => addApiKeyEnv(access, id, apiKey)))
    const added = results.filter((r) => r === 'added').length
    // Only when Vercel refused every write: a timed-out write may have landed, and revoking would strand it.
    if (results.every((r) => r === 'refused') && (await revokeAuthorizedApp(apiKey)) === 'failed') {
      Sentry.captureMessage('paubox-mcp could not revoke an unused Vercel key', {
        level: 'error',
        tags: { vercel_installation: flow.installationId },
      })
    }
    if (results.includes('failed')) {
      Sentry.captureMessage('paubox-mcp Vercel env var write failed', { level: 'error', tags: { vercel_installation: flow.installationId } })
    }
    const done = added ? `Added PAUBOX_API_KEY to ${plural(added)}. Redeploy to use it.` : 'No project got a key.'
    if (added === results.length) return vercelDone(flow.next, 'Projects Updated', [done], true, headers)

    const names = new Map((await listProjects(access).catch(() => [])).map((p) => [p.id, p.name]))
    const named = (outcome: string) =>
      flow.projectIds.filter((_, i) => results[i] === outcome).map((id) => names.get(id) ?? id).join(', ')
    const lines = [done]
    if (results.includes('refused')) {
      lines.push(`Vercel refused adding it to ${named('refused')}. A project that already has its own PAUBOX_API_KEY keeps it; remove that one in Vercel, then use Configure to try again.`)
    }
    if (results.includes('failed')) lines.push(`Vercel didn't answer for ${named('failed')}. Use Configure to try again.`)
    return vercelDone(flow.next, added ? 'Some Projects Not Updated' : 'No Projects Updated', lines, false, headers)
  } catch (err) {
    logVercelFailure('connect', err)
    Sentry.captureException(err)
    return vercelDone(flow.next, 'Could Not Connect Paubox', ['Paubox could not finish connecting. Try again from Vercel.'], false, headers)
  }
}
