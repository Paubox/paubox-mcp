// Agent feedback: the payload shape, validation and PHI scrubbing shared by
// the hosted server's POST /api/feedback endpoint, the hosted submit_feedback
// tool and the stdio submit_feedback tool. paubox-cli's `paubox feedback`
// posts the same payload to the same endpoint; keep the two in step.
//
// This file lives in src/ so the stdio build (which can only compile src/)
// and the hosted Next.js server (which imports it from lib/) share one copy.
//
// HIPAA: feedback is free text written by an agent, and an agent working in a
// healthcare account can paste a recipient, a patient name or a message line
// into it by accident. Every message is scrubbed here before it leaves the
// client, and scrubbed again on the server. Scrubbing is a best-effort net,
// not a guarantee, so feedback is delivered over Paubox email (a PHI boundary)
// rather than to Sentry or Slack.

import { randomUUID } from "node:crypto"

export const FEEDBACK_CATEGORIES = ["docs", "bug", "tool", "setup", "feature", "other"] as const
export type FeedbackCategory = (typeof FEEDBACK_CATEGORIES)[number]

export const FEEDBACK_SOURCES = ["mcp-hosted", "mcp-stdio", "cli"] as const
export type FeedbackSource = (typeof FEEDBACK_SOURCES)[number]

export const DEFAULT_FEEDBACK_URL = "https://mcp.paubox.com/api/feedback"
export const FEEDBACK_ID_PREFIX = "pbfb-"
export const MESSAGE_MIN_LENGTH = 10
export const MESSAGE_MAX_LENGTH = 2000

/** What an agent supplies. */
export interface FeedbackInput {
  category: FeedbackCategory
  message: string
  /** The tool or CLI command the feedback is about. */
  tool?: string
  /** A docs page the feedback is about. Query strings and fragments are dropped. */
  doc_url?: string
  /** A pbmcp-/pbcli- request id from a failed call. */
  request_id?: string
  /** An error code or HTTP status from a failed call. */
  error_code?: string
  /** The agent or client, e.g. "claude-code". */
  agent?: string
}

/** What goes over the wire: the input plus fields the client fills in. */
export interface FeedbackPayload extends FeedbackInput {
  source: FeedbackSource
  client_version: string
  platform?: string
}

export type ValidationResult =
  | { ok: true; payload: FeedbackPayload }
  | { ok: false; errors: string[] }

const TOOL_PATTERN = /^[a-z0-9_ -]{1,64}$/
const REQUEST_ID_PATTERN = /^(pbmcp|pbcli)-[0-9a-f-]{36}$/
const ERROR_CODE_PATTERN = /^[A-Za-z0-9_.:-]{1,64}$/
const SHORT_LABEL_PATTERN = /^[A-Za-z0-9_.\/ ()+-]{1,64}$/

export function newFeedbackId(): string {
  return `${FEEDBACK_ID_PREFIX}${randomUUID()}`
}

/** The endpoint to post to: PAUBOX_FEEDBACK_URL if set to an https URL, else the default. */
export function resolveFeedbackUrl(env: Record<string, string | undefined> = process.env): string {
  const override = env.PAUBOX_FEEDBACK_URL?.trim()
  if (!override) return DEFAULT_FEEDBACK_URL
  try {
    const url = new URL(override)
    if (url.protocol === "https:" || url.hostname === "localhost" || url.hostname === "127.0.0.1") {
      return url.toString()
    }
  } catch {
    // fall through to the default
  }
  return DEFAULT_FEEDBACK_URL
}

// Order matters: emails before generic digit runs, URLs before emails so a
// docs link survives with its query string dropped.
const SCRUBBERS: Array<[RegExp, string | ((match: string) => string)]> = [
  // URLs: keep scheme, host and path; drop query strings and fragments, which
  // is where tokens and identifiers usually ride.
  [/\bhttps?:\/\/[^\s<>"']+/gi, (match) => stripUrl(match)],
  [/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, "[email]"],
  // SSN-shaped
  [/\b\d{3}-\d{2}-\d{4}\b/g, "[ssn]"],
  // Dates: 2026-01-31, 01/31/2026, 1/31/26 (dates of birth, appointments)
  [/\b\d{4}-\d{1,2}-\d{1,2}\b/g, "[date]"],
  [/\b\d{1,2}\/\d{1,2}\/\d{2,4}\b/g, "[date]"],
  // Phone numbers: (808) 555-1234, 808-555-1234, +1 808 555 1234
  [/(?:\+?1[\s.-]?)?\(?\b\d{3}\)?[\s.-]?\d{3}[\s.-]?\d{4}\b/g, "[phone]"],
  // Long secrets: API keys, bearer tokens, base64 blobs
  [/\b[A-Za-z0-9_\-]{32,}\b/g, "[token]"],
  // Any other run of 6+ digits: MRNs, member ids, account numbers
  [/\b\d{6,}\b/g, "[number]"],
]

function stripUrl(raw: string): string {
  // Trailing punctuation is usually sentence punctuation, not part of the URL.
  const trailing = /[).,;:!?]+$/.exec(raw)?.[0] ?? ""
  const candidate = trailing ? raw.slice(0, -trailing.length) : raw
  try {
    const url = new URL(candidate)
    if (url.username || url.password) return "[url]" + trailing
    return `${url.protocol}//${url.host}${url.pathname}` + trailing
  } catch {
    return "[url]" + trailing
  }
}

/**
 * Remove the obvious shapes of PHI and secrets from free text. Best effort:
 * names and diagnoses in prose cannot be caught by pattern, which is why the
 * tool description and CLI help tell agents never to include them.
 */
export function scrubText(text: string): string {
  let out = text
  for (const [pattern, replacement] of SCRUBBERS) {
    out =
      typeof replacement === "string"
        ? out.replace(pattern, replacement)
        : out.replace(pattern, (match) => replacement(match))
  }
  return out
}

/** Validate and normalize a payload. Every problem is reported, not just the first. */
export function validateFeedback(raw: unknown): ValidationResult {
  const errors: string[] = []
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, errors: ["body must be a JSON object"] }
  }
  const input = raw as Record<string, unknown>
  const str = (key: string) => (typeof input[key] === "string" ? (input[key] as string).trim() : undefined)

  const category = str("category")
  if (!category || !(FEEDBACK_CATEGORIES as readonly string[]).includes(category)) {
    errors.push(`category must be one of: ${FEEDBACK_CATEGORIES.join(", ")}`)
  }

  const message = str("message")
  if (!message || message.length < MESSAGE_MIN_LENGTH) {
    errors.push(`message must be at least ${MESSAGE_MIN_LENGTH} characters`)
  } else if (message.length > MESSAGE_MAX_LENGTH) {
    errors.push(`message must be at most ${MESSAGE_MAX_LENGTH} characters`)
  }

  const source = str("source")
  if (!source || !(FEEDBACK_SOURCES as readonly string[]).includes(source)) {
    errors.push(`source must be one of: ${FEEDBACK_SOURCES.join(", ")}`)
  }

  const clientVersion = str("client_version")
  if (!clientVersion || !/^[0-9A-Za-z.+-]{1,32}$/.test(clientVersion)) {
    errors.push("client_version must be a version string")
  }

  const optional = (key: string, pattern: RegExp, hint: string) => {
    const value = str(key)
    if (value === undefined || value === "") return undefined
    if (!pattern.test(value)) {
      errors.push(`${key} ${hint}`)
      return undefined
    }
    return value
  }

  const tool = optional("tool", TOOL_PATTERN, "must be a tool or command name, e.g. send_secure_email or \"forms submit\"")
  const requestId = optional("request_id", REQUEST_ID_PATTERN, "must be a pbmcp- or pbcli- request id")
  const errorCode = optional("error_code", ERROR_CODE_PATTERN, "must be a short code such as 422 or ValidationError")
  const agent = optional("agent", SHORT_LABEL_PATTERN, "must be a short client name such as claude-code")
  const platform = optional("platform", SHORT_LABEL_PATTERN, "must be a short platform label such as darwin arm64")

  let docUrl: string | undefined
  const rawDocUrl = str("doc_url")
  if (rawDocUrl) {
    try {
      const url = new URL(rawDocUrl)
      if (url.protocol !== "https:") throw new Error("not https")
      docUrl = `${url.protocol}//${url.host}${url.pathname}`
    } catch {
      errors.push("doc_url must be an https URL")
    }
  }

  if (errors.length > 0) return { ok: false, errors }

  const payload: FeedbackPayload = {
    category: category as FeedbackCategory,
    message: scrubText(message!),
    source: source as FeedbackSource,
    client_version: clientVersion!,
  }
  if (tool) payload.tool = tool
  if (docUrl) payload.doc_url = docUrl
  if (requestId) payload.request_id = requestId
  if (errorCode) payload.error_code = errorCode
  if (agent) payload.agent = agent
  if (platform) payload.platform = platform
  return { ok: true, payload }
}

/** Plain-text rendering used for the delivered email and for previews. */
export function formatFeedback(id: string, payload: FeedbackPayload): string {
  const lines = [
    `Feedback ID: ${id}`,
    `Category: ${payload.category}`,
    `Source: ${payload.source} ${payload.client_version}`,
  ]
  if (payload.platform) lines.push(`Platform: ${payload.platform}`)
  if (payload.agent) lines.push(`Agent: ${payload.agent}`)
  if (payload.tool) lines.push(`Tool/command: ${payload.tool}`)
  if (payload.error_code) lines.push(`Error code: ${payload.error_code}`)
  if (payload.request_id) lines.push(`Request ID: ${payload.request_id} (search Graylog: request_id:"${payload.request_id}")`)
  if (payload.doc_url) lines.push(`Doc: ${payload.doc_url}`)
  lines.push("", payload.message)
  return lines.join("\n")
}

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>

/**
 * POST a payload to the feedback endpoint and return the feedback id. Throws
 * with the server's message on a non-2xx answer. Used by the stdio build; the
 * hosted server calls the delivery code directly.
 */
export async function postFeedback(
  url: string,
  payload: FeedbackPayload,
  fetchImpl: FetchLike,
  timeoutMs = 15000
): Promise<string> {
  const response = await fetchImpl(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(timeoutMs),
  })
  let body: { feedback_id?: string; error?: string; errors?: string[] } | undefined
  try {
    body = (await response.json()) as typeof body
  } catch {
    body = undefined
  }
  if (!response.ok || !body?.feedback_id) {
    const detail = body?.errors?.join("; ") ?? body?.error ?? `HTTP ${response.status}`
    throw new Error(`Feedback was not accepted: ${detail}`)
  }
  return body.feedback_id
}

/** Tool description shared by both MCP builds so they cannot drift. */
export const SUBMIT_FEEDBACK_DESCRIPTION =
  "Report a problem with Paubox's tools or docs to the Paubox team: a docs page that was wrong or missing, " +
  "a tool that failed or behaved unexpectedly, a setup step you got stuck on, or a missing capability. " +
  "Use it when you hit friction, not for routine success. Describe what you tried, what you expected and what happened. " +
  "Never include PHI: no patient names, recipients, email addresses, message content or identifiers. " +
  "Obvious identifiers are redacted automatically, but names and clinical details are not. " +
  "Include the tool name and the 'Paubox request ID' from a failed call when you have them. Returns a feedback ID."
