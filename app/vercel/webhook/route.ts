import * as Sentry from '@sentry/nextjs'
import { type NextRequest } from 'next/server'
import { revokeVercelInstallation, signInConfig } from '../../../lib/paubox-sign-in'
import { INSTALLATION_ID, logVercelFailure, validWebhookSignature, vercelConfig } from '../../../lib/vercel'

// The integration's Webhook URL. Uninstalling Paubox from a Vercel team revokes every
// key it created there; a 5xx makes Vercel retry, and IAM's revoke is idempotent.
export async function POST(request: NextRequest) {
  const config = vercelConfig()
  const signIn = signInConfig()
  if (!config || !signIn) return new Response(null, { status: 404 })
  const raw = Buffer.from(await request.arrayBuffer())
  if (!validWebhookSignature(config, raw, request.headers.get('x-vercel-signature'))) {
    return new Response(null, { status: 401 })
  }
  let event: { type?: unknown; payload?: { configuration?: { id?: unknown } } } | null
  try {
    event = JSON.parse(raw.toString('utf8'))
  } catch {
    return new Response(null, { status: 400 })
  }
  if (event?.type !== 'integration-configuration.removed') return new Response(null, { status: 204 })
  const installationId = event.payload?.configuration?.id
  if (typeof installationId !== 'string' || !INSTALLATION_ID.test(installationId)) {
    return new Response(null, { status: 400 })
  }
  try {
    await revokeVercelInstallation(signIn, installationId)
  } catch (err) {
    logVercelFailure('uninstall revoke', err)
    Sentry.captureException(err)
    return new Response(null, { status: 502 })
  }
  return new Response(null, { status: 204 })
}
