import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto"
import { z } from "zod"

export type FetchLike = (url: string, init: RequestInit) => Promise<Response>

export interface EmailMarketingApiOptions {
  apiKey: string
  baseUrl: string
  fetch: FetchLike
  timeoutMs?: number
}

export class PauboxEmailMarketingError extends Error {
  readonly status?: number
  readonly code?: string

  constructor(message: string, status?: number, code?: string) {
    super(message)
    this.name = "PauboxEmailMarketingError"
    this.status = status
    this.code = code
  }
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export function uuidSegment(raw: string, field: string): string {
  const value = (raw ?? "").trim()
  if (!value) throw new PauboxEmailMarketingError(`${field} is required.`)
  if (!UUID_RE.test(value)) throw new PauboxEmailMarketingError(`${field} must be a UUID.`)
  return value
}

export function refSegment(raw: string, field: string): string {
  const value = (raw ?? "").trim()
  if (!value) throw new PauboxEmailMarketingError(`${field} is required.`)
  if (value === "." || value === "..") throw new PauboxEmailMarketingError(`${field} is not a valid id.`)
  return encodeURIComponent(value)
}

export type QueryValue = string | number | boolean | readonly string[] | null | undefined

export function queryString(query: Record<string, QueryValue> = {}): string {
  const parts: string[] = []
  for (const [key, value] of Object.entries(query)) {
    if (value === undefined || value === null) continue
    if (Array.isArray(value)) {
      if (value.length > 0) parts.push(`${encodeURIComponent(key)}=${encodeURIComponent(value.join(","))}`)
      continue
    }
    parts.push(`${encodeURIComponent(key)}=${encodeURIComponent(String(value))}`)
  }
  return parts.length > 0 ? `?${parts.join("&")}` : ""
}

function legacyDetail(body: Record<string, unknown>): string | undefined {
  const errors = body.errors
  if (Array.isArray(errors)) {
    const parts = errors
      .map((entry) => {
        if (typeof entry === "string") return entry
        if (entry && typeof entry === "object") {
          const record = entry as Record<string, unknown>
          const detail = record.details ?? record.message ?? record.title
          return typeof detail === "string" ? detail : ""
        }
        return ""
      })
      .filter((part) => part.length > 0)
    if (parts.length > 0) return parts.join("; ")
  }
  for (const key of ["detail", "error"]) {
    if (typeof body[key] === "string") return body[key] as string
  }
  return undefined
}

function firstErrorTitle(body: Record<string, unknown>): string | undefined {
  const errors = body.errors
  if (!Array.isArray(errors) || !errors[0] || typeof errors[0] !== "object") return undefined
  const title = (errors[0] as Record<string, unknown>).title
  return typeof title === "string" && title ? title : undefined
}

export function emailMarketingError(status: number, raw: string): PauboxEmailMarketingError {
  let parsed: unknown
  try {
    parsed = raw ? JSON.parse(raw) : undefined
  } catch {
    parsed = undefined
  }
  const body = parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {}
  const code = typeof body.name === "string" ? body.name : firstErrorTitle(body)
  const detail =
    typeof body.message === "string" ? body.message : legacyDetail(body) ?? (parsed === undefined ? raw.trim().slice(0, 300) : "")
  let hint = ""
  if (code === "invalid_api_key") hint = " The API key needs the email_api or marketing scope."
  if (status === 401) hint = " Check that the API key is valid and its Paubox account is active."
  if (status === 429 || status === 503) hint = " Retry with backoff."
  const message = `Paubox Email API error (HTTP ${status}${code ? `, ${code}` : ""})${detail ? `: ${detail}` : ""}`
  return new PauboxEmailMarketingError(hint ? `${message.replace(/\.$/, "")}.${hint}` : message, status, code)
}

export function createEmailMarketingApi({ apiKey, baseUrl, fetch, timeoutMs = 15000 }: EmailMarketingApiOptions) {
  const base = baseUrl.replace(/\/+$/, "")

  async function request(
    method: string,
    path: string,
    options: { query?: Record<string, QueryValue>; body?: unknown } = {}
  ): Promise<unknown> {
    const { query, body } = options
    const isForm = typeof FormData !== "undefined" && body instanceof FormData
    const response = await fetch(`${base}${path}${queryString(query)}`, {
      method,
      headers: {
        Authorization: `Bearer ${apiKey.trim()}`,
        Accept: "application/json",
        ...(body !== undefined && !isForm ? { "Content-Type": "application/json" } : {}),
      },
      body: body === undefined ? undefined : isForm ? (body as FormData) : JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    })
    const raw = await response.text().catch(() => "")
    if (!response.ok) throw emailMarketingError(response.status, raw)
    if (!raw) return {}
    try {
      return JSON.parse(raw)
    } catch {
      return raw
    }
  }

  return {
    account: createHash("sha256").update(apiKey.trim()).digest("hex").slice(0, 32),
    get: (path: string, query?: Record<string, QueryValue>) => request("GET", path, { query }),
    post: (path: string, body?: unknown) => request("POST", path, { body }),
    patch: (path: string, body: unknown) => request("PATCH", path, { body }),
    delete: (path: string) => request("DELETE", path),
  }
}

export type EmailMarketingApi = ReturnType<typeof createEmailMarketingApi>

export interface ElicitingServer {
  getClientCapabilities(): { elicitation?: unknown } | undefined
  elicitInput(
    params: {
      mode?: "form"
      message: string
      requestedSchema: {
        type: "object"
        properties: Record<string, { type: "boolean"; title?: string; description?: string; default?: boolean }>
        required?: string[]
      }
    },
    options?: { timeout?: number }
  ): Promise<{ action: "accept" | "decline" | "cancel"; content?: Record<string, unknown> }>
}

export interface EmailMarketingToolsOptions {
  getApi(): EmailMarketingApi | null
  missingKeyText: string
  elicit?: ElicitingServer
}

const CONFIRMATION_PREFIX = "pbbc1"
export const CONFIRMATION_TTL_SECONDS = 10 * 60
export const ELICITATION_TIMEOUT_MS = 5 * 60 * 1000

let processSecret: Buffer | undefined

function confirmationKey(): Buffer {
  const configured = process.env.JWT_SECRET
  const material = configured ? Buffer.from(configured, "utf8") : (processSecret ??= randomBytes(32))
  return createHash("sha256").update("paubox-mcp:broadcast-confirmation:v1:").update(material).digest()
}

function confirmationSignature(account: string, broadcastId: string, count: number, expires: number): Buffer {
  return createHmac("sha256", confirmationKey())
    .update([CONFIRMATION_PREFIX, account, broadcastId.toLowerCase(), count, expires].join("."))
    .digest()
}

export function issueBroadcastConfirmation(account: string, broadcastId: string, count: number, now = Date.now()) {
  const expires = Math.floor(now / 1000) + CONFIRMATION_TTL_SECONDS
  const signature = confirmationSignature(account, broadcastId, count, expires).toString("base64url")
  return { token: `${CONFIRMATION_PREFIX}.${expires}.${signature}`, expires_at: new Date(expires * 1000).toISOString() }
}

const RECONFIRM =
  "Call get_broadcast_audience again, show the person the recipients_count it returns, and once they approve, " +
  "call send_broadcast with that count as expected_recipients_count and the new confirmation_token."

export function checkBroadcastConfirmation(
  token: string,
  account: string,
  broadcastId: string,
  count: number,
  now = Date.now()
): string | null {
  const parts = (token ?? "").trim().split(".")
  const expires = Number(parts[1])
  if (parts.length !== 3 || parts[0] !== CONFIRMATION_PREFIX || !Number.isInteger(expires)) {
    return `confirmation_token is not one get_broadcast_audience issued. ${RECONFIRM}`
  }
  const given = Buffer.from(parts[2], "base64url")
  const expected = confirmationSignature(account, broadcastId, count, expires)
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
    return `confirmation_token doesn't match this broadcast and expected_recipients_count. ${RECONFIRM}`
  }
  if (expires * 1000 <= now) {
    return `confirmation_token has expired (tokens last ${CONFIRMATION_TTL_SECONDS / 60} minutes). ${RECONFIRM}`
  }
  return null
}

export async function confirmWithPerson(
  server: ElicitingServer | undefined,
  message: string
): Promise<"accepted" | "declined" | "unavailable"> {
  if (!server) return "unavailable"
  let capabilities: { elicitation?: unknown } | undefined
  try {
    capabilities = server.getClientCapabilities()
  } catch {
    return "unavailable"
  }
  if (!capabilities?.elicitation) return "unavailable"
  try {
    const result = await server.elicitInput(
      {
        mode: "form",
        message,
        requestedSchema: {
          type: "object",
          properties: { approve: { type: "boolean", title: "Yes, send it", description: message, default: false } },
          required: ["approve"],
        },
      },
      { timeout: ELICITATION_TIMEOUT_MS }
    )
    return result.action === "accept" && result.content?.approve === true ? "accepted" : "declined"
  } catch {
    return "declined"
  }
}

function text(payload: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }] }
}

function failure(action: string, error: unknown) {
  const message = error instanceof Error ? error.message : "Unknown error occurred"
  return { content: [{ type: "text" as const, text: `Failed to ${action}: ${message}` }] }
}

const LIST_NOTE =
  "Returns {object: \"list\", has_more, data}, newest first. Page with limit (1-100, default 20) and after (the last id you have) or before (the first id you have)."

const paging = {
  limit: z.number().int().min(1).max(100).optional().describe("Items per page, 1-100 (default 20)"),
  after: z.string().optional().describe("Return the page after this id: the id of the last item you have"),
  before: z.string().optional().describe("Return the page before this id: the id of the first item you have. Not with after"),
}

function page(args: { limit?: number; after?: string; before?: string }) {
  if (args.after && args.before) throw new PauboxEmailMarketingError("Pass after or before, not both.")
  return { limit: args.limit, after: args.after, before: args.before }
}

const contactRef = z.string().describe("Contact UUID or email address")
const id = (what: string) => z.string().describe(`${what} UUID`)
const subscription = z.enum(["opt_in", "opt_out"])
const propertyValues = z
  .record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()]))
  .describe("Property key → value. Keys must be defined contact properties; null clears a value; keys you leave out keep theirs")
const segmentRefs = z.array(z.object({ id: z.string() })).describe("Static segments to add the contact to, as [{id}]")
const topicChoices = z
  .array(z.object({ id: z.string(), subscription }))
  .describe("Topic subscriptions, as [{id, subscription: opt_in | opt_out}]")
const testValues = z
  .record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()]))
  .describe("Property key → value, replacing that key of the contact's values or the fallbacks")
const filter = z
  .record(z.string(), z.unknown())
  .describe(
    'A filter in the rule language: {"type": "rule", "field", "operator", "value"} or {"type": "and" | "or", "rules": [...]}. ' +
      "Fields: contact.email, contact.first_name, contact.last_name, contact.created_at, contact.unsubscribed, contact.properties.<key>, " +
      "and contact.segments with member_of / not_member_of. Operators: eq, neq, gt, gte, lt, lte, contains, not_contains, starts_with, " +
      "ends_with, in, exists, is_empty, member_of, not_member_of. At most 4 levels and 50 rules"
  )
const metricsRange = {
  start_date: z.string().optional().describe("YYYY-MM-DD or an RFC 3339 date-time. Defaults to 6 days before end_date"),
  end_date: z.string().optional().describe("YYYY-MM-DD (the whole day) or an RFC 3339 date-time. Defaults to now"),
  timezone: z.string().optional().describe("IANA time zone for date-only bounds and periods, e.g. America/New_York"),
  granularity: z.enum(["hourly", "daily", "weekly", "monthly"]).optional().describe("Period size for the period dimension"),
}
const EMAIL_METRICS =
  "recipients, received, sent, delivered, delivery_delayed, failed, suppressed, canceled, bounced, bounced_transient, bounced_permanent, " +
  "bounced_undetermined, opened, unique_opened, clicked, unique_clicked, complained, unsubscribed, delivery_rate, open_rate, click_rate, " +
  "bounce_rate, complaint_rate, unsubscribe_rate"
const broadcastFields = {
  name: z.string().nullable().optional().describe("Internal name"),
  topic_id: z.string().nullable().optional().describe("Topic UUID: contacts opted out of it are skipped, and the unsubscribe link opts out of it"),
  reply_to: z.union([z.string(), z.array(z.string())]).optional().describe("Reply-to address or addresses"),
  preview_text: z.string().nullable().optional().describe("Inbox preview text (not with template_id)"),
  html: z.string().nullable().optional().describe("HTML body (Handlebars: {{contact.first_name}}, {{{unsubscribe_url}}}). Not with template_id"),
  text: z.string().nullable().optional().describe("Plain-text body. Not with template_id"),
  template_id: z.string().nullable().optional().describe("Email API template id or alias to send instead of html/text"),
}
const automationGraph = {
  steps: z
    .array(z.record(z.string(), z.unknown()))
    .optional()
    .describe(
      "Keyed steps, each {key, type, config}. The first is the only trigger. Types: trigger {event_name, filter_rule?}, " +
        "condition {a filter}, delay {duration: e.g. \"1 day\"}, wait_for_event {event_name, timeout?, filter_rule?}, " +
        "send_email {template: {id, variables?}, from, subject?, reply_to?, topic_id?}, add_to_segment {segment_id}, " +
        "contact_update {first_name?, last_name?, unsubscribed?, properties?}, contact_delete {}. At most 50 steps"
    ),
  connections: z
    .array(
      z.object({
        from: z.string().describe("Origin step key"),
        to: z.string().describe("Destination step key"),
        type: z
          .enum(["default", "condition_met", "condition_not_met", "event_received", "timeout"])
          .optional()
          .describe("Default: default"),
      })
    )
    .optional()
    .describe("Edges between step keys. A step with no outgoing connection ends the run"),
}
const templateFields = {
  alias: z.string().nullable().optional().describe("A unique alias usable in place of the id"),
  subject: z.string().nullable().optional().describe("Default subject"),
  from: z.string().nullable().optional().describe("Default sender"),
  reply_to: z.string().nullable().optional().describe("Default reply-to address"),
  text: z.string().nullable().optional().describe("Plain-text body"),
  preview_text: z.string().nullable().optional().describe("Inbox preview text"),
  variables: z
    .array(
      z.object({
        key: z.string(),
        type: z.enum(["string", "number"]).optional(),
        fallback_value: z.union([z.string(), z.number(), z.null()]).optional(),
      })
    )
    .optional()
    .describe("Declared variables, as [{key, type?, fallback_value?}]"),
  folder_id: z.string().nullable().optional().describe("Template folder UUID"),
}


function need<T>(value: T | undefined, field: string, action: string): T {
  if (value === undefined) throw new PauboxEmailMarketingError(`${field} is required for action ${action}.`)
  return value
}

function refuse(value: unknown, message: string) {
  if (value !== undefined) throw new PauboxEmailMarketingError(message)
}

const SEND_REFUSED =
  "Paubox refused the send (HTTP 409, conflict): either the broadcast is no longer a draft (it may already be scheduled or sending; " +
  "check it with list_broadcasts and broadcast_id before doing anything else), or its audience grew more than 5% past the approved count. " +
  "Don't retry with another count. If it is still a draft, call get_broadcast_audience again, show the person the new recipients_count, " +
  "and send only once they approve it."

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function registerEmailMarketingTools(server: any, options: EmailMarketingToolsOptions): void {
  function tool<S extends z.ZodRawShape>(
    name: string,
    description: string,
    shape: S,
    run: (api: EmailMarketingApi, args: z.infer<z.ZodObject<S>>) => Promise<unknown>
  ) {
    const action = name.replace(/_/g, " ")
    server.tool(name, description, shape, async (args: z.infer<z.ZodObject<S>>) => {
      try {
        const api = options.getApi()
        if (!api) return { content: [{ type: "text" as const, text: options.missingKeyText }] }
        return text(await run(api, args))
      } catch (error) {
        return failure(action, error)
      }
    })
  }

  const contactPath = (contact: string) => `/contacts/${refSegment(contact, "contact")}`

  tool(
    "list_contacts",
    `List contacts. Filter by segment, email substring or status; deleted=true lists soft-deleted contacts that can still be restored. ${LIST_NOTE}`,
    {
      segment_id: z.string().optional().describe("Only contacts in this segment (UUID)"),
      search: z.string().optional().describe("Substring of the email address, at least 3 characters"),
      deleted: z.boolean().optional().describe("List soft-deleted contacts that can still be restored"),
      status: z.array(z.enum(["subscribed", "unsubscribed", "deleted"])).optional().describe("Only contacts in any of these states"),
      ...paging,
    },
    (api, { segment_id, search, deleted, status, ...rest }) =>
      api.get("/contacts", { segment_id, search, deleted, status, ...page(rest) })
  )

  tool(
    "get_contact",
    "Get a contact by UUID or email address. view picks what to read: contact (default) is the contact with its properties ({key: {value, type}}); " +
      "segments, the static segments it was added to and the dynamic segments whose filter it matches now; topics, every topic with its subscription " +
      "(its own choice or the topic's default); activity, its events, emails, opens and clicks (filter with type); engagement, the last 90 days' " +
      "delivered, opened, clicked, open and click rates and last open and click times; consent_history, every unsubscribe and topic opt-in or opt-out. " +
      `segments, topics, activity and consent_history are lists: ${LIST_NOTE}`,
    {
      contact: contactRef,
      view: z
        .enum(["contact", "segments", "topics", "activity", "engagement", "consent_history"])
        .optional()
        .describe("What to read. Default contact"),
      type: z.string().optional().describe("With view activity: only entries of this type, e.g. email.opened"),
      ...paging,
    },
    (api, { contact, view = "contact", type, ...rest }) => {
      const path = contactPath(contact)
      if (view === "contact") return api.get(path)
      if (view === "engagement") return api.get(`${path}/engagement`)
      if (view === "activity") return api.get(`${path}/activity`, { type, ...page(rest) })
      if (view === "consent_history") return api.get(`${path}/consent-history`, page(rest))
      return api.get(`${path}/${view}`, page(rest))
    }
  )

  tool(
    "create_contact",
    "Create a contact, optionally adding it to static segments and setting topic subscriptions. A live contact's email is 409; an email deleted in the last 30 days restores that contact. Returns {object, id, restored}.",
    {
      email: z.string().describe("Email address (compared case-insensitively)"),
      first_name: z.string().nullable().optional(),
      last_name: z.string().nullable().optional(),
      unsubscribed: z.boolean().optional().describe("true unsubscribes the contact from all marketing email"),
      properties: propertyValues.optional(),
      segments: segmentRefs.optional(),
      topics: topicChoices.optional(),
    },
    (api, body) => api.post("/contacts", body)
  )

  tool(
    "update_contact",
    "Update a contact by UUID or email. Send only what changes. properties merges: a key you send is set, null clears it, keys you leave out keep their value. Returns {object, id}.",
    {
      contact: contactRef,
      first_name: z.string().nullable().optional(),
      last_name: z.string().nullable().optional(),
      unsubscribed: z.boolean().optional().describe("true unsubscribes the contact from all marketing email"),
      properties: propertyValues.optional(),
    },
    (api, { contact, ...body }) => api.patch(contactPath(contact), body)
  )

  tool(
    "delete_contact",
    "Soft-delete a contact by UUID or email. It leaves segments, sends and automations at once and can be restored with restore_contact for 30 days. Returns {object, id, deleted: true, restorable_until}.",
    { contact: contactRef },
    (api, { contact }) => api.delete(contactPath(contact))
  )

  tool(
    "restore_contact",
    "Restore a soft-deleted contact (within 30 days of the delete). It keeps its id, segments and topic subscriptions.",
    { contact: contactRef },
    (api, { contact }) => api.post(`${contactPath(contact)}/restore`)
  )

  tool(
    "update_contact_segments",
    "Add a contact to a static segment (action add) or remove it from one (action remove). Adding a member again changes nothing; " +
      "removing a contact that isn't a member is 404; a dynamic segment is 409 (its members come from its filter). List a contact's segments with get_contact view segments.",
    { contact: contactRef, action: z.enum(["add", "remove"]), segment_id: id("Static segment") },
    (api, { contact, action, segment_id }) => {
      const path = `${contactPath(contact)}/segments/${uuidSegment(segment_id, "segment_id")}`
      return action === "add" ? api.post(path) : api.delete(path)
    }
  )

  tool(
    "update_contact_topics",
    "Set a contact's subscription to the topics listed; other topics keep their state. Each change is recorded in the contact's consent history.",
    { contact: contactRef, topics: topicChoices },
    (api, { contact, topics }) => api.patch(`${contactPath(contact)}/topics`, { topics })
  )

  const propertyPath = (propertyId: string) => `/contact-properties/${uuidSegment(propertyId, "property_id")}`
  const propertyValue = z.union([z.string(), z.number(), z.boolean(), z.null()])

  tool(
    "list_contact_properties",
    `List contact property definitions (key, type, label, fallback_value), or get one with property_id. ${LIST_NOTE}`,
    { property_id: id("Contact property").optional().describe("Get this one property (UUID) instead of a list"), ...paging },
    (api, { property_id, ...rest }) =>
      property_id !== undefined ? api.get(propertyPath(property_id)) : api.get("/contact-properties", page(rest))
  )

  tool(
    "manage_contact_property",
    "Create, update or delete a contact property definition. create needs key and type; fallback_value fills {{contact.<key>}} in emails when a contact has no value. " +
      "update changes label or fallback_value (null clears either; key and type are fixed). delete removes the key from every contact, and is 409 while a segment or automation uses it. " +
      "Returns {object, id}, or {object, id, deleted: true} for delete.",
    {
      action: z.enum(["create", "update", "delete"]),
      property_id: z.string().optional().describe("update and delete: the property UUID"),
      key: z.string().optional().describe("create: property key, used as contact.properties.<key>"),
      type: z.enum(["string", "number", "boolean", "date"]).optional().describe("create: value type; date is YYYY-MM-DD"),
      label: z.string().nullable().optional().describe("Display label"),
      fallback_value: propertyValue.optional(),
    },
    (api, { action, property_id, key, type, label, fallback_value }) => {
      if (action === "create") {
        return api.post("/contact-properties", {
          key: need(key, "key", action),
          type: need(type, "type", action),
          label,
          fallback_value,
        })
      }
      const path = propertyPath(need(property_id, "property_id", action))
      if (action === "delete") return api.delete(path)
      refuse(key ?? type, "A contact property's key and type can't change.")
      return api.patch(path, { label, fallback_value })
    }
  )

  const importPath = (importId: string) => `/contacts/imports/${uuidSegment(importId, "import_id")}`

  tool(
    "list_contact_imports",
    "List contact imports, or get one with import_id: status, counts (total, created, updated, skipped, failed), a fresh upload URL while awaiting_upload, " +
      `and failed_rows_url (valid 1 hour) when rows failed. ${LIST_NOTE}`,
    {
      import_id: z.string().optional().describe("Get this one import (UUID) instead of a list"),
      status: z
        .enum(["awaiting_upload", "uploaded", "queued", "in_progress", "completed", "failed", "stopped"])
        .optional(),
      ...paging,
    },
    (api, { import_id, status, ...rest }) =>
      import_id !== undefined ? api.get(importPath(import_id)) : api.get("/contacts/imports", { status, ...page(rest) })
  )

  tool(
    "create_contact_import",
    "Import contacts from a CSV. Either pass csv (the file's text, up to 200 MB): the import starts at once with the column map and options given. " +
      "Or pass file_name, content_type and size_bytes for a large file: the response's upload holds a presigned URL to PUT the file to " +
      "(valid 1 hour), then call preview_contact_import and start_contact_import. Poll list_contact_imports with import_id for progress. Imports never resubscribe a contact. " +
      "Returns the whole import (ContactImport).",
    {
      csv: z.string().optional().describe("CSV text with a header row; starts the import at once"),
      column_map: z
        .record(z.string(), z.unknown())
        .optional()
        .describe(
          'With csv: header text for each field, e.g. {"email": "Email", "first_name": "First name", "properties": {"plan": {"column": "Plan", "type": "string"}}}. ' +
            "Omitted, headers named email, first_name, last_name, unsubscribed or an existing property key are mapped"
        ),
      on_conflict: z.enum(["upsert", "skip"]).optional().describe("With csv: what to do with an existing contact"),
      segments: segmentRefs.optional().describe("With csv: static segments to add every imported contact to, as [{id}]"),
      topics: topicChoices.optional().describe("With csv: topic subscriptions to set, as [{id, subscription}]"),
      trigger_automations: z.boolean().optional().describe("With csv: start automations triggered by contact.created"),
      file_name: z.string().optional().describe("Presigned upload: the file's name"),
      content_type: z.enum(["text/csv", "application/gzip"]).optional().describe("Presigned upload: the file's type"),
      size_bytes: z.number().int().min(1).optional().describe("Presigned upload: the file's exact size in bytes"),
    },
    (api, { csv, column_map, on_conflict, segments, topics, trigger_automations, file_name, content_type, size_bytes }) => {
      if (csv !== undefined) {
        if (size_bytes !== undefined || content_type !== undefined) {
          throw new PauboxEmailMarketingError("Pass csv, or file_name, content_type and size_bytes, not both.")
        }
        const form = new FormData()
        form.append("file", new Blob([csv], { type: "text/csv" }), file_name ?? "contacts.csv")
        if (column_map !== undefined) form.append("column_map", JSON.stringify(column_map))
        if (on_conflict !== undefined) form.append("on_conflict", on_conflict)
        if (segments !== undefined) form.append("segments", JSON.stringify(segments))
        if (topics !== undefined) form.append("topics", JSON.stringify(topics))
        if (trigger_automations !== undefined) form.append("trigger_automations", String(trigger_automations))
        return api.post("/contacts/imports", form)
      }
      if (!file_name || !content_type || size_bytes === undefined) {
        throw new PauboxEmailMarketingError("Pass csv, or all of file_name, content_type and size_bytes.")
      }
      return api.post("/contacts/imports", { file_name, content_type, size_bytes })
    }
  )

  tool(
    "preview_contact_import",
    "Preview an uploaded import file: its headers, up to 10 sample rows and a suggested column map. The first preview marks the import uploaded.",
    { import_id: id("Import") },
    (api, { import_id }) => api.get(`${importPath(import_id)}/preview`)
  )

  tool(
    "start_contact_import",
    "Start an uploaded (or stopped) import with a column map. column_map.email is required and names the header of the email column; " +
      'each key under properties maps to {"column": "<header>", "type"?}. One import per account runs at a time. Returns the whole import (ContactImport).',
    {
      import_id: id("Import"),
      column_map: z
        .object({
          email: z.string().describe("Header of the email column"),
          first_name: z.string().optional(),
          last_name: z.string().optional(),
          unsubscribed: z.string().optional(),
          properties: z
            .record(
              z.string(),
              z.object({ column: z.string(), type: z.enum(["string", "number", "boolean", "date"]).optional() })
            )
            .optional(),
        })
        .describe("Header text of the column that fills each field"),
      on_conflict: z.enum(["upsert", "skip"]).optional().describe("What to do with an existing contact"),
      segments: segmentRefs.optional().describe("Static segments to add every imported contact to, as [{id}]"),
      topics: topicChoices.optional(),
      trigger_automations: z.boolean().optional().describe("Start automations triggered by contact.created"),
    },
    (api, { import_id, ...body }) => api.post(`${importPath(import_id)}/start`, body)
  )

  const segmentPath = (segmentId: string) => `/segments/${uuidSegment(segmentId, "segment_id")}`

  tool(
    "list_segments",
    "List segments, static (members added by hand, imports or forms) and dynamic (members from a filter), or get one with segment_id: its type, filter and linked forms. " +
      LIST_NOTE,
    {
      segment_id: z.string().optional().describe("Get this one segment (UUID) instead of a list"),
      type: z.enum(["static", "dynamic"]).optional(),
      ...paging,
    },
    (api, { segment_id, type, ...rest }) =>
      segment_id !== undefined ? api.get(segmentPath(segment_id)) : api.get("/segments", { type, ...page(rest) })
  )

  tool(
    "list_segment_contacts",
    `List a segment's contacts: a static segment's members, or the contacts a dynamic segment matches now. ${LIST_NOTE}`,
    { segment_id: id("Segment"), ...paging },
    (api, { segment_id, ...rest }) => api.get(`${segmentPath(segment_id)}/contacts`, page(rest))
  )

  tool(
    "preview_segment",
    "Count the contacts a filter matches now and return a sample of the 10 newest, without saving a segment.",
    { filter },
    (api, body) => api.post("/segments/preview", body)
  )

  tool(
    "get_segment_metrics",
    "Get contact counts (all_contacts, subscribers, unsubscribers) overall or for some segments; dimensions=[\"segment\"] breaks them down per segment.",
    {
      metrics: z.array(z.enum(["all_contacts", "subscribers", "unsubscribers"])).optional().describe("Omit for all"),
      dimensions: z.array(z.enum(["segment"])).optional(),
      segment_id: z.array(z.string()).optional().describe("Restrict to these segment UUIDs"),
    },
    (api, query) => api.get("/segments/metrics", query)
  )

  tool(
    "manage_segment",
    "Create, update or delete a segment, or link or unlink a Paubox Forms form. create needs name: omit filter for a static segment, pass one for a dynamic segment " +
      "(check it first with preview_segment); names are unique (409); returns {object, id, name}. update renames a segment or changes a dynamic segment's filter " +
      "(a segment's type never changes). delete is 409 while another segment, a scheduled broadcast or an enabled automation uses it. " +
      "link_form links a form (form_id from list_forms) to a static segment so each submission creates or updates the contact and adds it to the segment; " +
      "a form links to at most one segment (409 names the other). This replaces a form's legacy subscription list. unlink_form unlinks it; the segment and its contacts stay.",
    {
      action: z.enum(["create", "update", "delete", "link_form", "unlink_form"]),
      segment_id: z.string().optional().describe("Every action but create: the segment UUID"),
      name: z.string().optional().describe("create (required) and update: 1-100 characters"),
      filter: filter.optional(),
      form_id: z.string().optional().describe("link_form and unlink_form: the Paubox Forms form id"),
    },
    (api, { action, segment_id, name, filter: rule, form_id }) => {
      if (action === "create") return api.post("/segments", { name: need(name, "name", action), filter: rule })
      const path = segmentPath(need(segment_id, "segment_id", action))
      if (action === "update") return api.patch(path, { name, filter: rule })
      if (action === "delete") return api.delete(path)
      const form = need(form_id, "form_id", action)
      if (action === "link_form") return api.post(`${path}/forms`, { form_id: form })
      return api.delete(`${path}/forms/${refSegment(form, "form_id")}`)
    }
  )

  const topicPath = (topicId: string) => `/topics/${uuidSegment(topicId, "topic_id")}`

  tool(
    "list_topics",
    `List topics, the subscription categories contacts can opt in to or out of, or get one with topic_id. ${LIST_NOTE}`,
    { topic_id: z.string().optional().describe("Get this one topic (UUID) instead of a list"), ...paging },
    (api, { topic_id, ...rest }) => (topic_id !== undefined ? api.get(topicPath(topic_id)) : api.get("/topics", page(rest)))
  )

  tool(
    "manage_topic",
    "Create, update or delete a topic. create needs name and default_subscription, which applies to contacts with no choice of their own and can't change later; " +
      "public topics show on the preferences page. update changes name, description or visibility. delete removes the topic and contacts' choices for it, " +
      "and is 409 while a scheduled or sending broadcast or an enabled automation uses it. Returns {object, id}, or {object, id, deleted: true} for delete.",
    {
      action: z.enum(["create", "update", "delete"]),
      topic_id: z.string().optional().describe("update and delete: the topic UUID"),
      name: z.string().optional().describe("create (required) and update"),
      default_subscription: subscription.optional().describe("create (required): opt_in or opt_out"),
      description: z.string().nullable().optional(),
      visibility: z.enum(["public", "private"]).optional().describe("Default private"),
    },
    (api, { action, topic_id, name, default_subscription, description, visibility }) => {
      if (action === "create") {
        return api.post("/topics", {
          name: need(name, "name", action),
          default_subscription: need(default_subscription, "default_subscription", action),
          description,
          visibility,
        })
      }
      const path = topicPath(need(topic_id, "topic_id", action))
      if (action === "delete") return api.delete(path)
      refuse(default_subscription, "A topic's default_subscription can't change.")
      return api.patch(path, { name, description, visibility })
    }
  )

  const eventPath = (event: string) => `/events/${refSegment(event, "event")}`
  const eventSchema = z.record(z.string(), z.enum(["string", "number", "boolean", "date"]))

  tool(
    "list_events",
    `List event definitions, including the read-only system catalog (system: true), or get one by UUID or name with event. ${LIST_NOTE}`,
    {
      event: z.string().optional().describe("Get this one event definition (UUID or name) instead of a list"),
      system: z.boolean().optional().describe("Only system (true) or custom (false) events"),
      search: z.string().optional().describe("Only names containing this text"),
      ...paging,
    },
    (api, { event, system, search, ...rest }) =>
      event !== undefined ? api.get(eventPath(event)) : api.get("/events", { system, search, ...page(rest) })
  )

  tool(
    "manage_event",
    "Create, update or delete a custom event definition. create needs name (1-100 characters, not a UUID, and not starting with contact., contact_import., email., " +
      "broadcast. or automation.) and takes an optional typed schema. update replaces the schema (null clears it); the name is fixed and system events are 409. " +
      "delete is 409 for a system event, or while an enabled automation's trigger or wait step names it. Returns {object, id}, or {object, id, deleted: true} for delete.",
    {
      action: z.enum(["create", "update", "delete"]),
      event: z.string().optional().describe("update and delete: the event UUID or name"),
      name: z.string().optional().describe("create: the event name"),
      schema: eventSchema.nullable().optional().describe('Payload field → type, e.g. {"plan": "string", "seats": "number"}; null clears it'),
    },
    (api, { action, event, name, schema }) => {
      if (action === "create") return api.post("/events", { name: need(name, "name", action), schema })
      const path = eventPath(need(event, "event", action))
      if (action === "delete") return api.delete(path)
      refuse(name, "An event's name can't change.")
      return api.patch(path, { schema: need(schema, "schema", action) })
    }
  )

  tool(
    "send_event",
    "Send an event for one contact (contact_id or email) or every member of a segment (segment_id). It starts matching automations, which can send email, and wakes runs waiting for it. " +
      "An unknown contact is 404 unless create_contact is true (with email). Returns 202 with the contact or contacts_count.",
    {
      event: z.string().describe("Event name"),
      contact_id: z.string().optional().describe("Contact UUID"),
      email: z.string().optional().describe("Contact email"),
      segment_id: z.string().optional().describe("Segment UUID: send to every current member"),
      payload: z.record(z.string(), z.unknown()).optional().describe("The event's fields; automations read them as event.<field>"),
      create_contact: z.boolean().optional().describe("With email: create the contact if it doesn't exist"),
      first_name: z.string().nullable().optional().describe("With create_contact"),
      last_name: z.string().nullable().optional().describe("With create_contact"),
    },
    (api, body) => {
      const targets = [body.contact_id, body.email, body.segment_id].filter((v) => v !== undefined)
      if (targets.length !== 1) throw new PauboxEmailMarketingError("Pass exactly one of contact_id, email or segment_id.")
      return api.post("/events/send", body)
    }
  )

  const broadcastPath = (broadcastId: string) => `/broadcasts/${uuidSegment(broadcastId, "broadcast_id")}`

  tool(
    "list_broadcasts",
    "List broadcasts, or get one with broadcast_id: content, segment, topic, status and schedule. Statuses: draft, scheduled, queued (sending), sent, canceled, failed. " +
      LIST_NOTE,
    {
      broadcast_id: z.string().optional().describe("Get this one broadcast (UUID) instead of a list"),
      status: z.enum(["draft", "scheduled", "queued", "sent", "canceled", "failed"]).optional(),
      ...paging,
    },
    (api, { broadcast_id, status, ...rest }) =>
      broadcast_id !== undefined ? api.get(broadcastPath(broadcast_id)) : api.get("/broadcasts", { status, ...page(rest) })
  )

  tool(
    "create_broadcast",
    "Create a draft broadcast to a segment. Content is html and/or text, or a template_id. Nothing is sent: check get_broadcast_audience, then send_broadcast. Returns {object, id}.",
    {
      segment_id: z.string().describe("Segment UUID"),
      from: z.string().describe("Sender address on one of your sending domains"),
      subject: z.string().describe("Subject (Handlebars allowed)"),
      ...broadcastFields,
    },
    (api, body) => api.post("/broadcasts", body)
  )

  tool(
    "get_broadcast_metrics",
    `Get broadcast email metrics (counts and rates) for a date range, optionally per period, broadcast or sender domain. One broadcast's results: broadcast_id=[<id>]. Metrics: ${EMAIL_METRICS}.`,
    {
      ...metricsRange,
      metrics: z.array(z.string()).optional().describe("Omit for all"),
      dimensions: z.array(z.enum(["period", "broadcast", "domain"])).optional(),
      broadcast_id: z.array(z.string()).max(100).optional().describe("Restrict to these broadcast UUIDs"),
      domain: z.array(z.string()).optional().describe("Restrict to broadcasts sent from these domains"),
    },
    (api, query) => api.get("/broadcasts/metrics", query)
  )

  tool(
    "update_broadcast",
    "Update a draft broadcast (other statuses are 409). Send only the fields to change; null clears a nullable field.",
    {
      broadcast_id: id("Broadcast"),
      segment_id: z.string().optional().describe("Segment UUID"),
      from: z.string().optional(),
      subject: z.string().optional(),
      ...broadcastFields,
    },
    (api, { broadcast_id, ...body }) => api.patch(broadcastPath(broadcast_id), body)
  )

  tool(
    "delete_broadcast",
    "Delete a draft or scheduled broadcast; a scheduled one is never sent. Other statuses are 409.",
    { broadcast_id: id("Broadcast") },
    (api, { broadcast_id }) => api.delete(broadcastPath(broadcast_id))
  )

  tool(
    "duplicate_broadcast",
    "Copy any broadcast into a new draft (content, segment, topic, sender). Returns the new {object, id}.",
    { broadcast_id: id("Broadcast") },
    (api, { broadcast_id }) => api.post(`${broadcastPath(broadcast_id)}/duplicate`)
  )

  tool(
    "get_broadcast_audience",
    "Count who would receive a draft or scheduled broadcast right now: recipients_count, the segment and topic, and how many are excluded (unsubscribed, topic_opted_out). " +
      `The result's confirmation holds a confirmation_token, valid ${CONFIRMATION_TTL_SECONDS / 60} minutes and tied to this broadcast and this recipients_count. ` +
      "Show the person the count and get their approval, then call send_broadcast with expected_recipients_count set to recipients_count and the confirmation_token. " +
      "A scheduled broadcast's recipients are only listed at dispatch time, so its audience can still change until then.",
    { broadcast_id: id("Broadcast") },
    async (api, { broadcast_id }) => {
      const broadcastId = uuidSegment(broadcast_id, "broadcast_id")
      const audience = await api.get(`/broadcasts/${broadcastId}/audience`)
      const count = (audience as Record<string, unknown> | null)?.recipients_count
      if (typeof count !== "number" || !Number.isInteger(count) || count < 0) return audience
      const { token, expires_at } = issueBroadcastConfirmation(api.account, broadcastId, count)
      return {
        ...(audience as Record<string, unknown>),
        confirmation: {
          confirmation_token: token,
          recipients_count: count,
          expires_at,
          next_step:
            "Tell the person how many contacts this will email and ask them to approve. Only after they say yes, call send_broadcast with this " +
            "broadcast_id, expected_recipients_count and confirmation_token.",
        },
      }
    }
  )

  tool(
    "preview_broadcast",
    "Render a broadcast's subject, preview text, HTML and text for one contact or the property fallbacks. Nothing is sent.",
    {
      broadcast_id: id("Broadcast"),
      contact_id: z.string().optional().describe("Render with this contact's values (UUID)"),
      test_values: testValues.optional(),
    },
    (api, { broadcast_id, ...body }) => api.post(`${broadcastPath(broadcast_id)}/preview`, body)
  )

  tool(
    "send_test_broadcast",
    "Send a test of a broadcast to up to 5 addresses, in any status. The subject is prefixed [Test]; tests never count in recipients or metrics.",
    {
      broadcast_id: id("Broadcast"),
      to: z.union([z.string(), z.array(z.string()).min(1).max(5)]).describe("Address or up to 5 addresses"),
      test_values: testValues.optional(),
    },
    (api, { broadcast_id, ...body }) => api.post(`${broadcastPath(broadcast_id)}/test`, body)
  )

  tool(
    "send_broadcast",
    "Send a draft broadcast now, or schedule it with scheduled_at. It needs a fresh audience read: call get_broadcast_audience, show the person its recipients_count " +
      "and get their approval, then pass that count as expected_recipients_count with the confirmation_token it returned. A token that is missing, expired " +
      `(after ${CONFIRMATION_TTL_SECONDS / 60} minutes) or for another broadcast or count is refused before anything is sent. Where the client supports it, ` +
      "the person also confirms in a dialog. Paubox refuses the send (409) if the audience has grown more than 5% past the count. " +
      "Scheduled sends: that check runs only now, when you schedule; the recipients are only listed at dispatch time (scheduled_at) and aren't checked " +
      "against the count again, so the audience can change before it goes out. Needs a physical address in settings (422 otherwise). " +
      "A broadcast that isn't a draft is 409, so a repeat never sends twice. Returns {object, id, status, scheduled_at}.",
    {
      broadcast_id: id("Broadcast"),
      expected_recipients_count: z.number().int().min(0).describe("The recipients_count the person approved from get_broadcast_audience"),
      confirmation_token: z.string().describe("The confirmation_token get_broadcast_audience returned with that count"),
      scheduled_at: z
        .string()
        .optional()
        .describe('RFC 3339 time or "in <n> minutes|hours|days". Omit (or a past time) to send now'),
    },
    async (api, { broadcast_id, expected_recipients_count, confirmation_token, scheduled_at }) => {
      const broadcastId = uuidSegment(broadcast_id, "broadcast_id")
      const problem = checkBroadcastConfirmation(confirmation_token, api.account, broadcastId, expected_recipients_count)
      if (problem) throw new PauboxEmailMarketingError(problem)
      const when = scheduled_at ? `at ${scheduled_at}` : "now"
      const contacts = `${expected_recipients_count} contact${expected_recipients_count === 1 ? "" : "s"}`
      const outcome = await confirmWithPerson(
        options.elicit,
        `Send Paubox broadcast ${broadcastId} ${when} to ${contacts}? A sent broadcast can't be recalled.`
      )
      if (outcome === "declined") {
        throw new PauboxEmailMarketingError("The person didn't approve the send in the confirmation dialog. Nothing was sent.")
      }
      try {
        return await api.post(`/broadcasts/${broadcastId}/send`, { expected_recipients_count, scheduled_at })
      } catch (error) {
        if (error instanceof PauboxEmailMarketingError && error.status === 409) {
          throw new PauboxEmailMarketingError(SEND_REFUSED, 409, error.code)
        }
        throw error
      }
    }
  )

  tool(
    "cancel_broadcast",
    "Cancel a broadcast. A scheduled one goes back to draft; a queued (sending) one becomes canceled and what hasn't been handed over is dropped. Email already sent isn't recalled.",
    { broadcast_id: id("Broadcast") },
    (api, { broadcast_id }) => api.post(`${broadcastPath(broadcast_id)}/cancel`)
  )

  tool(
    "list_broadcast_recipients",
    `List a broadcast's recipients who had one kind of event (type is required). ${LIST_NOTE}`,
    {
      broadcast_id: id("Broadcast"),
      type: z
        .enum([
          "sent", "delivered", "delivery_delayed", "opened", "clicked", "bounced", "complained",
          "unsubscribed", "suppressed", "failed", "canceled",
        ])
        .describe("Required: the event kind to list recipients for"),
      email: z.string().optional().describe("Recipients whose email contains this text"),
      bounce_type: z.enum(["permanent", "transient", "undetermined"]).optional().describe("With type=bounced"),
      url: z.string().optional().describe("With type=clicked: who clicked this link"),
      ...paging,
    },
    (api, { broadcast_id, type, email, bounce_type, url, ...rest }) => {
      if (!type) throw new PauboxEmailMarketingError("type is required.")
      return api.get(`${broadcastPath(broadcast_id)}/recipients`, { type, email, bounce_type, url, ...page(rest) })
    }
  )

  tool(
    "list_broadcast_clicked_links",
    `List a broadcast's links with their human clicks, most clicked first. ${LIST_NOTE}`,
    { broadcast_id: id("Broadcast"), ...paging },
    (api, { broadcast_id, ...rest }) => api.get(`${broadcastPath(broadcast_id)}/clicked-links`, page(rest))
  )

  const automationPath = (automationId: string) => `/automations/${uuidSegment(automationId, "automation_id")}`

  tool(
    "list_automations",
    "List automations, or get one with automation_id: its version, steps and connections. Statuses: enabled, disabled, draining (open runs finishing). " +
      LIST_NOTE,
    {
      automation_id: z.string().optional().describe("Get this one automation (UUID) instead of a list"),
      status: z.enum(["enabled", "disabled", "draining"]).optional(),
      ...paging,
    },
    (api, { automation_id, status, ...rest }) =>
      automation_id !== undefined ? api.get(automationPath(automation_id)) : api.get("/automations", { status, ...page(rest) })
  )

  tool(
    "create_automation",
    "Create an automation: a graph of keyed steps joined by connections. It is always created disabled; enable it with update_automation status enabled. Returns {object, id}.",
    { name: z.string(), ...automationGraph },
    (api, body) => api.post("/automations", body)
  )

  tool(
    "get_automation_metrics",
    `Get automation metrics for a date range: runs_started, runs_completed, runs_failed, runs_canceled, avg_step_seconds, and email metrics of send steps (${EMAIL_METRICS}).`,
    {
      ...metricsRange,
      metrics: z.array(z.string()).optional().describe("Omit for all"),
      dimensions: z.array(z.enum(["period", "automation", "step"])).optional(),
      automation_id: z.array(z.string()).max(100).optional().describe("Restrict to these automation UUIDs"),
    },
    (api, query) => api.get("/automations/metrics", query)
  )

  tool(
    "update_automation",
    "Update an automation. status enabled starts it (it can then send email to contacts); disabled lets open runs finish (draining). " +
      "The name can change any time; steps and connections only while disabled. Enabling checks the graph, published templates, senders and the physical address (422).",
    {
      automation_id: id("Automation"),
      name: z.string().optional(),
      status: z.enum(["enabled", "disabled"]).optional(),
      ...automationGraph,
    },
    (api, { automation_id, ...body }) => api.patch(automationPath(automation_id), body)
  )

  tool(
    "delete_automation",
    "Delete a disabled automation with its runs and their history. Other statuses are 409.",
    { automation_id: id("Automation") },
    (api, { automation_id }) => api.delete(automationPath(automation_id))
  )

  tool(
    "duplicate_automation",
    "Copy an automation into a new disabled one, which is how a live automation is changed. Returns the new {object, id}.",
    { automation_id: id("Automation") },
    (api, { automation_id }) => api.post(`${automationPath(automation_id)}/duplicate`)
  )

  tool(
    "stop_automation",
    "Stop an automation: no new runs start and open runs finish (draining). cancel_runs true cancels open runs now and disables it.",
    { automation_id: id("Automation"), cancel_runs: z.boolean().optional() },
    (api, { automation_id, cancel_runs }) =>
      api.post(`${automationPath(automation_id)}/stop`, cancel_runs === undefined ? {} : { cancel_runs })
  )

  tool(
    "list_automation_runs",
    `List an automation's runs, each with status, contact_id and automation_version, or get one run with its steps with run_id. ${LIST_NOTE}`,
    {
      automation_id: id("Automation"),
      run_id: z.string().optional().describe("Get this one run (UUID) instead of a list"),
      status: z.array(z.enum(["running", "completed", "failed", "canceled"])).optional(),
      contact_id: z.string().optional().describe("Only this contact's runs (UUID)"),
      ...paging,
    },
    (api, { automation_id, run_id, status, contact_id, ...rest }) => {
      const path = `${automationPath(automation_id)}/runs`
      return run_id !== undefined
        ? api.get(`${path}/${uuidSegment(run_id, "run_id")}`)
        : api.get(path, { status, contact_id, ...page(rest) })
    }
  )

  tool(
    "list_exports",
    "List exports, or get one with export_id. A completed export has rows and a download_url valid for 15 minutes (each read issues a new one and is audited). " +
      `Files are kept 7 days. ${LIST_NOTE}`,
    { export_id: z.string().optional().describe("Get this one export (UUID) and its download link instead of a list"), ...paging },
    (api, { export_id, ...rest }) =>
      export_id !== undefined ? api.get(`/exports/${uuidSegment(export_id, "export_id")}`) : api.get("/exports", page(rest))
  )

  tool(
    "create_export",
    "Start a CSV export in the background, then poll list_exports with export_id. type contacts (optionally segment_id, search, contact_status, or up to 100 contact_ids alone); " +
      "broadcast_recipients or broadcast_analytics (broadcast_id of a broadcast that has started); broadcast_report (1-20 broadcast_ids, or start_date and end_date). " +
      "layout classic gives the previous Paubox Marketing file format (not for broadcast_analytics). Returns the whole export (Export, HTTP 202).",
    {
      type: z.enum(["contacts", "broadcast_recipients", "broadcast_report", "broadcast_analytics"]),
      layout: z.enum(["standard", "classic"]).optional(),
      segment_id: z.string().optional().describe("contacts: only this segment (UUID)"),
      search: z.string().nullable().optional().describe("contacts: email substring, at least 3 characters"),
      contact_status: z.enum(["subscribed", "unsubscribed"]).optional().describe("contacts: only this status"),
      contact_ids: z.array(z.string()).max(100).optional().describe("contacts: only these contact UUIDs"),
      broadcast_id: z.string().optional().describe("broadcast_recipients and broadcast_analytics: the broadcast UUID"),
      broadcast_ids: z.array(z.string()).max(20).optional().describe("broadcast_report: the broadcast UUIDs"),
      start_date: z.string().optional().describe("broadcast_report: range start, YYYY-MM-DD or RFC 3339"),
      end_date: z.string().optional().describe("broadcast_report: range end, inclusive"),
    },
    (api, body) => api.post("/exports", body)
  )

  tool(
    "list_audit_log",
    `List audit log entries (who changed what: actor, action, resource, ip, user_agent), filtered with AND. Entries never hold message content or contact fields. ${LIST_NOTE}`,
    {
      actor_type: z.enum(["user", "api_key", "system"]).optional(),
      actor_id: z.string().optional().describe("Email API key id for api_key actors, IAM user id for user actors"),
      action: z.string().optional().describe("e.g. broadcast.sent"),
      resource_type: z.string().optional(),
      resource_id: z.string().optional(),
      resource_name: z.string().optional().describe("Part of the resource's name"),
      start_date: z.string().optional().describe("Inclusive: RFC 3339 or YYYY-MM-DD (UTC)"),
      end_date: z.string().optional().describe("RFC 3339 (exclusive) or YYYY-MM-DD (the whole day)"),
      ...paging,
    },
    (api, { limit, after, before, ...filters }) => api.get("/audit-log", { ...filters, ...page({ limit, after, before }) })
  )

  tool(
    "get_marketing_settings",
    "Get the account's marketing settings: business (company name, physical address), sending defaults, unsubscribe page branding and auto-pause thresholds.",
    {},
    (api) => api.get("/settings")
  )

  tool(
    "update_marketing_settings",
    "Update marketing settings. A physical address is required before sending a broadcast or enabling an automation. Within a section, omitted fields keep their value and null clears one. Returns the whole settings object.",
    {
      business: z
        .object({ company_name: z.string().nullable().optional(), physical_address: z.string().nullable().optional() })
        .optional(),
      sending: z
        .object({ default_from: z.string().nullable().optional(), default_reply_to: z.string().nullable().optional() })
        .optional(),
      unsubscribe_page: z
        .object({
          primary_color: z.string().nullable().optional().describe("#rrggbb"),
          text_color: z.string().nullable().optional().describe("#rrggbb"),
          background_color: z.string().nullable().optional().describe("#rrggbb"),
          title: z.string().nullable().optional(),
          description: z.string().nullable().optional(),
        })
        .optional(),
      auto_pause: z
        .object({
          enabled: z.boolean().optional(),
          bounce_rate: z.number().min(0).max(100).nullable().optional().describe("Percent"),
          complaint_rate: z.number().min(0).max(100).nullable().optional().describe("Percent"),
        })
        .optional()
        .describe("Fail a broadcast whose bounce or complaint rate crosses these percentages"),
    },
    (api, body) => api.patch("/settings", body)
  )

  const templatePath = (template: string) => `/templates/${refSegment(template, "template")}`
  const templateRef = z.string().describe("Template UUID or alias")

  tool(
    "list_templates",
    `List Email API templates, the templates broadcasts and automations send, or get one by UUID or alias with template: its draft content, status and current version. ${LIST_NOTE}`,
    {
      template: z.string().optional().describe("Get this one template (UUID or alias) instead of a list"),
      folder_id: z.string().optional().describe("Only templates in this folder (UUID)"),
      ...paging,
    },
    (api, { template, folder_id, ...rest }) =>
      template !== undefined ? api.get(templatePath(template)) : api.get("/templates", { folder_id, ...page(rest) })
  )

  tool(
    "create_template",
    "Create a template as a draft. Publish it with publish_template before automations or broadcasts can send it. Returns the whole template.",
    { name: z.string(), html: z.string().describe("HTML body (Handlebars)"), ...templateFields },
    (api, body) => api.post("/templates", body)
  )

  tool(
    "update_template",
    "Update a template's draft. Published versions are unchanged until publish_template. Returns the whole template.",
    { template: templateRef, name: z.string().optional(), html: z.string().optional(), ...templateFields },
    (api, { template, ...body }) => api.patch(templatePath(template), body)
  )

  tool(
    "delete_template",
    "Delete a template.",
    { template: templateRef },
    (api, { template }) => api.delete(templatePath(template))
  )

  tool(
    "publish_template",
    "Publish a template's draft as a new version, which sends then use. With version_id, revert instead: publish a copy of that earlier version as a new version and " +
      "reset the draft to it. Returns the whole template.",
    { template: templateRef, version_id: z.string().optional().describe("Revert to this published version (UUID) instead of publishing the draft") },
    (api, { template, version_id }) =>
      version_id !== undefined
        ? api.post(`${templatePath(template)}/revert`, { version_id: uuidSegment(version_id, "version_id") })
        : api.post(`${templatePath(template)}/publish`)
  )

  tool(
    "duplicate_template",
    "Copy a template into a new draft template. Returns the whole new template.",
    { template: templateRef },
    (api, { template }) => api.post(`${templatePath(template)}/duplicate`)
  )

  tool(
    "render_template",
    "Render a template's published or draft content with variables. Nothing is sent.",
    {
      template: templateRef,
      variables: z.record(z.string(), z.unknown()).optional().describe("Variable values"),
      version: z.enum(["published", "draft"]).optional(),
    },
    (api, { template, ...body }) => api.post(`${templatePath(template)}/render`, body)
  )

  tool(
    "list_template_versions",
    `List a template's published versions, or get one with version_id. ${LIST_NOTE}`,
    {
      template: templateRef,
      version_id: z.string().optional().describe("Get this one version (UUID) instead of a list"),
      ...paging,
    },
    (api, { template, version_id, ...rest }) =>
      version_id !== undefined
        ? api.get(`${templatePath(template)}/versions/${uuidSegment(version_id, "version_id")}`)
        : api.get(`${templatePath(template)}/versions`, page(rest))
  )

  const folderPath = (folderId: string) => `/template-folders/${uuidSegment(folderId, "folder_id")}`

  tool(
    "list_template_folders",
    `List template folders, or get one with folder_id. ${LIST_NOTE}`,
    { folder_id: z.string().optional().describe("Get this one folder (UUID) instead of a list"), ...paging },
    (api, { folder_id, ...rest }) => (folder_id !== undefined ? api.get(folderPath(folder_id)) : api.get("/template-folders", page(rest)))
  )

  tool(
    "manage_template_folder",
    "Create (name), rename (update with folder_id and name) or delete (folder_id) a template folder. Returns the whole folder, or {object, id, deleted: true} for delete.",
    {
      action: z.enum(["create", "update", "delete"]),
      folder_id: z.string().optional().describe("update and delete: the folder UUID"),
      name: z.string().optional().describe("create and update: the folder name"),
    },
    (api, { action, folder_id, name }) => {
      if (action === "create") return api.post("/template-folders", { name: need(name, "name", action) })
      const path = folderPath(need(folder_id, "folder_id", action))
      if (action === "delete") return api.delete(path)
      return api.patch(path, { name: need(name, "name", action) })
    }
  )

  const suppressionPath = (suppression: string) => `/suppressions/${refSegment(suppression, "suppression")}`
  const suppressionReason = z.enum(["hard_bounce", "complaint", "manual", "unsubscribe"])

  tool(
    "list_suppressions",
    `List suppressed addresses, which the Email API never sends to, or get one by UUID or email address with suppression. ${LIST_NOTE}`,
    {
      suppression: z.string().optional().describe("Get this one suppression (UUID or email address) instead of a list"),
      origin: z.enum(["bounce", "complaint", "manual", "unsubscribe"]).optional(),
      reason: suppressionReason.optional(),
      ...paging,
    },
    (api, { suppression, origin, reason, ...rest }) =>
      suppression !== undefined
        ? api.get(suppressionPath(suppression))
        : api.get("/suppressions", { origin, reason, ...page(rest) })
  )

  tool(
    "add_suppressions",
    "Suppress addresses so the Email API never sends them any email (transactional or marketing) until the suppression is removed. One address takes an optional reason " +
      "and source and returns the whole suppression; re-adding never lowers an existing reason. Up to 100 addresses are suppressed with reason manual, " +
      "an address already suppressed keeps its reason, and an invalid address is 422 with nothing written.",
    {
      emails: z.array(z.string()).min(1).max(100).describe("The addresses to suppress"),
      reason: suppressionReason.optional().describe("One address only. Default manual"),
      source: z.string().nullable().optional().describe("One address only: where the suppression came from"),
    },
    (api, { emails, reason, source }) => {
      if (emails.length === 1) return api.post("/suppressions", { email: emails[0], reason, source })
      if (reason !== undefined || source !== undefined) {
        throw new PauboxEmailMarketingError("reason and source apply to one address; several addresses are suppressed with reason manual.")
      }
      return api.post("/suppressions/batch/add", { emails })
    }
  )

  tool(
    "remove_suppressions",
    "Remove up to 100 suppressions, by emails or by ids (exactly one of the two), so the Email API can send to those addresses again. " +
      "One address or id returns {object, id, deleted: true}; several return only the rows that existed.",
    {
      emails: z.array(z.string()).min(1).max(100).optional(),
      ids: z.array(z.string()).min(1).max(100).optional(),
    },
    (api, { emails, ids }) => {
      if ((emails === undefined) === (ids === undefined)) {
        throw new PauboxEmailMarketingError("Pass exactly one of emails or ids.")
      }
      const refs = emails ?? ids ?? []
      if (refs.length === 1) return api.delete(suppressionPath(refs[0]))
      return api.post("/suppressions/batch/remove", emails !== undefined ? { emails } : { ids })
    }
  )
}
