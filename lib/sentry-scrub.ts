// Sentry attaches the incoming request's headers, cookies, URL and (when it can
// read one) body to errors and transactions as sent. Every Sentry.init spreads
// SENTRY_SCRUB so no API key, OAuth token, code or cookie leaves the process.
import type { Breadcrumb, Event, Log } from '@sentry/nextjs'

const FILTERED = '[Filtered]'
const SECRET_KEYS = new Set(['authorization', 'x-paubox-api-key', 'x-paubox-api-user', 'cookie', 'set-cookie', 'cookies'])
// `code` is IAM's one-time grant on /oauth/callback; `state` ties it to the sign-in cookie.
const SECRET_PARAMS = new Set(['code', 'connection_code', 'state', 'code_verifier', 'token', 'refresh_token'])
const SECRET_PARAM_PATTERN = new RegExp(`(^|[?&])(${[...SECRET_PARAMS].join('|')})=[^&#\\s"']*`, 'gi')

type QueryString = NonNullable<Event['request']>['query_string']

// Header dicts (`X-Paubox-Api-Key`) and span attributes
// (`http.request.header.x_paubox_api_key`, `http.request.header.cookie.<name>`).
function isSecretKey(key: string): boolean {
  const name = key.toLowerCase().replace(/^http\.(request|response)\.header\./, '').split('.')[0]
  return SECRET_KEYS.has(name.replace(/_/g, '-'))
}

function redactPair([key, value]: [string, string]): [string, string] {
  return [key, SECRET_PARAMS.has(key.toLowerCase()) ? FILTERED : value]
}

function scrubQueryString(query: QueryString): QueryString {
  if (Array.isArray(query)) return query.map(redactPair)
  if (query && typeof query === 'object') return Object.fromEntries(Object.entries(query).map(redactPair))
  return query
}

// Returns a scrubbed copy: breadcrumbs and logs hold the app's own objects
// (console arguments), which must not change. Only plain objects and arrays are
// copied; class instances are not event data, and sdkProcessingMetadata (live
// scopes) is kept as is because the SDK drops it before sending.
// ponytail: full copy with no depth cap, so a large logged object is copied per
// console call; cap the depth if anything big is ever logged.
function scrub(value: unknown, copies: Map<object, unknown>): unknown {
  if (typeof value === 'string') return value.replace(SECRET_PARAM_PATTERN, `$1$2=${FILTERED}`)
  if (!value || typeof value !== 'object') return value
  if (copies.has(value)) return copies.get(value)
  const proto = Object.getPrototypeOf(value)
  if (!Array.isArray(value) && proto !== Object.prototype && proto !== null) return value
  const copy = (Array.isArray(value) ? [] : {}) as Record<string, unknown>
  copies.set(value, copy)
  for (const [key, child] of Object.entries(value)) {
    if (!isSecretKey(key)) copy[key] = key === 'sdkProcessingMetadata' ? child : scrub(child, copies)
  }
  return copy
}

function scrubAll<T>(value: T): T {
  return scrub(value, new Map()) as T
}

export function scrubEvent<T extends Event>(event: T): T {
  const scrubbed = scrubAll(event)
  if (scrubbed.request) {
    // Bodies carry tool arguments (PHI) and /oauth/token's codes and refresh tokens.
    delete scrubbed.request.data
    if (scrubbed.request.query_string) scrubbed.request.query_string = scrubQueryString(scrubbed.request.query_string)
  }
  return scrubbed
}

export const SENTRY_SCRUB = {
  sendDefaultPii: false,
  beforeSend: scrubEvent,
  beforeSendTransaction: scrubEvent,
  beforeBreadcrumb: (breadcrumb: Breadcrumb) => scrubAll(breadcrumb),
  beforeSendLog: (log: Log) => scrubAll({ ...log, message: String(log.message) }),
}
