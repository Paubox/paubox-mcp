// Sentry attaches the incoming request's headers, cookies, URL and (when it can
// read one) body to errors and transactions as sent. Every Sentry.init spreads
// SENTRY_SCRUB so no API key, OAuth token, code or cookie leaves the process.
import type { Breadcrumb, Event, Log } from '@sentry/nextjs'

const FILTERED = '[Filtered]'
const SECRET_KEYS = new Set(['authorization', 'x-paubox-api-key', 'x-paubox-api-user', 'cookie', 'set-cookie', 'cookies'])
// `code` is IAM's one-time grant on /oauth/callback; `state` ties it to the sign-in cookie.
const SECRET_PARAMS = new Set(['code', 'state', 'code_verifier', 'token', 'refresh_token'])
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

// An outgoing request records the URL it called, in its span and in an `http`
// breadcrumb that rides on every later event of the same request, and Paubox API
// paths and query strings carry tool arguments: contact and suppression emails,
// search text. Both keep only the scheme and host of each URL they record.
const URL_PART_KEYS = new Set(['url.path', 'url.query', 'url.fragment', 'http.target', 'http.query', 'http.fragment'])
// The path, query or fragment after an absolute URL's host, or a relative path.
const URL_PATH_PATTERN = /(^|\s|[a-z][a-z\d+.-]*:\/\/[^/?#\s]*)[/?#]\S*/gi

type SpanFields = { op?: string; data?: Record<string, unknown> }

function isClientSpan({ op, data }: SpanFields): boolean {
  return op === 'http.client' || data?.['sentry.op'] === 'http.client' || data?.['otel.kind'] === 'CLIENT'
}

function withoutUrlPaths(value: string): string {
  return value.replace(URL_PATH_PATTERN, '$1').trim()
}

function withoutUrlPathsIn(value: unknown): unknown {
  if (typeof value === 'string') return withoutUrlPaths(value)
  if (Array.isArray(value)) return value.map((item) => (typeof item === 'string' ? withoutUrlPaths(item) : item))
  return value
}

function scrubRequestData<T extends Record<string, unknown>>(data: T): T {
  const copy: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(data)) {
    if (!URL_PART_KEYS.has(key)) copy[key] = withoutUrlPathsIn(value)
  }
  return copy as T
}

function scrubClientSpans(event: Event): void {
  if (event.spans) {
    event.spans = event.spans.map((span) => {
      if (!isClientSpan(span)) return span
      const description = span.description === undefined ? {} : { description: withoutUrlPaths(span.description) }
      return { ...span, ...description, data: scrubRequestData(span.data) }
    })
  }
  // A request made outside any other span is the transaction itself.
  const trace = event.contexts?.trace
  if (event.type === 'transaction' && event.contexts && trace && isClientSpan(trace)) {
    event.contexts.trace = trace.data ? { ...trace, data: scrubRequestData(trace.data) } : trace
    if (event.transaction !== undefined) event.transaction = withoutUrlPaths(event.transaction)
  }
}

function scrubRequestBreadcrumb(breadcrumb: Breadcrumb): Breadcrumb {
  return breadcrumb.category === 'http' && breadcrumb.data
    ? { ...breadcrumb, data: scrubRequestData(breadcrumb.data) }
    : breadcrumb
}

export function scrubEvent<T extends Event>(event: T): T {
  const scrubbed = scrubAll(event)
  scrubClientSpans(scrubbed)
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
  beforeBreadcrumb: (breadcrumb: Breadcrumb) => scrubRequestBreadcrumb(scrubAll(breadcrumb)),
  beforeSendLog: (log: Log) => scrubAll({ ...log, message: String(log.message) }),
}
