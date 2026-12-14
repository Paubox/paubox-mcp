// ADR-054 §6: IAM checks the API key a connection holds when its tokens are
// issued or refreshed, and revokes its authorized app when the client disconnects.
import * as Sentry from '@sentry/nextjs'
import { beginPauboxCall, isServerSideFailure, type PauboxCall, type SentryLike } from './client-identity'

const IAM_TIMEOUT_MS = 5_000

export type KeyCheck =
  | { kind: 'live'; scopes: string[] }
  // IAM's 401: the key was deleted (revoked or swept), expired, or never existed.
  | { kind: 'revoked' }
  // No IAM configured, or IAM failed: temporary, never a reason to sign in again.
  | { kind: 'unknown' }

/**
 * These calls run outside any tool, so nothing else reports them. Like tools,
 * only 5xx and no response (timeout, refused redirect, dropped connection) go to
 * Sentry, tagged with identifiers only: never the key or a token.
 */
export function reportIamFailure(sentry: SentryLike, route: string, call: PauboxCall): void {
  if (!isServerSideFailure(call)) return
  const outcome = call.networkError ? `no response (${call.networkError})` : `HTTP ${call.status}`
  sentry.captureMessage(`paubox-mcp IAM ${call.method} ${route}: ${outcome}`, {
    level: 'error',
    tags: {
      client: 'paubox-mcp',
      iam_route: route,
      request_id: call.requestId,
      upstream_status: call.status !== undefined ? String(call.status) : 'none',
      ...(call.networkError ? { network_error: call.networkError } : {}),
    },
    fingerprint: ['iam-failure', route, outcome.replace(/\d\d$/, 'xx')],
  })
}

async function iamRequest(
  route: string,
  apiKey: string,
  method: string,
  sentry: SentryLike,
): Promise<Response | null> {
  const base = process.env.PAUBOX_IAM_URL?.replace(/\/+$/, '')
  if (!base) return null
  const url = `${base}${route}`
  const { headers, call } = beginPauboxCall('http', method, url)
  try {
    const res = await fetch(url, {
      method,
      headers: { ...headers, authorization: `Bearer ${apiKey}` },
      // fetch drops Authorization on a cross-origin redirect, which IAM would answer 401.
      redirect: 'error',
      signal: AbortSignal.timeout(IAM_TIMEOUT_MS),
    })
    call.status = res.status
    return res
  } catch (error) {
    const name = (error as { name?: unknown } | null)?.name
    call.networkError = typeof name === 'string' && name ? name : 'Error'
    throw error
  } finally {
    reportIamFailure(sentry, route, call)
  }
}

export async function checkApiKey(apiKey: string, sentry: SentryLike = Sentry): Promise<KeyCheck> {
  try {
    const res = await iamRequest('/v1/api_key_entitlements', apiKey, 'GET', sentry)
    if (!res) return { kind: 'unknown' }
    if (!res.ok) {
      await res.body?.cancel()
      return { kind: res.status === 401 ? 'revoked' : 'unknown' }
    }
    const body = (await res.json().catch(() => null)) as { scopes?: Array<{ scope?: unknown }> } | null
    if (!Array.isArray(body?.scopes)) return { kind: 'unknown' }
    const scopes = body.scopes.map((s) => s?.scope).filter((s): s is string => typeof s === 'string')
    return { kind: 'live', scopes }
  } catch {
    return { kind: 'unknown' }
  }
}

/**
 * Revoke the authorized app the key belongs to. Done on 2xx, 401 (the key is
 * already gone) and 404 (no app holds the key); anything else is worth a retry.
 */
export async function revokeAuthorizedApp(apiKey: string, sentry: SentryLike = Sentry): Promise<'done' | 'failed'> {
  try {
    const res = await iamRequest('/v2/authorized_apps/current', apiKey, 'DELETE', sentry)
    if (!res) return 'done'
    await res.body?.cancel()
    return res.ok || res.status === 401 || res.status === 404 ? 'done' : 'failed'
  } catch {
    return 'failed'
  }
}
