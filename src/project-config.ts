// paubox.toml: the account as a file, shared by the hosted server and the
// stdio package. Mirrors paubox-cli's `paubox config pull|diff|push`
// (src/lib/project/ there); keep the file format and the planning rules in
// step with it, so a file pulled by one client pushes cleanly from the other.
//
// An MCP server can't read or write the caller's disk, so where the CLI
// reads paubox.toml and the .hbs/.json files it points at, these tools take
// and return a `files` map: path relative to paubox.toml → file content.
// The agent writes that map to disk and sends it back after editing.
//
// The design rests on four rules:
// - A section absent from paubox.toml is unmanaged: never read or changed.
// - Resources on the account that a managed section doesn't list are kept,
//   and deleted only with prune.
// - Anything that would make the apply fail part-way and can be seen in
//   advance (unknown ids, unresolvable passwords, a new form without a
//   customer id) is a plan error, and blocks the whole apply.
// - apply takes the plan_id that plan returned and refuses if the plan has
//   changed since, so what is applied is exactly what the caller reviewed.

import { createHash } from "node:crypto"
// smol-toml's types are ESM-only and the stdio package compiles to CommonJS,
// while the tests run as ESM. A dynamic import() works in all three (tsc
// keeps it as import() under Node16), so the parser loads lazily, once.
type SmolToml = typeof import("smol-toml", { with: { "resolution-mode": "import" } })
let toml: Promise<SmolToml> | undefined
const loadToml = () => (toml ??= import("smol-toml") as Promise<SmolToml>)
import { z } from "zod"

// ---------------------------------------------------------------------------
// The file format
// ---------------------------------------------------------------------------

export interface ProjectConfig {
  version: 1
  project?: { forms_customer_id?: number }
  domains?: DomainConfig[]
  webhooks?: WebhookConfig[]
  receiving?: ReceivingDomainConfig[]
  templates?: TemplateConfig[]
  forms?: FormConfig[]
}

export interface DnsExpectation {
  purpose: string
  type: string
  name: string
  value: string
  required: boolean
}

export interface DomainConfig {
  name: string
  verify?: boolean
  dns?: DnsExpectation[]
}

export interface WebhookConfig {
  id?: string
  url: string
  events: string[]
  enabled?: boolean
}

export interface MailboxConfig {
  name: string
  quota_bytes?: number
  password?: string
}

export interface ReceivingDomainConfig {
  id?: number
  domain?: string
  slug?: string
  mailboxes?: MailboxConfig[]
}

export interface TemplateConfig {
  /** Names repeat on real accounts, so templates are matched by id. Absent for a new one. */
  id?: number
  name: string
  file: string
}

export interface FormConfig {
  id?: string
  title: string
  schema: string
  description?: string
  recipient?: string
  active?: boolean
  vanity_url?: string
  subscription_list_id?: string
}

export const PROJECT_SECTIONS = ["domains", "webhooks", "receiving", "templates", "forms"] as const
export type Section = (typeof PROJECT_SECTIONS)[number]

export const PROJECT_FILE = "paubox.toml"
const ASSET_DIR = "paubox"

/** Every problem found, with its key path, so one round fixes them all. */
export class ProjectConfigError extends Error {
  constructor(message: string, readonly problems: string[] = []) {
    super(problems.length > 1 ? `${message}\n${problems.map((p) => `- ${p}`).join("\n")}` : message)
    this.name = "ProjectConfigError"
  }
}

const ENV_REF = /^env\(([A-Za-z_][A-Za-z0-9_]*)\)$/
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export function envReference(value: string): string | null {
  const match = ENV_REF.exec(value)
  return match ? match[1] : null
}

type Table = Record<string, unknown>

class Checker {
  readonly problems: string[] = []

  fail(path: string, message: string): void {
    this.problems.push(`${path}: ${message}`)
  }

  table(value: unknown, path: string): Table | null {
    if (value === null || typeof value !== "object" || Array.isArray(value)) {
      this.fail(path, "must be a table")
      return null
    }
    return value as Table
  }

  keys(table: Table, path: string, allowed: readonly string[]): void {
    for (const key of Object.keys(table)) {
      if (!allowed.includes(key)) this.fail(`${path}.${key}`, `unknown key (expected one of: ${allowed.join(", ")})`)
    }
  }

  string(table: Table, key: string, path: string, required: boolean): string | undefined {
    const value = table[key]
    if (value === undefined) {
      if (required) this.fail(`${path}.${key}`, "is required")
      return undefined
    }
    if (typeof value !== "string" || (required && value.trim() === "")) {
      this.fail(`${path}.${key}`, required ? "must be a non-empty string" : "must be a string")
      return undefined
    }
    return value
  }

  boolean(table: Table, key: string, path: string): boolean | undefined {
    const value = table[key]
    if (value === undefined) return undefined
    if (typeof value !== "boolean") {
      this.fail(`${path}.${key}`, "must be true or false")
      return undefined
    }
    return value
  }

  integer(table: Table, key: string, path: string): number | undefined {
    const value = table[key]
    if (value === undefined) return undefined
    if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
      this.fail(`${path}.${key}`, "must be a non-negative integer")
      return undefined
    }
    return value
  }

  stringArray(table: Table, key: string, path: string): string[] {
    const value = table[key]
    if (!Array.isArray(value) || value.some((v) => typeof v !== "string" || v === "")) {
      this.fail(`${path}.${key}`, value === undefined ? "is required" : "must be an array of non-empty strings")
      return []
    }
    return value as string[]
  }

  unique<T>(items: T[], keyOf: (item: T) => string | undefined, path: string, what: string): void {
    const seen = new Set<string>()
    for (const item of items) {
      const key = keyOf(item)
      if (key === undefined) continue
      if (seen.has(key)) this.fail(path, `duplicate ${what} "${key}"`)
      seen.add(key)
    }
  }

  entries(root: Table, key: string): { table: Table; path: string }[] | undefined {
    if (root[key] === undefined) return undefined
    if (!Array.isArray(root[key])) {
      this.fail(key, "must be an array of tables")
      return []
    }
    return (root[key] as unknown[]).flatMap((item, i) => {
      const table = this.table(item, `${key}[${i}]`)
      return table ? [{ table, path: `${key}[${i}]` }] : []
    })
  }
}

export async function parseProject(text: string): Promise<ProjectConfig> {
  const { parse } = await loadToml()
  let doc: unknown
  try {
    doc = parse(text)
  } catch (err) {
    const message = err instanceof Error ? err.message.split("\n")[0] : String(err)
    throw new ProjectConfigError(`paubox.toml is not valid TOML: ${message}`)
  }

  const c = new Checker()
  const root = c.table(doc, "paubox.toml") ?? {}
  c.keys(root, "paubox.toml", ["version", "project", ...PROJECT_SECTIONS])
  if (root.version !== 1) c.fail("version", root.version === undefined ? "is required (set `version = 1`)" : "must be 1")

  const config: ProjectConfig = { version: 1 }

  if (root.project !== undefined) {
    const project = c.table(root.project, "project")
    if (project) {
      c.keys(project, "project", ["forms_customer_id"])
      const id = c.integer(project, "forms_customer_id", "project")
      config.project = id !== undefined ? { forms_customer_id: id } : {}
    }
  }

  const domains = c.entries(root, "domains")
  if (domains) {
    config.domains = domains.map(({ table, path }) => {
      c.keys(table, path, ["name", "verify", "dns"])
      const domain: DomainConfig = { name: (c.string(table, "name", path, true) ?? "").toLowerCase() }
      const verify = c.boolean(table, "verify", path)
      if (verify !== undefined) domain.verify = verify
      if (table.dns !== undefined) {
        domain.dns = (Array.isArray(table.dns) ? table.dns : []).flatMap((r, i) => {
          const rpath = `${path}.dns[${i}]`
          const record = c.table(r, rpath)
          if (!record) return []
          c.keys(record, rpath, ["purpose", "type", "name", "value", "required"])
          return [{
            purpose: c.string(record, "purpose", rpath, true) ?? "",
            type: c.string(record, "type", rpath, true) ?? "",
            name: c.string(record, "name", rpath, true) ?? "",
            value: c.string(record, "value", rpath, true) ?? "",
            required: c.boolean(record, "required", rpath) ?? true,
          }]
        })
        if (!Array.isArray(table.dns)) c.fail(`${path}.dns`, "must be an array of tables")
      }
      return domain
    })
    c.unique(config.domains, (d) => d.name || undefined, "domains", "domain")
  }

  const webhooks = c.entries(root, "webhooks")
  if (webhooks) {
    config.webhooks = webhooks.map(({ table, path }) => {
      c.keys(table, path, ["id", "url", "events", "enabled"])
      const hook: WebhookConfig = {
        url: c.string(table, "url", path, true) ?? "",
        events: c.stringArray(table, "events", path),
      }
      const id = c.string(table, "id", path, false)
      if (id !== undefined) {
        if (!UUID_RE.test(id)) c.fail(`${path}.id`, "must be a UUID (omit it for a new subscription)")
        hook.id = id
      }
      if (hook.url && !/^https:\/\//i.test(hook.url)) c.fail(`${path}.url`, "must be an https URL")
      const enabled = c.boolean(table, "enabled", path)
      if (enabled !== undefined) hook.enabled = enabled
      return hook
    })
    c.unique(config.webhooks, (w) => w.id, "webhooks", "id")
  }

  const receiving = c.entries(root, "receiving")
  if (receiving) {
    config.receiving = receiving.map(({ table, path }) => {
      c.keys(table, path, ["id", "domain", "slug", "mailboxes"])
      const entry: ReceivingDomainConfig = {}
      const id = c.integer(table, "id", path)
      if (id !== undefined) entry.id = id
      const domain = c.string(table, "domain", path, false)
      if (domain !== undefined) entry.domain = domain.toLowerCase()
      const slug = c.string(table, "slug", path, false)
      if (slug !== undefined) entry.slug = slug
      if (entry.id === undefined && entry.domain === undefined && entry.slug === undefined) {
        c.fail(path, "needs `domain` (an existing receiving domain) or `slug` (a new one)")
      }
      if (table.mailboxes !== undefined) {
        entry.mailboxes = (Array.isArray(table.mailboxes) ? table.mailboxes : []).flatMap((b, i) => {
          const bpath = `${path}.mailboxes[${i}]`
          const box = c.table(b, bpath)
          if (!box) return []
          c.keys(box, bpath, ["name", "quota_bytes", "password"])
          const mailbox: MailboxConfig = { name: c.string(box, "name", bpath, true) ?? "" }
          const quota = c.integer(box, "quota_bytes", bpath)
          if (quota !== undefined) mailbox.quota_bytes = quota
          const password = c.string(box, "password", bpath, false)
          if (password !== undefined) {
            if (envReference(password) === null) c.fail(`${bpath}.password`, "must be env(VAR_NAME), never a literal password")
            mailbox.password = password
          }
          return [mailbox]
        })
        if (!Array.isArray(table.mailboxes)) c.fail(`${path}.mailboxes`, "must be an array of tables")
        c.unique(entry.mailboxes, (m) => m.name || undefined, `${path}.mailboxes`, "mailbox")
      }
      return entry
    })
    c.unique(config.receiving, (d) => d.domain, "receiving", "domain")
  }

  const templates = c.entries(root, "templates")
  if (templates) {
    config.templates = templates.map(({ table, path }) => {
      c.keys(table, path, ["id", "name", "file"])
      const template: TemplateConfig = {
        name: c.string(table, "name", path, true) ?? "",
        file: c.string(table, "file", path, true) ?? "",
      }
      const id = c.integer(table, "id", path)
      if (id !== undefined) template.id = id
      return template
    })
    // Ids, not names: names repeat on real accounts.
    c.unique(config.templates, (t) => (t.id === undefined ? undefined : String(t.id)), "templates", "id")
  }

  const forms = c.entries(root, "forms")
  if (forms) {
    config.forms = forms.map(({ table, path }) => {
      c.keys(table, path, ["id", "title", "schema", "description", "recipient", "active", "vanity_url", "subscription_list_id"])
      const form: FormConfig = {
        title: c.string(table, "title", path, true) ?? "",
        schema: c.string(table, "schema", path, true) ?? "",
      }
      const id = c.string(table, "id", path, false)
      if (id !== undefined) form.id = id
      for (const key of ["description", "recipient", "vanity_url", "subscription_list_id"] as const) {
        const value = c.string(table, key, path, false)
        if (value !== undefined) form[key] = value
      }
      const active = c.boolean(table, "active", path)
      if (active !== undefined) form.active = active
      return form
    })
    c.unique(config.forms, (f) => f.id, "forms", "id")
  }

  if (c.problems.length > 0) {
    throw new ProjectConfigError(
      c.problems.length === 1 ? `paubox.toml is invalid: ${c.problems[0]}` : `paubox.toml has ${c.problems.length} problems:`,
      c.problems
    )
  }
  return config
}

// ---------------------------------------------------------------------------
// Files: paubox.toml plus the template bodies and form definitions it names
// ---------------------------------------------------------------------------

export type ProjectFiles = Record<string, string>

export interface LoadedProject {
  config: ProjectConfig
  /** Index into config.templates → body; by position, because names repeat. */
  templateBodies: Map<number, string>
  formSchemas: Map<number, unknown>
}

function normalizePath(path: string): string {
  return path.replace(/\\/g, "/").replace(/^(\.\/)+/, "")
}

export async function loadProject(files: ProjectFiles): Promise<LoadedProject> {
  const byPath = new Map(Object.entries(files).map(([k, v]) => [normalizePath(k), v]))
  const text = byPath.get(PROJECT_FILE)
  if (text === undefined) {
    throw new ProjectConfigError(
      `files must include "${PROJECT_FILE}". Call pull_project_config to get one from the account.`
    )
  }
  const config = await parseProject(text)
  const problems: string[] = []
  const read = (rel: string, where: string): string | null => {
    const content = byPath.get(normalizePath(rel))
    if (content === undefined) problems.push(`${where}: "${rel}" is not in files; include it, keyed by that path`)
    return content ?? null
  }

  const templateBodies = new Map<number, string>()
  config.templates?.forEach((t, i) => {
    const body = read(t.file, `templates[${i}].file`)
    if (body !== null) templateBodies.set(i, body)
  })

  const formSchemas = new Map<number, unknown>()
  config.forms?.forEach((f, i) => {
    const text = read(f.schema, `forms[${i}].schema`)
    if (text === null) return
    try {
      formSchemas.set(i, JSON.parse(text))
    } catch (err) {
      problems.push(`forms[${i}].schema: ${f.schema} is not valid JSON (${(err as Error).message})`)
    }
  })

  if (problems.length > 0) {
    throw new ProjectConfigError(
      problems.length === 1 ? problems[0] : `paubox.toml points at ${problems.length} files that are missing or invalid:`,
      problems
    )
  }
  return { config, templateBodies, formSchemas }
}

export function slugify(value: string, fallback: string): string {
  const slug = value
    .normalize("NFKD")
    .replace(/[^\w\s-]/g, "")
    .trim()
    .toLowerCase()
    .replace(/[\s_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60)
  return slug || fallback
}

export function normalizeFormJson(value: unknown): unknown {
  if (typeof value === "string") {
    try {
      return JSON.parse(value)
    } catch {
      return value
    }
  }
  return value ?? null
}

export function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_key, v: unknown) =>
    v && typeof v === "object" && !Array.isArray(v)
      ? Object.fromEntries(Object.entries(v as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b)))
      : v
  )
}

// ---------------------------------------------------------------------------
// The account
// ---------------------------------------------------------------------------

interface DnsRecord extends DnsExpectation {
  status: string
  failure_reason: string | null
}
export interface RemoteDomain { id: number; name: string; status: string; dns_records: DnsRecord[] }
export interface RemoteWebhook { id: string; target_url: string; status: string; events: string[] }
export interface RemoteMailbox { id: number | string; name: string; quota_bytes?: number }
export interface RemoteReceiving {
  domain: { id: number; domain: string; capabilities?: { receiving?: boolean } }
  mailboxes: RemoteMailbox[]
}
export interface RemoteTemplate { id: number; name: string; body: string }
export interface RemoteForm {
  id: string
  title: string
  description: string | null
  recipient: string | null
  active: boolean
  vanity_url: string | null
  subscription_list_id: string | null
  customer_id: number | null
  form_json: unknown
}

export interface RemoteState {
  domains?: RemoteDomain[]
  webhooks?: RemoteWebhook[]
  receiving?: RemoteReceiving[]
  templates?: RemoteTemplate[]
  forms?: RemoteForm[]
  skipped: { section: Section; reason: string }[]
}

export type FetchLike = (url: string, init: RequestInit) => Promise<Response>

export interface ProjectApiOptions {
  apiKey: string
  /** e.g. https://api.paubox.com; each service adds its own /v1/... path. */
  baseUrl: string
  fetch: FetchLike
  timeoutMs?: number
}

export class ProjectApiError extends Error {
  constructor(message: string, readonly status: number) {
    super(message)
    this.name = "ProjectApiError"
  }
}

// The services use three envelopes between them; read whichever arrived.
function errorDetail(raw: string): string {
  try {
    const body = JSON.parse(raw) as Record<string, unknown>
    const errors = body.errors
    if (Array.isArray(errors)) {
      const parts = errors.map((e) => (e && typeof e === "object" ? (e as Table).details ?? (e as Table).title : e)).filter(Boolean)
      if (parts.length > 0) return parts.join("; ")
    }
    for (const key of ["message", "details", "detail", "error", "title"]) {
      if (typeof body[key] === "string") return body[key] as string
    }
  } catch {
    // not JSON
  }
  return raw.trim().slice(0, 300)
}

export function createProjectApi({ apiKey, baseUrl, fetch, timeoutMs = 15000 }: ProjectApiOptions) {
  const base = baseUrl.replace(/\/+$/, "")
  const email = `${base}/v1/email`
  const webhooks = `${base}/v1/webhooks/endpoints`
  const forms = `${base}/v1/forms/api/forms`

  async function call<T>(url: string, method = "GET", body?: unknown): Promise<T> {
    const isForm = typeof FormData !== "undefined" && body instanceof FormData
    const response = await fetch(url, {
      method,
      headers: {
        Authorization: `Bearer ${apiKey.trim()}`,
        // fetch sets the multipart boundary itself.
        ...(body !== undefined && !isForm ? { "Content-Type": "application/json" } : {}),
      },
      body: body === undefined ? undefined : isForm ? (body as FormData) : JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    })
    const raw = await response.text().catch(() => "")
    if (!response.ok) {
      const detail = errorDetail(raw)
      throw new ProjectApiError(`HTTP ${response.status}${detail ? `: ${detail}` : ""}`, response.status)
    }
    if (!raw) return {} as T
    try {
      return JSON.parse(raw) as T
    } catch {
      return {} as T
    }
  }

  const id = (value: string | number) => encodeURIComponent(String(value))

  function templateForm(name: string | undefined, body: string | undefined): FormData {
    const form = new FormData()
    if (name !== undefined) form.append("data[name]", name)
    if (body !== undefined) form.append("data[body]", new Blob([body], { type: "text/x-handlebars-template" }), `${name ?? "template"}.hbs`)
    return form
  }

  return {
    listDomains: async () => (await call<{ data: RemoteDomain[] }>(`${email}/domains`)).data ?? [],
    addDomain: async (name: string) => (await call<{ data: RemoteDomain }>(`${email}/domains`, "POST", { name })).data,
    verifyDomain: (domainId: number) => call(`${email}/domains/${id(domainId)}/verify`, "POST"),
    deleteDomain: (domainId: number) => call(`${email}/domains/${id(domainId)}`, "DELETE"),

    async listWebhooks(): Promise<RemoteWebhook[]> {
      const out: RemoteWebhook[] = []
      for (let page = 1; page <= 50; page++) {
        const result = await call<{ data: RemoteWebhook[]; page_info?: { count: number } }>(`${webhooks}?page=${page}&items=100`)
        out.push(...(result.data ?? []))
        if ((result.data ?? []).length < 100 || out.length >= (result.page_info?.count ?? 0)) break
      }
      return out
    },
    createWebhook: async (target_url: string, events: string[]) =>
      (await call<{ data: RemoteWebhook & { signing_secret: string } }>(webhooks, "POST", { target_url, events })).data,
    updateWebhook: (hookId: string, changes: Record<string, unknown>) => call(`${webhooks}/${id(hookId)}`, "PATCH", changes),
    deleteWebhook: (hookId: string) => call(`${webhooks}/${id(hookId)}`, "DELETE"),

    listReceivingDomains: async () =>
      (await call<{ data: RemoteReceiving["domain"][] }>(`${email}/receiving/domains`)).data ?? [],
    listMailboxes: async (domainId: number) =>
      (await call<{ data: RemoteMailbox[] }>(`${email}/receiving/domains/${id(domainId)}/mailboxes`)).data ?? [],
    createReceivingDomain: async (slug: string) =>
      (await call<{ data: { id: number; domain: string } }>(`${email}/receiving/domains`, "POST", { slug })).data,
    createMailbox: (domainId: number, box: { name: string; password: string; quota_bytes?: number }) =>
      call(`${email}/receiving/domains/${id(domainId)}/mailboxes`, "POST", box),
    deleteMailbox: (domainId: number, mailboxId: number | string) =>
      call(`${email}/receiving/domains/${id(domainId)}/mailboxes/${id(mailboxId)}`, "DELETE"),
    deleteReceivingDomain: (domainId: number) => call(`${email}/receiving/domains/${id(domainId)}`, "DELETE"),

    async listTemplates(): Promise<RemoteTemplate[]> {
      const body = await call<{ templates?: RemoteTemplate[]; data?: RemoteTemplate[] }>(`${email}/dynamic_templates`)
      return body.templates ?? body.data ?? []
    },
    createTemplate: (name: string, body: string) => call<RemoteTemplate>(`${email}/dynamic_templates`, "POST", templateForm(name, body)),
    updateTemplate: (templateId: number, name: string, body: string) =>
      call(`${email}/dynamic_templates/${id(templateId)}`, "PATCH", templateForm(name, body)),
    deleteTemplate: (templateId: number) => call(`${email}/dynamic_templates/${id(templateId)}`, "DELETE"),

    async listForms(customerId?: number): Promise<RemoteForm[]> {
      const out: RemoteForm[] = []
      for (let page = 1; page <= 50; page++) {
        const query = new URLSearchParams({ archived: "false", page: String(page), items: "100" })
        if (customerId !== undefined) query.set("customer_id", String(customerId))
        const result = await call<{ results: RemoteForm[]; page_info?: { pages: number } }>(`${forms}?${query}`)
        out.push(...(result.results ?? []))
        if (page >= (result.page_info?.pages ?? 1) || (result.results ?? []).length === 0) break
      }
      // The list may leave the definition out; the single GET carries it.
      return Promise.all(
        out.map(async (f) => (f.form_json == null ? (await call<{ data: RemoteForm }>(`${forms}/${id(f.id)}`)).data : f))
      )
    },
    createForm: (body: Record<string, unknown>) => call<{ id: string }>(forms, "POST", body),
    updateForm: (formId: string, changes: Record<string, unknown>) => call(`${forms}/${id(formId)}`, "PUT", changes),
    archiveForm: (formId: string) => call(`${forms}/${id(formId)}/archive`, "POST"),
  }
}

export type ProjectApi = ReturnType<typeof createProjectApi>

export async function fetchRemote(
  api: ProjectApi,
  sections: readonly Section[],
  formsCustomerId?: number
): Promise<RemoteState> {
  const state: RemoteState = { skipped: [] }
  const want = new Set(sections)
  if (want.has("domains")) state.domains = await api.listDomains()
  if (want.has("webhooks")) state.webhooks = await api.listWebhooks()
  if (want.has("receiving")) {
    // The list also carries domains with receiving turned off; leave those out.
    const domains = (await api.listReceivingDomains()).filter((d) => d.capabilities?.receiving !== false)
    state.receiving = await Promise.all(domains.map(async (domain) => ({ domain, mailboxes: await api.listMailboxes(domain.id) })))
  }
  if (want.has("templates")) state.templates = await api.listTemplates()
  if (want.has("forms")) {
    try {
      state.forms = await api.listForms(formsCustomerId)
    } catch (err) {
      // The Forms API infers the customer from the key, but only a key with
      // the forms scope or full access may list forms; a plain Email API key
      // gets 401. Skip that one section rather than fail the whole pull.
      if (!(err instanceof ProjectApiError) || ![401, 403].includes(err.status)) throw err
      state.skipped.push({
        section: "forms",
        reason: `${err.message}. Listing forms needs an API key with the forms scope or full access`,
      })
    }
  }
  return state
}

// ---------------------------------------------------------------------------
// Pull: account → files
// ---------------------------------------------------------------------------

function uniquePath(base: string, ext: string, used: Set<string>): string {
  let candidate = `${base}${ext}`
  for (let n = 2; used.has(candidate); n++) candidate = `${base}-${n}${ext}`
  used.add(candidate)
  return candidate
}

const HEADER = `# paubox.toml — declarative configuration for your Paubox account.
#
# \`paubox config pull\` (CLI) or pull_project_config (MCP) writes this file;
# edit it, preview with \`paubox config diff\` / plan_project_config, and apply
# with \`paubox config push\` / apply_project_config.
#
# A section left out of this file is not managed: push never touches it.
# Resources on the account but missing from a section are kept unless you
# push with prune. [[domains.dns]] records are what Paubox expects you to
# publish; push compares them but cannot change them.
#
# Never write a secret here. Mailbox passwords take env(VAR_NAME), read from
# the environment only when the mailbox is created.
`

export async function renderProject(config: ProjectConfig): Promise<string> {
  const { stringify } = await loadToml()
  const ordered: Record<string, unknown> = { version: config.version }
  if (config.project && Object.keys(config.project).length > 0) ordered.project = config.project
  for (const key of PROJECT_SECTIONS) if (config[key] !== undefined) ordered[key] = config[key]
  return `${HEADER}\n${stringify(ordered)}\n`
}

/**
 * The files for the account's state. `previous` (the file being refreshed)
 * keeps its sections that couldn't be read, its chosen asset paths, and the
 * local-only settings the API has no field for (verify, mailbox passwords).
 */
export async function pullFiles(remote: RemoteState, previous?: ProjectConfig): Promise<ProjectFiles> {
  const config: ProjectConfig = { version: 1 }
  const files: ProjectFiles = {}
  const used = new Set<string>()

  if (previous?.project) config.project = { ...previous.project }
  const customerId = remote.forms?.find((f) => f.customer_id != null)?.customer_id
  if (customerId != null && config.project?.forms_customer_id === undefined) {
    config.project = { ...config.project, forms_customer_id: customerId }
  }
  for (const { section } of remote.skipped) {
    const kept = previous?.[section]
    if (kept !== undefined) (config as unknown as Table)[section] = kept
  }

  if (remote.domains) {
    const before = new Map(previous?.domains?.map((d) => [d.name, d]))
    config.domains = [...remote.domains]
      .sort((a, b) => a.name.localeCompare(b.name))
      .map((d) => {
        const entry: DomainConfig = { name: d.name.toLowerCase() }
        const verify = before.get(entry.name)?.verify
        if (verify !== undefined) entry.verify = verify
        entry.dns = dnsExpectations(d.dns_records)
        return entry
      })
  }

  if (remote.webhooks) {
    config.webhooks = [...remote.webhooks]
      .sort((a, b) => a.target_url.localeCompare(b.target_url) || a.id.localeCompare(b.id))
      .map((w) => ({ id: w.id, url: w.target_url, events: [...w.events].sort(), enabled: w.status !== "disabled" }))
  }

  if (remote.receiving) {
    const passwords = new Map<string, Map<string, string | undefined>>()
    for (const d of previous?.receiving ?? []) {
      if (d.domain) passwords.set(d.domain, new Map(d.mailboxes?.map((m) => [m.name, m.password])))
    }
    config.receiving = [...remote.receiving]
      .sort((a, b) => String(a.domain.domain).localeCompare(String(b.domain.domain)))
      .map(({ domain, mailboxes }) => {
        const name = String(domain.domain).toLowerCase()
        return {
          id: domain.id,
          domain: name,
          mailboxes: [...mailboxes]
            .sort((a, b) => a.name.localeCompare(b.name))
            .map((m) => {
              const box: MailboxConfig = { name: m.name }
              if (typeof m.quota_bytes === "number") box.quota_bytes = m.quota_bytes
              const password = passwords.get(name)?.get(m.name)
              if (password) box.password = password
              return box
            }),
        }
      })
  }

  if (remote.templates) {
    // Keep the paths the previous file chose, matched by id: names repeat.
    const before = new Map(previous?.templates?.filter((t) => t.id !== undefined).map((t) => [t.id as number, t.file]))
    config.templates = [...remote.templates]
      .sort((a, b) => a.name.localeCompare(b.name) || a.id - b.id)
      .map((t) => {
        const kept = before.get(t.id)
        // Same-named templates get -2, -3… so neither overwrites the other.
        const file =
          kept && !used.has(kept)
            ? kept
            : uniquePath(`${ASSET_DIR}/templates/${slugify(t.name, `template-${t.id}`)}`, ".hbs", used)
        used.add(file)
        files[file] = t.body
        return { id: t.id, name: t.name, file }
      })
  }

  if (remote.forms) {
    const before = new Map(previous?.forms?.filter((f) => f.id).map((f) => [f.id as string, f.schema]))
    config.forms = [...remote.forms]
      .sort((a, b) => a.title.localeCompare(b.title) || a.id.localeCompare(b.id))
      .map((f) => {
        const schema =
          before.get(f.id) ?? uniquePath(`${ASSET_DIR}/forms/${slugify(f.title, `form-${f.id.slice(0, 8)}`)}`, ".json", used)
        used.add(schema)
        files[schema] = `${JSON.stringify(normalizeFormJson(f.form_json), null, 2)}\n`
        const entry: FormConfig = { id: f.id, title: f.title, schema }
        if (f.description) entry.description = f.description
        if (f.recipient) entry.recipient = f.recipient
        entry.active = f.active
        if (f.vanity_url) entry.vanity_url = f.vanity_url
        if (f.subscription_list_id) entry.subscription_list_id = f.subscription_list_id
        return entry
      })
  }

  return { [PROJECT_FILE]: await renderProject(config), ...files }
}

function dnsExpectations(records: DnsExpectation[]): DnsExpectation[] {
  return records.map(({ purpose, type, name, value, required }) => ({ purpose, type, name, value, required }))
}

// ---------------------------------------------------------------------------
// Plan: files vs account
// ---------------------------------------------------------------------------

export type Action = "create" | "update" | "delete" | "verify"

export interface ApplyResult {
  notes?: string[]
  data?: Record<string, unknown>
}

export interface Change {
  section: Section
  action: Action
  target: string
  details: string[]
  destructive: boolean
  apply(): Promise<ApplyResult | void>
}

export interface Plan {
  changes: Change[]
  unmanaged: { section: Section; target: string }[]
  warnings: string[]
  errors: string[]
  skipped: { section: Section; reason: string }[]
}

export interface PlanOptions {
  prune: boolean
  /**
   * Where `env(VAR)` mailbox passwords resolve. Undefined on the hosted
   * server, which has no access to the caller's environment.
   */
  env?: Record<string, string | undefined>
}

export function serializePlan(plan: Plan) {
  return {
    changes: plan.changes.map(({ section, action, target, details, destructive }) => ({
      section,
      action,
      target,
      details,
      destructive,
    })),
    unmanaged: plan.unmanaged,
    warnings: plan.warnings,
    errors: plan.errors,
    skipped: plan.skipped,
  }
}

/**
 * A fingerprint of what was reviewed: the plan, the files and the account
 * state it was computed from. apply_project_config recomputes it and refuses
 * on a mismatch. The plan alone isn't enough: "body: changed" reads the same
 * whatever the template now says in the dashboard.
 */
export function planId(plan: Plan, files: ProjectFiles, remote: RemoteState): string {
  const fingerprint = canonicalJson({ plan: serializePlan(plan), files, remote })
  return `plan_${createHash("sha256").update(fingerprint).digest("hex").slice(0, 16)}`
}

const show = (value: unknown) => (value === undefined || value === null || value === "" ? "(none)" : JSON.stringify(value))

function sameSet(a: string[], b: string[]): boolean {
  const left = [...new Set(a)].sort()
  const right = [...new Set(b)].sort()
  return left.length === right.length && left.every((v, i) => v === right[i])
}

const dnsKey = (r: DnsExpectation) => [r.purpose, r.type.toUpperCase(), r.name.toLowerCase(), r.value, r.required].join("\u0000")

class Planner {
  readonly plan: Plan

  constructor(
    private readonly project: LoadedProject,
    private readonly api: ProjectApi,
    private readonly options: PlanOptions,
    skipped: RemoteState["skipped"]
  ) {
    this.plan = { changes: [], unmanaged: [], warnings: [], errors: [], skipped: [...skipped] }
  }

  private add(change: Change): void {
    this.plan.changes.push(change)
  }

  private extra(section: Section, target: string, remove: () => Promise<unknown>): void {
    if (this.options.prune) {
      this.add({ section, action: "delete", target, details: [], destructive: true, apply: async () => void (await remove()) })
    } else {
      this.plan.unmanaged.push({ section, target })
    }
  }

  domains(remote: RemoteDomain[]): void {
    const byName = new Map(remote.map((d) => [d.name.toLowerCase(), d]))
    for (const domain of this.project.config.domains ?? []) {
      const existing = byName.get(domain.name)
      byName.delete(domain.name)
      if (!existing) {
        this.add({
          section: "domains",
          action: "create",
          target: domain.name,
          details: [],
          destructive: false,
          apply: async () => {
            const created = await this.api.addDomain(domain.name)
            return {
              notes: [
                `Publish the DNS records for ${domain.name}, then plan and apply again to verify. Pull to record them in paubox.toml.`,
              ],
              data: { id: created?.id, dns_records: dnsExpectations(created?.dns_records ?? []) },
            }
          },
        })
        continue
      }
      if (domain.dns) {
        const expected = new Set(dnsExpectations(existing.dns_records).map(dnsKey))
        const recorded = new Set(domain.dns.map(dnsKey))
        if (expected.size !== recorded.size || [...expected].some((k) => !recorded.has(k))) {
          this.plan.warnings.push(
            `domains: Paubox now expects different DNS records for ${domain.name} than paubox.toml lists. ` +
              "DNS records are set by Paubox, not by apply; pull to refresh them."
          )
        }
      }
      if (existing.status !== "verified") {
        if (domain.verify === false) {
          this.plan.warnings.push(`domains: ${domain.name} is ${existing.status} (verify = false, so apply leaves it).`)
        } else {
          this.add({
            section: "domains",
            action: "verify",
            target: domain.name,
            details: [
              `status: ${existing.status}`,
              ...existing.dns_records
                .filter((r) => r.required && r.status !== "verified")
                .map((r) => `${r.purpose.toUpperCase()} ${r.type} ${r.name}: ${r.failure_reason ?? r.status}`),
            ],
            destructive: false,
            apply: async () => {
              await this.api.verifyDomain(existing.id)
              return { notes: [`Paubox is rechecking DNS for ${domain.name}; results in about a minute.`] }
            },
          })
        }
      }
    }
    for (const [name, existing] of byName) this.extra("domains", name, () => this.api.deleteDomain(existing.id))
  }

  webhooks(remote: RemoteWebhook[]): void {
    const local = this.project.config.webhooks ?? []
    const unmatched = new Map(remote.map((w) => [w.id, w]))
    const pairs: [WebhookConfig, RemoteWebhook | undefined][] = []
    for (const hook of local.filter((h) => h.id)) {
      const existing = unmatched.get(hook.id as string)
      if (!existing) {
        this.plan.errors.push(
          `webhooks: no subscription ${hook.id} on this account (${hook.url}). Remove the id to create it, or pull to refresh ids.`
        )
        continue
      }
      unmatched.delete(existing.id)
      pairs.push([hook, existing])
    }
    for (const hook of local.filter((h) => !h.id)) {
      const sameUrl = [...unmatched.values()].filter((w) => w.target_url === hook.url)
      const existing = sameUrl.length === 1 ? sameUrl[0] : undefined
      if (existing) unmatched.delete(existing.id)
      pairs.push([hook, existing])
    }

    for (const [hook, existing] of pairs) {
      const want = hook.enabled === false ? "disabled" : "active"
      if (!existing) {
        this.add({
          section: "webhooks",
          action: "create",
          target: hook.url,
          details: [`events: ${show(hook.events)}`],
          destructive: false,
          apply: async () => {
            const created = await this.api.createWebhook(hook.url, hook.events)
            if (want === "disabled") await this.api.updateWebhook(created.id, { status: "disabled" })
            return {
              notes: [`Signing secret for ${hook.url} is shown once in this result; store it now. Pull to record the new id.`],
              data: { id: created.id, signing_secret: created.signing_secret },
            }
          },
        })
        continue
      }
      const changes: Record<string, unknown> = {}
      const details: string[] = []
      if (existing.target_url !== hook.url) {
        changes.target_url = hook.url
        details.push(`url: ${show(existing.target_url)} → ${show(hook.url)}`)
      }
      if (!sameSet(existing.events, hook.events)) {
        changes.events = hook.events
        details.push(`events: ${show([...existing.events].sort())} → ${show([...hook.events].sort())}`)
      }
      const current = existing.status === "disabled" ? "disabled" : "active"
      if (current !== want) {
        changes.status = want
        details.push(`enabled: ${current === "active"} → ${want === "active"}`)
      }
      if (details.length > 0) {
        this.add({
          section: "webhooks",
          action: "update",
          target: hook.url,
          details,
          destructive: false,
          apply: async () => void (await this.api.updateWebhook(existing.id, changes)),
        })
      }
    }
    for (const existing of unmatched.values()) {
      this.extra("webhooks", existing.target_url, () => this.api.deleteWebhook(existing.id))
    }
  }

  private password(box: MailboxConfig, where: string): string | null {
    if (!box.password) {
      this.plan.errors.push(`${where}: a new mailbox needs password = "env(VAR_NAME)".`)
      return null
    }
    const variable = envReference(box.password) as string
    if (this.options.env === undefined) {
      this.plan.errors.push(
        `${where}: the hosted server cannot read env(${variable}). Create the mailbox with ` +
          "create_receiving_mailbox (or `paubox config push` from the CLI), then pull."
      )
      return null
    }
    const value = this.options.env[variable]
    if (!value) {
      this.plan.errors.push(`${where}: environment variable ${variable} is not set.`)
      return null
    }
    return value
  }

  receiving(remote: RemoteReceiving[]): void {
    const unmatched = new Map(remote.map((r) => [r.domain.id, r]))
    ;(this.project.config.receiving ?? []).forEach((entry, i) => {
      const where = `receiving[${i}]`
      let existing = entry.id !== undefined ? unmatched.get(entry.id) : undefined
      if (!existing && entry.domain) {
        existing = [...unmatched.values()].find((r) => String(r.domain.domain).toLowerCase() === entry.domain)
      }

      if (!existing) {
        if (entry.slug === undefined) {
          this.plan.errors.push(
            `${where}: receiving domain ${entry.domain ?? entry.id} is not on this account. Give a \`slug\` to create one, or pull.`
          )
          return
        }
        const slug = entry.slug
        const boxes = (entry.mailboxes ?? []).map((box, j) => ({ box, password: this.password(box, `${where}.mailboxes[${j}]`) }))
        this.add({
          section: "receiving",
          action: "create",
          target: entry.domain ?? `slug ${slug}`,
          details: boxes.map(({ box }) => `mailbox: ${box.name}`),
          destructive: false,
          apply: async () => {
            const created = await this.api.createReceivingDomain(slug)
            for (const { box, password } of boxes) {
              await this.api.createMailbox(created.id, {
                name: box.name,
                password: password as string,
                ...(box.quota_bytes !== undefined ? { quota_bytes: box.quota_bytes } : {}),
              })
            }
            return { notes: [`Receiving domain created: ${created.domain}. Pull to record it.`], data: { id: created.id, domain: created.domain } }
          },
        })
        return
      }

      unmatched.delete(existing.domain.id)
      const found = existing
      const label = String(found.domain.domain)
      if (entry.mailboxes === undefined) return
      const remoteBoxes = new Map(found.mailboxes.map((m) => [m.name, m]))
      entry.mailboxes.forEach((box, j) => {
        const current = remoteBoxes.get(box.name)
        remoteBoxes.delete(box.name)
        const boxWhere = `${where}.mailboxes[${j}]`
        if (!current) {
          const password = this.password(box, boxWhere)
          this.add({
            section: "receiving",
            action: "create",
            target: `${box.name}@${label}`,
            details: box.quota_bytes !== undefined ? [`quota_bytes: ${box.quota_bytes}`] : [],
            destructive: false,
            apply: async () =>
              void (await this.api.createMailbox(found.domain.id, {
                name: box.name,
                password: password as string,
                ...(box.quota_bytes !== undefined ? { quota_bytes: box.quota_bytes } : {}),
              })),
          })
          return
        }
        if (box.quota_bytes !== undefined && typeof current.quota_bytes === "number" && current.quota_bytes !== box.quota_bytes) {
          this.plan.warnings.push(
            `${boxWhere}: quota_bytes differs (${current.quota_bytes} on the account), but the API cannot change a mailbox quota; apply leaves it.`
          )
        }
      })
      for (const [name, mailbox] of remoteBoxes) {
        this.extra("receiving", `${name}@${label}`, () => this.api.deleteMailbox(found.domain.id, mailbox.id))
      }
    })
    for (const r of unmatched.values()) {
      this.extra("receiving", String(r.domain.domain), () => this.api.deleteReceivingDomain(r.domain.id))
    }
  }

  templates(remote: RemoteTemplate[]): void {
    const local = this.project.config.templates ?? []
    const unmatched = new Map(remote.map((t) => [t.id, t]))

    // Ids first, then names: an entry without an id adopts the one remote
    // template with its name. With several, which one it means is a guess,
    // so that is an error rather than another duplicate.
    const pairs: [number, RemoteTemplate | undefined][] = []
    local.forEach((template, i) => {
      if (template.id === undefined) return
      const existing = unmatched.get(template.id)
      if (!existing) {
        this.plan.errors.push(
          `templates[${i}]: no template ${template.id} on this account ("${template.name}"). Remove the id to create it, or pull to refresh ids.`
        )
        return
      }
      unmatched.delete(existing.id)
      pairs.push([i, existing])
    })
    local.forEach((template, i) => {
      if (template.id !== undefined) return
      const sameName = [...unmatched.values()].filter((t) => t.name === template.name)
      if (sameName.length > 1) {
        this.plan.errors.push(
          `templates[${i}]: ${sameName.length} templates on this account are named "${template.name}" ` +
            `(ids ${sameName.map((t) => t.id).join(", ")}). Add the id of the one this entry is.`
        )
        return
      }
      if (sameName[0]) unmatched.delete(sameName[0].id)
      pairs.push([i, sameName[0]])
    })
    pairs.sort(([a], [b]) => a - b)

    for (const [i, existing] of pairs) {
      const template = local[i]
      const body = this.project.templateBodies.get(i) as string
      if (!existing) {
        this.add({
          section: "templates",
          action: "create",
          target: template.name,
          details: [`body: ${template.file}`],
          destructive: false,
          apply: async () => ({
            notes: ["Pull to record the new template's id in paubox.toml."],
            data: { id: (await this.api.createTemplate(template.name, body)).id },
          }),
        })
        continue
      }
      const details: string[] = []
      if (existing.name !== template.name) details.push(`name: ${show(existing.name)} → ${show(template.name)}`)
      if (existing.body !== body) details.push(`body: changed (${template.file})`)
      if (details.length === 0) continue
      this.add({
        section: "templates",
        action: "update",
        target: `${template.name} (${existing.id})`,
        details,
        destructive: false,
        apply: async () => void (await this.api.updateTemplate(existing.id, template.name, body)),
      })
    }
    for (const existing of unmatched.values()) {
      this.extra("templates", `${existing.name} (${existing.id})`, () => this.api.deleteTemplate(existing.id))
    }
  }

  forms(remote: RemoteForm[]): void {
    const byId = new Map(remote.map((f) => [f.id, f]))
    const customerId = this.project.config.project?.forms_customer_id
    ;(this.project.config.forms ?? []).forEach((form, i) => {
      const schema = this.project.formSchemas.get(i)
      if (!form.id) {
        if (customerId === undefined) {
          this.plan.errors.push(`forms[${i}]: creating "${form.title}" needs [project] forms_customer_id in paubox.toml.`)
          return
        }
        const body: Record<string, unknown> = { title: form.title, customer_id: customerId, form_json: schema, version: 1 }
        for (const key of ["description", "recipient", "active", "subscription_list_id"] as const) {
          if (form[key] !== undefined) body[key] = form[key]
        }
        this.add({
          section: "forms",
          action: "create",
          target: form.title,
          details: [`schema: ${form.schema}`],
          destructive: false,
          apply: async () => {
            const created = await this.api.createForm(body)
            // vanity_url is not accepted on create; set it straight after.
            if (form.vanity_url) await this.api.updateForm(created.id, { vanity_url: form.vanity_url })
            return { notes: [`Form created: ${form.title} (${created.id}). Pull to record its id.`], data: { id: created.id } }
          },
        })
        return
      }
      const existing = byId.get(form.id)
      if (!existing) {
        this.plan.errors.push(
          `forms[${i}]: no active form ${form.id} on this account ("${form.title}"). It may be archived; remove the id to create a new form, or pull.`
        )
        return
      }
      byId.delete(form.id)

      const changes: Record<string, unknown> = {}
      const details: string[] = []
      for (const field of ["title", "description", "recipient", "vanity_url", "subscription_list_id"] as const) {
        const want = form[field] ?? ""
        const have = existing[field] ?? ""
        if (want !== have) {
          changes[field] = want
          details.push(`${field}: ${show(have)} → ${show(want)}`)
        }
      }
      if (form.active !== undefined && form.active !== existing.active) {
        changes.active = form.active
        details.push(`active: ${existing.active} → ${form.active}`)
      }
      if (canonicalJson(schema) !== canonicalJson(normalizeFormJson(existing.form_json))) {
        changes.form_json = schema
        details.push(`schema: changed (${form.schema})`)
      }
      if (details.length > 0) {
        this.add({
          section: "forms",
          action: "update",
          target: form.title,
          details,
          destructive: false,
          apply: async () => void (await this.api.updateForm(existing.id, changes)),
        })
      }
    })
    for (const [formId, existing] of byId) this.extra("forms", `${existing.title} (${formId})`, () => this.api.archiveForm(formId))
  }
}

const ORDER: Record<Action, number> = { create: 0, update: 1, verify: 2, delete: 3 }

export function managedSections(config: ProjectConfig): Section[] {
  return PROJECT_SECTIONS.filter((s) => config[s] !== undefined)
}

export function buildPlan(project: LoadedProject, remote: RemoteState, api: ProjectApi, options: PlanOptions): Plan {
  const planner = new Planner(project, api, options, remote.skipped)
  const config = project.config
  if (config.domains && remote.domains) planner.domains(remote.domains)
  if (config.webhooks && remote.webhooks) planner.webhooks(remote.webhooks)
  if (config.receiving && remote.receiving) planner.receiving(remote.receiving)
  if (config.templates && remote.templates) planner.templates(remote.templates)
  if (config.forms && remote.forms) planner.forms(remote.forms)
  // Deletions last, so an apply that fails part-way has only added things.
  planner.plan.changes.sort((a, b) => ORDER[a.action] - ORDER[b.action])
  return planner.plan
}

// ---------------------------------------------------------------------------
// The three tool bodies, shared by both builds
// ---------------------------------------------------------------------------

export async function pullProject(
  api: ProjectApi,
  args: { sections?: Section[]; forms_customer_id?: number; current_toml?: string }
) {
  const previous = args.current_toml ? await parseProject(args.current_toml) : undefined
  const sections = args.sections?.length
    ? [...new Set(args.sections)]
    : previous
      ? managedSections(previous)
      : [...PROJECT_SECTIONS]
  const customerId = args.forms_customer_id ?? previous?.project?.forms_customer_id
  const remote = await fetchRemote(api, sections, customerId)
  const prior = previous ? { ...previous } : undefined
  if (customerId !== undefined) {
    const base = prior ?? ({ version: 1 } as ProjectConfig)
    base.project = { ...base.project, forms_customer_id: customerId }
    return { files: await pullFiles(remote, base), sections, skipped: remote.skipped }
  }
  return { files: await pullFiles(remote, prior), sections, skipped: remote.skipped }
}

async function planFor(api: ProjectApi, files: ProjectFiles, options: PlanOptions) {
  const project = await loadProject(files)
  const remote = await fetchRemote(api, managedSections(project.config), project.config.project?.forms_customer_id)
  const plan = buildPlan(project, remote, api, options)
  return { plan, id: planId(plan, files, remote) }
}

export async function planProject(api: ProjectApi, args: { files: ProjectFiles; prune?: boolean }, env?: PlanOptions["env"]) {
  const { plan, id } = await planFor(api, args.files, { prune: args.prune === true, env })
  return { plan_id: id, ...serializePlan(plan) }
}

export async function applyProject(
  api: ProjectApi,
  args: { files: ProjectFiles; plan_id: string; prune?: boolean },
  env?: PlanOptions["env"]
) {
  const { plan, id } = await planFor(api, args.files, { prune: args.prune === true, env })
  if (plan.errors.length > 0) {
    return { status: "refused" as const, reason: "The plan has errors; fix them and plan again.", plan_id: id, ...serializePlan(plan) }
  }
  if (id !== args.plan_id) {
    return {
      status: "refused" as const,
      reason:
        "The plan changed since plan_project_config returned " +
        `${args.plan_id} (the files or the account changed). Review this plan and apply with its plan_id.`,
      plan_id: id,
      ...serializePlan(plan),
    }
  }

  const applied: Record<string, unknown>[] = []
  const notes: string[] = []
  for (const [index, change] of plan.changes.entries()) {
    try {
      const result = await change.apply()
      applied.push({ section: change.section, action: change.action, target: change.target, ...(result?.data ?? {}) })
      notes.push(...(result?.notes ?? []))
    } catch (err) {
      return {
        status: "partial" as const,
        applied,
        notes,
        failed: {
          index,
          section: change.section,
          action: change.action,
          target: change.target,
          error: err instanceof Error ? err.message : String(err),
        },
        reason: `Stopped at change ${index + 1} of ${plan.changes.length}; the ${applied.length} before it are live. Plan again to see what is left.`,
      }
    }
  }
  return { status: "applied" as const, applied, notes }
}

// ---------------------------------------------------------------------------
// Tool descriptions, shared so both builds tell the model the same workflow
// ---------------------------------------------------------------------------

export const PROJECT_TOOL_DESCRIPTIONS = {
  pull_project_config:
    "Read the account's configuration as paubox.toml: sending domains (with the DNS records Paubox expects), webhooks, " +
    "receiving domains and mailboxes, dynamic templates and forms. Returns `files`, a map of path → content: paubox.toml " +
    "plus one .hbs file per template and one .json file per form definition. Write them to the user's repository as-is. " +
    "To refresh an existing file, pass its text as current_toml: the refresh then keeps the sections, file paths and " +
    "local-only settings it already has. The same format as `paubox config pull` in the Paubox CLI.",
  plan_project_config:
    "Compare paubox.toml with the account and list what apply_project_config would change, without changing anything. " +
    "Pass `files`: paubox.toml plus every .hbs/.json file it names, keyed by the path paubox.toml uses. A section left " +
    "out of paubox.toml is not managed. Resources on the account that a managed section doesn't list are reported as " +
    "`unmanaged` and kept unless prune is true. Show the user the changes, and any `errors`, before applying. Returns a " +
    "plan_id to pass to apply_project_config.",
  apply_project_config:
    "Apply paubox.toml to the account: the changes plan_project_config listed. Pass the same files and prune, and the " +
    "plan_id plan_project_config returned; if the files or the account changed since, nothing is applied and the new plan " +
    "comes back for review. Creates, updates, re-verifies, and with prune deletes webhooks, mailboxes, domains and templates " +
    "and archives forms. A new webhook's signing secret appears once in the result. If a change fails, the result says " +
    "which changes were already applied.",
} as const

// ---------------------------------------------------------------------------
// Registration, shared by both builds
// ---------------------------------------------------------------------------

export interface ProjectToolsOptions {
  /** The API for this call, or null when no key is available. */
  getApi(): ProjectApi | null
  missingKeyText: string
  /** Where env(VAR) passwords resolve: process.env for stdio, undefined when hosted. */
  env?: Record<string, string | undefined>
}

const filesSchema = z
  .record(z.string(), z.string())
  .describe(
    'paubox.toml and every .hbs/.json file it names, keyed by the path paubox.toml uses, e.g. {"paubox.toml": "...", "paubox/templates/welcome.hbs": "..."}'
  )
const pruneSchema = z
  .boolean()
  .optional()
  .describe("Also delete (forms: archive) resources on the account that a managed section doesn't list. Default false")

function text(payload: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }] }
}

function failure(action: string, error: unknown) {
  const message = error instanceof Error ? error.message : "Unknown error occurred"
  return { content: [{ type: "text" as const, text: `Failed to ${action}: ${message}` }] }
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function registerProjectTools(server: any, options: ProjectToolsOptions): void {
  const withApi = async (action: string, run: (api: ProjectApi) => Promise<unknown>) => {
    try {
      const api = options.getApi()
      if (!api) return { content: [{ type: "text" as const, text: options.missingKeyText }] }
      return text(await run(api))
    } catch (error) {
      return failure(action, error)
    }
  }

  server.tool(
    "pull_project_config",
    PROJECT_TOOL_DESCRIPTIONS.pull_project_config,
    {
      sections: z
        .array(z.enum(PROJECT_SECTIONS))
        .optional()
        .describe("Sections to include. Default: every section, or the sections current_toml already manages"),
      forms_customer_id: z.number().int().positive().optional().describe("Forms customer id to record in paubox.toml. Only needed to create forms: listing infers the customer from the key"),
      current_toml: z.string().optional().describe("The existing paubox.toml, to refresh it rather than start over"),
    },
    (args: { sections?: Section[]; forms_customer_id?: number; current_toml?: string }) =>
      withApi("pull project config", (api) => pullProject(api, args))
  )

  server.tool(
    "plan_project_config",
    PROJECT_TOOL_DESCRIPTIONS.plan_project_config,
    { files: filesSchema, prune: pruneSchema },
    (args: { files: ProjectFiles; prune?: boolean }) =>
      withApi("plan project config", (api) => planProject(api, args, options.env))
  )

  server.tool(
    "apply_project_config",
    PROJECT_TOOL_DESCRIPTIONS.apply_project_config,
    {
      files: filesSchema,
      prune: pruneSchema,
      plan_id: z.string().min(1).describe("The plan_id plan_project_config returned for these files"),
    },
    (args: { files: ProjectFiles; plan_id: string; prune?: boolean }) =>
      withApi("apply project config", (api) => applyProject(api, args, options.env))
  )
}
