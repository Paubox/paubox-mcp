// Hosted-server side of agent feedback: delivery, rate limiting and the
// POST /api/feedback request handler. The payload shape, validation and PHI
// scrubbing live in src/feedback.ts so the stdio build shares them.
//
// Delivery is a Paubox secure email to an internal inbox, sent with a
// dedicated service API key. That keeps free-text feedback inside a PHI
// boundary even when scrubbing misses something, and lets the inbox route to
// whatever triage tool the team prefers without a code change.
//
// Configuration (all three required; without them the endpoint answers 503):
//   PAUBOX_FEEDBACK_API_KEY  API key for the account that sends the email
//   PAUBOX_FEEDBACK_FROM     a sender address verified on that account,
//                            e.g. agent-feedback-bot@paubox.com
//   PAUBOX_FEEDBACK_TO       comma-separated recipient inbox(es); production
//                            uses agent-feedback@paubox.com (a Google Group)

import { sendEmail } from './paubox-email'
import {
  formatFeedback,
  newFeedbackId,
  validateFeedback,
  type FeedbackPayload,
} from '../src/feedback'

export * from '../src/feedback'

export const MAX_BODY_BYTES = 16 * 1024
export const RATE_LIMIT_MAX = 10
export const RATE_LIMIT_WINDOW_MS = 10 * 60 * 1000

export type FeedbackSink = (id: string, payload: FeedbackPayload) => Promise<void>

export type SubmitResult =
  | { ok: true; feedbackId: string }
  | { ok: false; status: number; error: string; errors?: string[] }

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

/** The email sink, or undefined when it is not configured. */
export function emailSinkFromEnv(env: Record<string, string | undefined> = process.env): FeedbackSink | undefined {
  const apiKey = env.PAUBOX_FEEDBACK_API_KEY?.trim()
  const from = env.PAUBOX_FEEDBACK_FROM?.trim()
  const to = (env.PAUBOX_FEEDBACK_TO ?? '')
    .split(',')
    .map((address) => address.trim())
    .filter(Boolean)
  if (!apiKey || !from || to.length === 0) return undefined

  return async (id, payload) => {
    const text = formatFeedback(id, payload)
    await sendEmail(apiKey, {
      from,
      to,
      subject: `[agent-feedback] ${payload.category} from ${payload.source}${payload.tool ? ` (${payload.tool})` : ''} ${id}`,
      textContent: text,
      htmlContent: `<pre style="font-family:ui-monospace,monospace;white-space:pre-wrap">${escapeHtml(text)}</pre>`,
    })
  }
}

let sinkOverride: FeedbackSink | null | undefined

/** Tests replace the sink; pass undefined to go back to the environment. */
export function setFeedbackSink(sink: FeedbackSink | null | undefined): void {
  sinkOverride = sink
}

function currentSink(): FeedbackSink | undefined {
  if (sinkOverride !== undefined) return sinkOverride ?? undefined
  return emailSinkFromEnv()
}

/**
 * Validate, scrub and deliver one piece of feedback. Shared by the HTTP
 * endpoint and the hosted submit_feedback tool.
 */
export async function submitFeedback(raw: unknown): Promise<SubmitResult> {
  const result = validateFeedback(raw)
  if (!result.ok) return { ok: false, status: 400, error: 'invalid_feedback', errors: result.errors }

  const sink = currentSink()
  if (!sink) {
    console.error('[feedback] rejected: delivery is not configured (PAUBOX_FEEDBACK_API_KEY/FROM/TO)')
    return { ok: false, status: 503, error: 'feedback_unavailable' }
  }

  const id = newFeedbackId()
  try {
    await sink(id, result.payload)
  } catch (error) {
    // Log identifiers only. The error text from the Email API can quote the
    // message, which is free text.
    console.error(`[feedback] delivery failed id=${id} error=${error instanceof Error ? error.name : 'unknown'}`)
    return { ok: false, status: 502, error: 'feedback_delivery_failed' }
  }
  // Identifiers only; the message stays out of logs.
  console.log(
    `[feedback] accepted id=${id} category=${result.payload.category} source=${result.payload.source}` +
      ` version=${result.payload.client_version} tool=${result.payload.tool ?? 'none'}`
  )
  return { ok: true, feedbackId: id }
}

// ---------------------------------------------------------------------------
// Rate limiting. In-memory and per task: approximate across a multi-task
// deployment, which is fine for a guard against loops and floods.
// ---------------------------------------------------------------------------

const hits = new Map<string, number[]>()

export function resetRateLimit(): void {
  hits.clear()
}

export function allowRequest(key: string, now = Date.now()): boolean {
  const recent = (hits.get(key) ?? []).filter((t) => now - t < RATE_LIMIT_WINDOW_MS)
  if (recent.length >= RATE_LIMIT_MAX) {
    hits.set(key, recent)
    return false
  }
  recent.push(now)
  hits.set(key, recent)
  if (hits.size > 10000) {
    // Drop the oldest entries so a spray of addresses cannot grow memory forever.
    for (const k of Array.from(hits.keys()).slice(0, 5000)) hits.delete(k)
  }
  return true
}

function clientKey(req: Request): string {
  // Rightmost entry: our load balancer appends the address it saw, and every
  // entry left of it is whatever the client sent.
  const forwarded = req.headers.get('x-forwarded-for')
  if (forwarded) return forwarded.split(',').pop()!.trim()
  return req.headers.get('x-real-ip') ?? 'unknown'
}

// A chunked body has no Content-Length, so stop reading at the cap instead of
// buffering whatever the caller streams.
async function readCapped(req: Request): Promise<string | null> {
  if (!req.body) return ''
  const reader = req.body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    size += value.byteLength
    if (size > MAX_BODY_BYTES) {
      await reader.cancel()
      return null
    }
    chunks.push(value)
  }
  return Buffer.concat(chunks).toString('utf8')
}

function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...headers },
  })
}

/** POST /api/feedback. No API key required: agents often hit problems before they have one. */
export async function handleFeedbackRequest(req: Request): Promise<Response> {
  if (!allowRequest(clientKey(req))) {
    return json(429, { error: 'rate_limited' }, { 'Retry-After': String(RATE_LIMIT_WINDOW_MS / 1000) })
  }

  // Exact media type: `text/plain; charset=application/json` would pass a
  // substring check, and browsers send text/plain cross-origin without a preflight.
  const mediaType = (req.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase()
  if (mediaType !== 'application/json') {
    return json(415, { error: 'unsupported_media_type', errors: ['send Content-Type: application/json'] })
  }

  const declared = Number(req.headers.get('content-length') ?? '0')
  if (declared > MAX_BODY_BYTES) return json(413, { error: 'payload_too_large' })

  let text: string | null
  try {
    text = await readCapped(req)
  } catch {
    return json(400, { error: 'invalid_feedback', errors: ['could not read the request body'] })
  }
  if (text === null) return json(413, { error: 'payload_too_large' })

  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch {
    return json(400, { error: 'invalid_feedback', errors: ['body must be valid JSON'] })
  }

  // The endpoint serves the stdio package and the CLI; the hosted tool calls
  // submitFeedback directly. Don't let an HTTP caller claim to be the hosted tool.
  // Checked on the validated payload, so " mcp-hosted" can't slip past before trimming.
  const checked = validateFeedback(raw)
  if (checked.ok && checked.payload.source === 'mcp-hosted') {
    return json(400, { error: 'invalid_feedback', errors: ['source must be mcp-stdio or cli'] })
  }

  const result = await submitFeedback(raw)
  if (!result.ok) {
    return json(result.status, { error: result.error, ...(result.errors ? { errors: result.errors } : {}) })
  }
  return json(202, { feedback_id: result.feedbackId })
}
