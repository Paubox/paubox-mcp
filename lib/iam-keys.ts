// ADR-054 §6: IAM checks the API key a connection holds when its tokens are
// issued or refreshed, and revokes its authorized app when the client disconnects.
import { pauboxFetch } from './client-identity'

const IAM_TIMEOUT_MS = 5_000

export type KeyCheck =
  | { kind: 'live'; scopes: string[] }
  // IAM's 401: the key was deleted (revoked or swept), expired, or never existed.
  | { kind: 'revoked' }
  // No IAM configured, or IAM failed: temporary, never a reason to sign in again.
  | { kind: 'unknown' }

function iamRequest(path: string, apiKey: string, method = 'GET'): Promise<Response> | null {
  const base = process.env.PAUBOX_IAM_URL?.replace(/\/+$/, '')
  if (!base) return null
  return pauboxFetch('http', `${base}${path}`, {
    method,
    headers: { authorization: `Bearer ${apiKey}` },
    // fetch drops Authorization on a cross-origin redirect, which IAM would answer 401.
    redirect: 'error',
    signal: AbortSignal.timeout(IAM_TIMEOUT_MS),
  })
}

export async function checkApiKey(apiKey: string): Promise<KeyCheck> {
  try {
    const res = await iamRequest('/v1/api_key_entitlements', apiKey)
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
export async function revokeAuthorizedApp(apiKey: string): Promise<'done' | 'failed'> {
  try {
    const res = await iamRequest('/v2/authorized_apps/current', apiKey, 'DELETE')
    if (!res) return 'done'
    await res.body?.cancel()
    return res.ok || res.status === 401 || res.status === 404 ? 'done' : 'failed'
  } catch {
    return 'failed'
  }
}
