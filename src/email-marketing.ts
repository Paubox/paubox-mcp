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
  const params = new URLSearchParams()
  for (const [key, value] of Object.entries(query)) {
    if (value === undefined || value === null) continue
    if (Array.isArray(value)) {
      if (value.length > 0) params.set(key, value.join(","))
      continue
    }
    params.set(key, String(value))
  }
  const encoded = params.toString()
  return encoded ? `?${encoded}` : ""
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

export function emailMarketingError(status: number, raw: string): PauboxEmailMarketingError {
  let parsed: unknown
  try {
    parsed = raw ? JSON.parse(raw) : undefined
  } catch {
    parsed = undefined
  }
  const body = parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {}
  const code = typeof body.name === "string" ? body.name : undefined
  const detail =
    typeof body.message === "string" ? body.message : legacyDetail(body) ?? (parsed === undefined ? raw.trim().slice(0, 300) : "")
  let hint = ""
  if (code === "invalid_api_key") hint = " The API key needs the email_api or marketing scope."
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
    get: (path: string, query?: Record<string, QueryValue>) => request("GET", path, { query }),
    post: (path: string, body?: unknown) => request("POST", path, { body }),
    patch: (path: string, body: unknown) => request("PATCH", path, { body }),
    delete: (path: string) => request("DELETE", path),
  }
}

export type EmailMarketingApi = ReturnType<typeof createEmailMarketingApi>

export interface EmailMarketingToolsOptions {
  getApi(): EmailMarketingApi | null
  missingKeyText: string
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
    "get_contact",
    "Get a contact by UUID or email address, with its properties ({key: {value, type}}).",
    { contact: contactRef },
    (api, { contact }) => api.get(contactPath(contact))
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
    "list_contact_segments",
    `List the segments a contact belongs to: static segments it was added to and dynamic segments whose filter it matches now. ${LIST_NOTE}`,
    { contact: contactRef, ...paging },
    (api, { contact, ...rest }) => api.get(`${contactPath(contact)}/segments`, page(rest))
  )

  tool(
    "add_contact_to_segment",
    "Add a contact to a static segment. Adding a member again changes nothing; a dynamic segment is 409 (its members come from its filter).",
    { contact: contactRef, segment_id: id("Static segment") },
    (api, { contact, segment_id }) =>
      api.post(`${contactPath(contact)}/segments/${uuidSegment(segment_id, "segment_id")}`)
  )

  tool(
    "remove_contact_from_segment",
    "Remove a contact from a static segment. 404 when the contact isn't a member; a dynamic segment is 409.",
    { contact: contactRef, segment_id: id("Static segment") },
    (api, { contact, segment_id }) =>
      api.delete(`${contactPath(contact)}/segments/${uuidSegment(segment_id, "segment_id")}`)
  )

  tool(
    "list_contact_topics",
    `List every topic with the contact's subscription (its own choice, or the topic's default). ${LIST_NOTE}`,
    { contact: contactRef, ...paging },
    (api, { contact, ...rest }) => api.get(`${contactPath(contact)}/topics`, page(rest))
  )

  tool(
    "update_contact_topics",
    "Set a contact's subscription to the topics listed; other topics keep their state. Each change is recorded in the contact's consent history.",
    { contact: contactRef, topics: topicChoices },
    (api, { contact, topics }) => api.patch(`${contactPath(contact)}/topics`, { topics })
  )

  tool(
    "list_contact_activity",
    `List a contact's activity (events, emails, opens, clicks), newest first. ${LIST_NOTE}`,
    { contact: contactRef, type: z.string().optional().describe("Only entries of this type, e.g. email.opened"), ...paging },
    (api, { contact, type, ...rest }) => api.get(`${contactPath(contact)}/activity`, { type, ...page(rest) })
  )

  tool(
    "get_contact_engagement",
    "Get a contact's engagement over the last 90 days: delivered, opened, clicked, open and click rates, and last open and click times.",
    { contact: contactRef },
    (api, { contact }) => api.get(`${contactPath(contact)}/engagement`)
  )

  tool(
    "list_contact_consent_history",
    `List every consent change (unsubscribes and topic opt-ins and opt-outs) for a contact's email. ${LIST_NOTE}`,
    { contact: contactRef, ...paging },
    (api, { contact, ...rest }) => api.get(`${contactPath(contact)}/consent-history`, page(rest))
  )

  tool(
    "list_contact_properties",
    `List contact property definitions (key, type, label, fallback_value). ${LIST_NOTE}`,
    { ...paging },
    (api, args) => api.get("/contact-properties", page(args))
  )

  tool(
    "create_contact_property",
    "Define a contact property. fallback_value fills {{contact.<key>}} in emails when a contact has no value. Returns {object, id}.",
    {
      key: z.string().describe("Property key, used as contact.properties.<key>"),
      type: z.enum(["string", "number", "boolean", "date"]).describe("Value type; date is YYYY-MM-DD"),
      label: z.string().nullable().optional().describe("Display label"),
      fallback_value: z.union([z.string(), z.number(), z.boolean(), z.null()]).optional(),
    },
    (api, body) => api.post("/contact-properties", body)
  )

  tool(
    "get_contact_property",
    "Get a contact property definition by UUID.",
    { property_id: id("Contact property") },
    (api, { property_id }) => api.get(`/contact-properties/${uuidSegment(property_id, "property_id")}`)
  )

  tool(
    "update_contact_property",
    "Update a contact property's label or fallback_value (the key and type are fixed). null clears either.",
    {
      property_id: id("Contact property"),
      label: z.string().nullable().optional(),
      fallback_value: z.union([z.string(), z.number(), z.boolean(), z.null()]).optional(),
    },
    (api, { property_id, ...body }) => api.patch(`/contact-properties/${uuidSegment(property_id, "property_id")}`, body)
  )

  tool(
    "delete_contact_property",
    "Delete a contact property and remove its key from every contact. 409 while a segment or automation uses it.",
    { property_id: id("Contact property") },
    (api, { property_id }) => api.delete(`/contact-properties/${uuidSegment(property_id, "property_id")}`)
  )

  tool(
    "list_contact_imports",
    `List contact imports. ${LIST_NOTE}`,
    {
      status: z
        .enum(["awaiting_upload", "uploaded", "queued", "in_progress", "completed", "failed", "stopped"])
        .optional(),
      ...paging,
    },
    (api, { status, ...rest }) => api.get("/contacts/imports", { status, ...page(rest) })
  )

  tool(
    "create_contact_import",
    "Import contacts from a CSV. Either pass csv (the file's text, up to 200 MB): the import starts at once with the column map and options given. " +
      "Or pass file_name, content_type and size_bytes for a large file: the response's upload holds a presigned URL to PUT the file to " +
      "(valid 1 hour), then call preview_contact_import and start_contact_import. Poll get_contact_import for progress. Imports never resubscribe a contact.",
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
    "get_contact_import",
    "Get a contact import: status, counts (total, created, updated, skipped, failed), a fresh upload URL while awaiting_upload, and failed_rows_url (valid 1 hour) when rows failed.",
    { import_id: id("Import") },
    (api, { import_id }) => api.get(`/contacts/imports/${uuidSegment(import_id, "import_id")}`)
  )

  tool(
    "preview_contact_import",
    "Preview an uploaded import file: its headers, up to 10 sample rows and a suggested column map. The first preview marks the import uploaded.",
    { import_id: id("Import") },
    (api, { import_id }) => api.get(`/contacts/imports/${uuidSegment(import_id, "import_id")}/preview`)
  )

  tool(
    "start_contact_import",
    "Start an uploaded (or stopped) import with a column map. column_map.email is required and names the header of the email column; " +
      'each key under properties maps to {"column": "<header>", "type"?}. One import per account runs at a time.',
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
    (api, { import_id, ...body }) => api.post(`/contacts/imports/${uuidSegment(import_id, "import_id")}/start`, body)
  )

  const segmentPath = (segmentId: string) => `/segments/${uuidSegment(segmentId, "segment_id")}`

  tool(
    "list_segments",
    `List segments, static (members added by hand, imports or forms) and dynamic (members from a filter). ${LIST_NOTE}`,
    { type: z.enum(["static", "dynamic"]).optional(), ...paging },
    (api, { type, ...rest }) => api.get("/segments", { type, ...page(rest) })
  )

  tool(
    "create_segment",
    "Create a segment. Omit filter for a static segment; pass a filter for a dynamic one (check it first with preview_segment). Names are unique (409). Returns {object, id, name}.",
    { name: z.string().describe("1-100 characters"), filter: filter.optional() },
    (api, body) => api.post("/segments", body)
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
    "get_segment",
    "Get a segment by UUID: its type, filter and linked forms.",
    { segment_id: id("Segment") },
    (api, { segment_id }) => api.get(segmentPath(segment_id))
  )

  tool(
    "update_segment",
    "Rename a segment or change a dynamic segment's filter. A segment's type never changes.",
    { segment_id: id("Segment"), name: z.string().optional(), filter: filter.optional() },
    (api, { segment_id, ...body }) => api.patch(segmentPath(segment_id), body)
  )

  tool(
    "delete_segment",
    "Delete a segment. 409 while another segment, a scheduled broadcast or an enabled automation uses it.",
    { segment_id: id("Segment") },
    (api, { segment_id }) => api.delete(segmentPath(segment_id))
  )

  tool(
    "list_segment_contacts",
    `List a segment's contacts: a static segment's members, or the contacts a dynamic segment matches now. ${LIST_NOTE}`,
    { segment_id: id("Segment"), ...paging },
    (api, { segment_id, ...rest }) => api.get(`${segmentPath(segment_id)}/contacts`, page(rest))
  )

  tool(
    "link_form_to_segment",
    "Link a Paubox Forms form to a static segment: each submission creates or updates the contact and adds it to the segment. " +
      "A form links to at most one segment (409 names the other). This replaces a form's legacy subscription list.",
    { segment_id: id("Static segment"), form_id: z.string().describe("Paubox Forms form id (from list_forms)") },
    (api, { segment_id, form_id }) => api.post(`${segmentPath(segment_id)}/forms`, { form_id })
  )

  tool(
    "unlink_form_from_segment",
    "Unlink a Paubox Forms form from a segment. The segment and its contacts stay.",
    { segment_id: id("Segment"), form_id: z.string().describe("Paubox Forms form id") },
    (api, { segment_id, form_id }) => api.delete(`${segmentPath(segment_id)}/forms/${refSegment(form_id, "form_id")}`)
  )

  const topicPath = (topicId: string) => `/topics/${uuidSegment(topicId, "topic_id")}`

  tool(
    "list_topics",
    `List topics: the subscription categories contacts can opt in to or out of. ${LIST_NOTE}`,
    { ...paging },
    (api, args) => api.get("/topics", page(args))
  )

  tool(
    "create_topic",
    "Create a topic. default_subscription applies to contacts with no choice of their own and can't change later. public topics show on the preferences page. Returns {object, id}.",
    {
      name: z.string(),
      default_subscription: subscription.describe("opt_in or opt_out"),
      description: z.string().nullable().optional(),
      visibility: z.enum(["public", "private"]).optional().describe("Default private"),
    },
    (api, body) => api.post("/topics", body)
  )

  tool(
    "get_topic",
    "Get a topic by UUID.",
    { topic_id: id("Topic") },
    (api, { topic_id }) => api.get(topicPath(topic_id))
  )

  tool(
    "update_topic",
    "Update a topic's name, description or visibility (default_subscription is fixed).",
    {
      topic_id: id("Topic"),
      name: z.string().optional(),
      description: z.string().nullable().optional(),
      visibility: z.enum(["public", "private"]).optional(),
    },
    (api, { topic_id, ...body }) => api.patch(topicPath(topic_id), body)
  )

  tool(
    "delete_topic",
    "Delete a topic and contacts' choices for it. 409 while a scheduled or sending broadcast or an enabled automation uses it.",
    { topic_id: id("Topic") },
    (api, { topic_id }) => api.delete(topicPath(topic_id))
  )

  const eventPath = (event: string) => `/events/${refSegment(event, "event")}`

  tool(
    "list_events",
    `List event definitions, including the read-only system catalog (system: true). ${LIST_NOTE}`,
    {
      system: z.boolean().optional().describe("Only system (true) or custom (false) events"),
      search: z.string().optional().describe("Only names containing this text"),
      ...paging,
    },
    (api, { system, search, ...rest }) => api.get("/events", { system, search, ...page(rest) })
  )

  tool(
    "create_event",
    "Define a custom event with an optional typed schema. Names are 1-100 characters, not a UUID, and can't start with contact., contact_import., email., broadcast. or automation. Returns {object, id}.",
    {
      name: z.string(),
      schema: z
        .record(z.string(), z.enum(["string", "number", "boolean", "date"]))
        .nullable()
        .optional()
        .describe('Payload field → type, e.g. {"plan": "string", "seats": "number"}'),
    },
    (api, body) => api.post("/events", body)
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

  tool(
    "get_event",
    "Get an event definition by UUID or name.",
    { event: z.string().describe("Event UUID or name") },
    (api, { event }) => api.get(eventPath(event))
  )

  tool(
    "update_event",
    "Replace a custom event's schema (null clears it). The name is fixed; system events are 409.",
    {
      event: z.string().describe("Event UUID or name"),
      schema: z.record(z.string(), z.enum(["string", "number", "boolean", "date"])).nullable().describe("Payload field → type, or null"),
    },
    (api, { event, schema }) => api.patch(eventPath(event), { schema })
  )

  tool(
    "delete_event",
    "Delete a custom event definition. 409 for a system event, or while an enabled automation's trigger or wait step names it.",
    { event: z.string().describe("Event UUID or name") },
    (api, { event }) => api.delete(eventPath(event))
  )

  const broadcastPath = (broadcastId: string) => `/broadcasts/${uuidSegment(broadcastId, "broadcast_id")}`

  tool(
    "list_broadcasts",
    `List broadcasts. Statuses: draft, scheduled, queued (sending), sent, canceled, failed. ${LIST_NOTE}`,
    { status: z.enum(["draft", "scheduled", "queued", "sent", "canceled", "failed"]).optional(), ...paging },
    (api, { status, ...rest }) => api.get("/broadcasts", { status, ...page(rest) })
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
    "get_broadcast",
    "Get a broadcast by UUID: content, segment, topic, status and schedule.",
    { broadcast_id: id("Broadcast") },
    (api, { broadcast_id }) => api.get(broadcastPath(broadcast_id))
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
      "Show this to the person and get their approval before send_broadcast, passing recipients_count as expected_recipients_count.",
    { broadcast_id: id("Broadcast") },
    (api, { broadcast_id }) => api.get(`${broadcastPath(broadcast_id)}/audience`)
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
    "Send a draft broadcast now, or schedule it with scheduled_at. First call get_broadcast_audience and get the person's approval of the count, then pass it as expected_recipients_count: " +
      "Paubox refuses the send (409) if the audience has grown more than 5% past it. Needs a physical address in settings (422 otherwise). " +
      "A broadcast that isn't a draft is 409 naming its status, so a repeat never sends twice. Returns {object, id, status, scheduled_at}.",
    {
      broadcast_id: id("Broadcast"),
      expected_recipients_count: z.number().int().min(0).describe("The recipients_count the person approved from get_broadcast_audience"),
      scheduled_at: z
        .string()
        .optional()
        .describe('RFC 3339 time or "in <n> minutes|hours|days". Omit (or a past time) to send now'),
    },
    (api, { broadcast_id, ...body }) => api.post(`${broadcastPath(broadcast_id)}/send`, body)
  )

  tool(
    "cancel_broadcast",
    "Cancel a broadcast. A scheduled one goes back to draft; a queued (sending) one becomes canceled and what hasn't been handed over is dropped. Email already sent isn't recalled.",
    { broadcast_id: id("Broadcast") },
    (api, { broadcast_id }) => api.post(`${broadcastPath(broadcast_id)}/cancel`)
  )

  tool(
    "list_broadcast_recipients",
    `List a broadcast's recipients who had one kind of event. ${LIST_NOTE}`,
    {
      broadcast_id: id("Broadcast"),
      type: z.enum([
        "sent", "delivered", "delivery_delayed", "opened", "clicked", "bounced", "complained",
        "unsubscribed", "suppressed", "failed", "canceled",
      ]),
      email: z.string().optional().describe("Recipients whose email contains this text"),
      bounce_type: z.enum(["permanent", "transient", "undetermined"]).optional().describe("With type=bounced"),
      url: z.string().optional().describe("With type=clicked: who clicked this link"),
      ...paging,
    },
    (api, { broadcast_id, type, email, bounce_type, url, ...rest }) =>
      api.get(`${broadcastPath(broadcast_id)}/recipients`, { type, email, bounce_type, url, ...page(rest) })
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
    `List automations. Statuses: enabled, disabled, draining (open runs finishing). ${LIST_NOTE}`,
    { status: z.enum(["enabled", "disabled", "draining"]).optional(), ...paging },
    (api, { status, ...rest }) => api.get("/automations", { status, ...page(rest) })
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
    "get_automation",
    "Get an automation by UUID with its version, steps and connections.",
    { automation_id: id("Automation") },
    (api, { automation_id }) => api.get(automationPath(automation_id))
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
    `List an automation's runs, each with status, contact_id and automation_version. ${LIST_NOTE}`,
    {
      automation_id: id("Automation"),
      status: z.array(z.enum(["running", "completed", "failed", "canceled"])).optional(),
      contact_id: z.string().optional().describe("Only this contact's runs (UUID)"),
      ...paging,
    },
    (api, { automation_id, status, contact_id, ...rest }) =>
      api.get(`${automationPath(automation_id)}/runs`, { status, contact_id, ...page(rest) })
  )

  tool(
    "get_automation_run",
    "Get one automation run with its steps.",
    { automation_id: id("Automation"), run_id: id("Run") },
    (api, { automation_id, run_id }) => api.get(`${automationPath(automation_id)}/runs/${uuidSegment(run_id, "run_id")}`)
  )

  tool(
    "list_exports",
    `List exports. Read one with get_export for its download link. ${LIST_NOTE}`,
    { ...paging },
    (api, args) => api.get("/exports", page(args))
  )

  tool(
    "create_export",
    "Start a CSV export in the background, then poll get_export. type contacts (optionally segment_id, search, contact_status, or up to 100 contact_ids alone); " +
      "broadcast_recipients or broadcast_analytics (broadcast_id of a broadcast that has started); broadcast_report (1-20 broadcast_ids, or start_date and end_date). " +
      "layout classic gives the previous Paubox Marketing file format (not for broadcast_analytics).",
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
    "get_export",
    "Get an export. When completed it has rows and a download_url valid for 15 minutes (each read issues a new one and is audited). Files are kept 7 days.",
    { export_id: id("Export") },
    (api, { export_id }) => api.get(`/exports/${uuidSegment(export_id, "export_id")}`)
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
    `List Email API templates, the templates broadcasts and automations send. ${LIST_NOTE}`,
    { folder_id: z.string().optional().describe("Only templates in this folder (UUID)"), ...paging },
    (api, { folder_id, ...rest }) => api.get("/templates", { folder_id, ...page(rest) })
  )

  tool(
    "create_template",
    "Create a template as a draft. Publish it with publish_template before automations or broadcasts can send it.",
    { name: z.string(), html: z.string().describe("HTML body (Handlebars)"), ...templateFields },
    (api, body) => api.post("/templates", body)
  )

  tool(
    "get_template",
    "Get a template by UUID or alias, with its draft content, status and current version.",
    { template: templateRef },
    (api, { template }) => api.get(templatePath(template))
  )

  tool(
    "update_template",
    "Update a template's draft. Published versions are unchanged until publish_template.",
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
    "Publish a template's draft as a new version, which sends then use.",
    { template: templateRef },
    (api, { template }) => api.post(`${templatePath(template)}/publish`)
  )

  tool(
    "duplicate_template",
    "Copy a template into a new draft template.",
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
    "revert_template",
    "Publish a copy of an earlier version as a new version and reset the draft to it.",
    { template: templateRef, version_id: id("Template version") },
    (api, { template, version_id }) => api.post(`${templatePath(template)}/revert`, { version_id })
  )

  tool(
    "list_template_versions",
    `List a template's published versions. ${LIST_NOTE}`,
    { template: templateRef, ...paging },
    (api, { template, ...rest }) => api.get(`${templatePath(template)}/versions`, page(rest))
  )

  tool(
    "get_template_version",
    "Get one published version of a template.",
    { template: templateRef, version_id: id("Template version") },
    (api, { template, version_id }) =>
      api.get(`${templatePath(template)}/versions/${uuidSegment(version_id, "version_id")}`)
  )

  const folderPath = (folderId: string) => `/template-folders/${uuidSegment(folderId, "folder_id")}`

  tool(
    "list_template_folders",
    `List template folders. ${LIST_NOTE}`,
    { ...paging },
    (api, args) => api.get("/template-folders", page(args))
  )

  tool(
    "create_template_folder",
    "Create a template folder.",
    { name: z.string() },
    (api, body) => api.post("/template-folders", body)
  )

  tool(
    "get_template_folder",
    "Get a template folder by UUID.",
    { folder_id: id("Template folder") },
    (api, { folder_id }) => api.get(folderPath(folder_id))
  )

  tool(
    "update_template_folder",
    "Rename a template folder.",
    { folder_id: id("Template folder"), name: z.string() },
    (api, { folder_id, name }) => api.patch(folderPath(folder_id), { name })
  )

  tool(
    "delete_template_folder",
    "Delete a template folder.",
    { folder_id: id("Template folder") },
    (api, { folder_id }) => api.delete(folderPath(folder_id))
  )

  const suppressionPath = (suppression: string) => `/suppressions/${refSegment(suppression, "suppression")}`
  const suppressionRef = z.string().describe("Suppression UUID or email address")

  tool(
    "list_suppressions",
    `List suppressed addresses, which the Email API never sends to. ${LIST_NOTE}`,
    {
      origin: z.enum(["bounce", "complaint", "manual", "unsubscribe"]).optional(),
      reason: z.enum(["hard_bounce", "complaint", "manual", "unsubscribe"]).optional(),
      ...paging,
    },
    (api, { origin, reason, ...rest }) => api.get("/suppressions", { origin, reason, ...page(rest) })
  )

  tool(
    "create_suppression",
    "Suppress an address so the Email API never sends to it. Re-adding never lowers an existing reason.",
    {
      email: z.string(),
      reason: z.enum(["hard_bounce", "complaint", "manual", "unsubscribe"]).optional().describe("Default manual"),
      source: z.string().nullable().optional(),
    },
    (api, body) => api.post("/suppressions", body)
  )

  tool(
    "get_suppression",
    "Get a suppression by UUID or email address.",
    { suppression: suppressionRef },
    (api, { suppression }) => api.get(suppressionPath(suppression))
  )

  tool(
    "delete_suppression",
    "Remove a suppression by UUID or email address, so the Email API can send to the address again.",
    { suppression: suppressionRef },
    (api, { suppression }) => api.delete(suppressionPath(suppression))
  )

  tool(
    "add_suppressions",
    "Suppress up to 100 addresses at once (reason manual). An address already suppressed keeps its reason. An invalid address is 422 and nothing is written.",
    { emails: z.array(z.string()).min(1).max(100) },
    (api, body) => api.post("/suppressions/batch/add", body)
  )

  tool(
    "remove_suppressions",
    "Remove up to 100 suppressions, by emails or by ids (exactly one). Only rows that existed are returned.",
    {
      emails: z.array(z.string()).min(1).max(100).optional(),
      ids: z.array(z.string()).min(1).max(100).optional(),
    },
    (api, { emails, ids }) => {
      if ((emails === undefined) === (ids === undefined)) {
        throw new PauboxEmailMarketingError("Pass exactly one of emails or ids.")
      }
      return api.post("/suppressions/batch/remove", emails !== undefined ? { emails } : { ids })
    }
  )
}
