// Cost confirmation for paid or large actions, modeled on Supabase's MCP
// server (get_cost -> confirm_cost -> create_project(confirm_cost_id)).
//
// Two ways an action gets approved, shared by the hosted server and stdio:
//
// 1. Confirmation dialog (MCP elicitation). When the client declared the
//    elicitation capability on a stateful connection (stdio), the action tool
//    shows the person a form with the quote and proceeds only on an explicit
//    yes. The model can't answer the form for them.
// 2. Token flow (everywhere else, including the hosted server, which builds a
//    fresh stateless server per request and so can't receive a form reply).
//    The agent calls get_cost, quotes the result to the person in chat, calls
//    confirm_cost with the quantity or amount the person accepted, and passes
//    the returned confirm_cost_id to the action tool.
//
// A confirm_cost_id is an HMAC-signed, self-contained token. It binds the
// action type, its normalized parameters, the confirmed quantity or amount,
// a hash of the API key, and a 10-minute expiry, so it can't be replayed
// against another account, another broadcast, or a larger audience. No server
// state is needed, which the stateless hosted deployment requires.
//
// Nothing here is PHI: tokens carry ids and counts, never message content or
// recipient addresses, and never the API key itself.

import { createHash, createHmac, randomBytes, timingSafeEqual } from "crypto"
import { z } from "zod"

// ---------------------------------------------------------------------------
// Published pricing. Source of truth is paubox.com; keep in step with
// https://docs.paubox.com/email-api/limits and the pricing page.
// ---------------------------------------------------------------------------

export const PRICING_AS_OF = "2026-12-10"
export const EMAIL_API_PRICING_URL = "https://www.paubox.com/pricing/paubox-email-api"

export type BillingInterval = "annual" | "monthly"

export interface EmailApiPlan {
  id: string
  label: string
  monthlyEmails: number | null
  pricePerMonth: Record<BillingInterval, number> | null
  overagePerEmail: number | null
}

export const EMAIL_API_PLANS: Record<string, EmailApiPlan> = {
  free: {
    id: "free",
    label: "Free (up to 300 emails/month)",
    monthlyEmails: 300,
    pricePerMonth: { annual: 0, monthly: 0 },
    overagePerEmail: null,
  },
  pro: {
    id: "pro",
    label: "Pro (up to 5,000 emails/month)",
    monthlyEmails: 5000,
    pricePerMonth: { annual: 59, monthly: 76.7 },
    overagePerEmail: 0.013,
  },
  custom: {
    id: "custom",
    label: "Custom (high volume)",
    monthlyEmails: null,
    pricePerMonth: null,
    overagePerEmail: null,
  },
}

export const EMAIL_API_PLAN_IDS = Object.keys(EMAIL_API_PLANS) as [string, ...string[]]

// ---------------------------------------------------------------------------
// Quotes
// ---------------------------------------------------------------------------

export const COST_TYPES = ["broadcast_send", "email_api_plan"] as const
export type CostType = (typeof COST_TYPES)[number]

// Types an action tool can carry out today. A plan change has no public API
// yet, so its quote is informational until a billing endpoint exists; add it
// here, and an action tool that verifies it, when one does.
export const CONFIRMABLE_COST_TYPES: readonly CostType[] = ["broadcast_send"]

// Above this many recipients a broadcast needs confirmation. Every broadcast
// send is confirmed today (threshold 0); the constant is here so it can be
// raised without touching the tools.
export const BROADCAST_CONFIRMATION_THRESHOLD = 0

export interface CostQuote {
  type: CostType
  params: Record<string, string | number | null>
  // What the person must agree to. For a send, the recipient count; for a
  // plan, the price in USD per billing period.
  quantity: number | null
  unit: "recipients" | "usd"
  recurrence: "once" | "month" | "year" | null
  summary: string
  details: Record<string, unknown>
  confirmable: boolean
  next_step: string
}

export interface BroadcastAudience {
  broadcastId: string
  recipientsCount: number
  segmentName?: string | null
  topicName?: string | null
  excluded?: Record<string, number | null>
  scheduledAt?: string | null
}

const plural = (n: number, word: string) => `${n.toLocaleString("en-US")} ${word}${n === 1 ? "" : "s"}`

export function quoteBroadcastSend(audience: BroadcastAudience): CostQuote {
  const n = audience.recipientsCount
  const when = audience.scheduledAt ? `at ${audience.scheduledAt}` : "now"
  const to = audience.segmentName ? ` in segment "${audience.segmentName}"` : ""
  return {
    type: "broadcast_send",
    params: { broadcast_id: audience.broadcastId, scheduled_at: audience.scheduledAt ?? null },
    quantity: n,
    unit: "recipients",
    recurrence: "once",
    summary:
      `Sending broadcast ${audience.broadcastId} ${when} will email ${plural(n, "contact")}${to}. ` +
      "Each email counts toward the account's monthly sending allowance; sends beyond the plan limit are billed as overage on next month's invoice. A sent broadcast can't be recalled.",
    details: {
      broadcast_id: audience.broadcastId,
      recipients_count: n,
      segment: audience.segmentName ?? null,
      topic: audience.topicName ?? null,
      excluded: audience.excluded ?? null,
      scheduled_at: audience.scheduledAt ?? null,
      pricing_url: EMAIL_API_PRICING_URL,
    },
    confirmable: true,
    next_step:
      "Tell the person the summary above in your own reply and ask them to approve it. Only after they say yes, call confirm_cost with type \"broadcast_send\", the same broadcast_id and scheduled_at, and recipients_count set to the number they approved. Then call send_broadcast with the returned confirm_cost_id.",
  }
}

export function quoteEmailApiPlan(planId: string, interval: BillingInterval): CostQuote {
  const plan = EMAIL_API_PLANS[planId]
  if (!plan) throw new Error(`Unknown plan "${planId}". Use one of: ${EMAIL_API_PLAN_IDS.join(", ")}`)
  const informational =
    "Plan changes can't be made through the API yet: the person changes plans in the Paubox dashboard (Settings > Billing) or with Paubox sales."
  if (!plan.pricePerMonth) {
    return {
      type: "email_api_plan",
      params: { plan: plan.id, billing_interval: interval },
      quantity: null,
      unit: "usd",
      recurrence: null,
      summary: `${plan.label} pricing isn't published; it's quoted by Paubox sales. See ${EMAIL_API_PRICING_URL}.`,
      details: { plan: plan.id, pricing_url: EMAIL_API_PRICING_URL, pricing_as_of: PRICING_AS_OF },
      confirmable: false,
      next_step: informational,
    }
  }
  const perMonth = plan.pricePerMonth[interval]
  const amount = interval === "annual" ? round2(perMonth * 12) : perMonth
  const recurrence = interval === "annual" ? "year" : "month"
  const billed =
    interval === "annual"
      ? `$${perMonth.toFixed(2)}/month billed annually ($${amount.toFixed(2)} per year)`
      : `$${perMonth.toFixed(2)} billed monthly`
  const overage = plan.overagePerEmail
    ? ` Emails beyond ${plan.monthlyEmails?.toLocaleString("en-US")} a month are billed at $${plan.overagePerEmail.toFixed(4)} each.`
    : ""
  return {
    type: "email_api_plan",
    params: { plan: plan.id, billing_interval: interval },
    quantity: amount,
    unit: "usd",
    recurrence,
    summary: `The Paubox Email API ${plan.label} plan costs ${billed}.${overage}`,
    details: {
      plan: plan.id,
      monthly_emails: plan.monthlyEmails,
      price_per_month: perMonth,
      billing_interval: interval,
      amount,
      recurrence,
      overage_per_email: plan.overagePerEmail,
      pricing_url: EMAIL_API_PRICING_URL,
      pricing_as_of: PRICING_AS_OF,
    },
    confirmable: false,
    next_step: informational,
  }
}

const round2 = (n: number) => Math.round(n * 100) / 100

// ---------------------------------------------------------------------------
// confirm_cost_id tokens
// ---------------------------------------------------------------------------

const TOKEN_PREFIX = "pbcc_v1"
export const CONFIRMATION_TTL_SECONDS = 10 * 60

interface TokenPayload {
  t: CostType
  p: Record<string, string | number | null>
  q: number | null
  k: string // first 32 hex chars of sha256(apiKey)
  e: number // expiry, epoch seconds
  n: string // nonce
}

// A per-process secret works for stdio (one long-lived process). The hosted
// server runs many instances, so it must share a secret: set
// PAUBOX_CONFIRMATION_SECRET, or JWT_SECRET is used (it is already required
// for OAuth). Domain-separated so the token key never equals the JWT key.
let processSecret: Buffer | undefined
function signingKey(): Buffer {
  const configured = process.env.PAUBOX_CONFIRMATION_SECRET || process.env.JWT_SECRET
  const material = configured
    ? Buffer.from(configured, "utf8")
    : (processSecret ??= randomBytes(32))
  return createHash("sha256").update("paubox-mcp:cost-confirmation:v1:").update(material).digest()
}

const b64url = (buf: Buffer) => buf.toString("base64url")
const keyHash = (apiKey: string) => createHash("sha256").update(apiKey.trim()).digest("hex").slice(0, 32)

// Canonical form so {a,b} and {b,a} sign the same, and absent == null.
function canonicalParams(params: Record<string, string | number | null | undefined>) {
  const out: Record<string, string | number | null> = {}
  for (const key of Object.keys(params).sort()) {
    const value = params[key]
    out[key] = value === undefined || value === "" ? null : value
  }
  return out
}

export function issueConfirmation(
  apiKey: string,
  quote: Pick<CostQuote, "type" | "params" | "quantity">,
  now = Date.now()
): { confirm_cost_id: string; expires_at: string } {
  const payload: TokenPayload = {
    t: quote.type,
    p: canonicalParams(quote.params),
    q: quote.quantity,
    k: keyHash(apiKey),
    e: Math.floor(now / 1000) + CONFIRMATION_TTL_SECONDS,
    n: b64url(randomBytes(9)),
  }
  const body = b64url(Buffer.from(JSON.stringify(payload), "utf8"))
  const sig = b64url(createHmac("sha256", signingKey()).update(`${TOKEN_PREFIX}.${body}`).digest())
  return {
    confirm_cost_id: `${TOKEN_PREFIX}.${body}.${sig}`,
    expires_at: new Date(payload.e * 1000).toISOString(),
  }
}

export type VerifyResult =
  | { ok: true; quantity: number | null }
  | { ok: false; reason: string }

export function verifyConfirmation(
  token: string,
  apiKey: string,
  expected: { type: CostType; params: Record<string, string | number | null | undefined> },
  now = Date.now()
): VerifyResult {
  const bad = (reason: string): VerifyResult => ({ ok: false, reason })
  const parts = typeof token === "string" ? token.trim().split(".") : []
  if (parts.length !== 3 || parts[0] !== TOKEN_PREFIX) {
    return bad("confirm_cost_id is not a Paubox cost confirmation. Call get_cost, then confirm_cost.")
  }
  const [, body, sig] = parts
  const expectedSig = createHmac("sha256", signingKey()).update(`${TOKEN_PREFIX}.${body}`).digest()
  const givenSig = Buffer.from(sig, "base64url")
  if (givenSig.length !== expectedSig.length || !timingSafeEqual(givenSig, expectedSig)) {
    return bad("confirm_cost_id signature is invalid. Call get_cost, then confirm_cost, again.")
  }
  let payload: TokenPayload
  try {
    payload = JSON.parse(Buffer.from(body, "base64url").toString("utf8"))
  } catch {
    return bad("confirm_cost_id is malformed.")
  }
  if (payload.e * 1000 < now) {
    return bad("confirm_cost_id has expired (they last 10 minutes). Quote the cost again with get_cost and ask the person to reconfirm.")
  }
  if (payload.k !== keyHash(apiKey)) {
    return bad("confirm_cost_id was issued for a different Paubox account.")
  }
  if (payload.t !== expected.type) {
    return bad(`confirm_cost_id is for "${payload.t}", not "${expected.type}".`)
  }
  const want = JSON.stringify(canonicalParams(expected.params))
  if (JSON.stringify(payload.p) !== want) {
    return bad("confirm_cost_id was issued for different parameters than this call. Confirm the cost for exactly this action.")
  }
  return { ok: true, quantity: payload.q }
}

// ---------------------------------------------------------------------------
// Confirmation dialog (MCP elicitation)
// ---------------------------------------------------------------------------

export type ElicitOutcome = "accepted" | "declined" | "unavailable"

// Minimal shape of the SDK's low-level Server we need, so both builds can
// pass `server.server` without importing SDK internals here.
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

export const ELICITATION_TIMEOUT_MS = 5 * 60 * 1000

// Shows the quote in a confirmation form when the client supports it.
// "unavailable" means fall back to the confirm_cost_id token flow. Set
// PAUBOX_MCP_SKIP_ELICITATION=true to force the token flow (mirrors
// Supabase's skip_elicitations).
export async function elicitConfirmation(
  server: ElicitingServer | undefined,
  quote: CostQuote,
  actionLabel: string
): Promise<ElicitOutcome> {
  if (!server || process.env.PAUBOX_MCP_SKIP_ELICITATION === "true") return "unavailable"
  let caps: { elicitation?: unknown } | undefined
  try {
    caps = server.getClientCapabilities()
  } catch {
    return "unavailable"
  }
  if (!caps?.elicitation) return "unavailable"
  try {
    const result = await server.elicitInput(
      {
        mode: "form",
        message: `${quote.summary}\n\nApprove to ${actionLabel}.`,
        requestedSchema: {
          type: "object",
          properties: {
            approve: {
              type: "boolean",
              title: `Yes, ${actionLabel}`,
              description: quote.summary,
              default: false,
            },
          },
          required: ["approve"],
        },
      },
      { timeout: ELICITATION_TIMEOUT_MS }
    )
    return result.action === "accept" && result.content?.approve === true ? "accepted" : "declined"
  } catch {
    return "unavailable"
  }
}

// ---------------------------------------------------------------------------
// Broadcast audience parsing (shared so both builds read it the same way)
// ---------------------------------------------------------------------------

export function parseAudience(broadcastId: string, data: unknown, scheduledAt?: string | null): BroadcastAudience {
  const record = (typeof data === "object" && data !== null ? data : {}) as Record<string, unknown>
  const count = record.recipients_count
  if (typeof count !== "number" || !Number.isFinite(count) || count < 0) {
    throw new Error("The Paubox Email API did not return a recipient count for this broadcast.")
  }
  const name = (v: unknown) =>
    typeof v === "object" && v !== null && typeof (v as Record<string, unknown>).name === "string"
      ? ((v as Record<string, unknown>).name as string)
      : null
  return {
    broadcastId,
    recipientsCount: count,
    segmentName: name(record.segment),
    topicName: name(record.topic),
    excluded: (typeof record.excluded === "object" && record.excluded !== null
      ? record.excluded
      : undefined) as Record<string, number | null> | undefined,
    scheduledAt: scheduledAt ?? null,
  }
}

export const COST_TOOL_DESCRIPTIONS = {
  get_cost:
    "Get the cost of an action before doing it. type \"broadcast_send\" returns how many contacts a marketing broadcast will email (pass broadcast_id, and scheduled_at if it will be scheduled). type \"email_api_plan\" returns the published price of a Paubox Email API plan. Always tell the person the returned summary in your reply before asking them to confirm. Read-only.",
  confirm_cost:
    "Record that the person approved a cost quoted by get_cost, and get a confirm_cost_id to pass to the action tool (send_broadcast). Call it only after the person has said yes in this conversation to the exact quote. Pass the same type and parameters as get_cost, and the recipients_count the person approved. The count is re-checked live; if it changed, the call is refused and you must quote again. The id expires after 10 minutes and works only for this account and exactly this action.",
  send_broadcast:
    "Send or schedule a draft marketing broadcast (Paubox Email API) to its segment. Requires approval: in clients that support confirmation dialogs the person is asked directly; otherwise first call get_cost and confirm_cost and pass confirm_cost_id. The approved recipient count is enforced: if the audience grew more than 5% since approval, Paubox refuses the send. A sent broadcast can't be recalled; a scheduled one can be canceled before it starts.",
} as const

// ---------------------------------------------------------------------------
// Tools: get_cost, confirm_cost, send_broadcast. Registered identically by the
// hosted server and stdio; each supplies only its HTTP calls and the API key.
// This file imports no sibling modules: Turbopack can't resolve the ./x.js
// specifiers the stdio (Node16) build needs, so shared src/ modules stay
// self-contained.
// ---------------------------------------------------------------------------

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

function validateFormId(raw: string | undefined, field: string): string {
  const value = (raw ?? "").trim()
  if (!UUID_REGEX.test(value)) throw new Error(`${field} must be a UUID.`)
  return value
}

export interface CostToolDeps {
  // Empty string when no key is configured on the connection.
  apiKey: () => string
  missingKeyText: string
  getAudience: (broadcastId: string) => Promise<unknown>
  sendBroadcast: (
    broadcastId: string,
    opts: { scheduledAt?: string | null; expectedRecipientsCount?: number | null }
  ) => Promise<unknown>
}

type ToolResult = { content: { type: "text"; text: string }[]; isError?: boolean }

const text = (t: string, isError = false): ToolResult => ({
  content: [{ type: "text", text: t }],
  ...(isError ? { isError: true } : {}),
})
const json = (payload: unknown): ToolResult => text(JSON.stringify(payload, null, 2))
const failure = (action: string, error: unknown) =>
  text(`❌ Failed to ${action}: ${error instanceof Error ? error.message : "Unknown error occurred"}`, true)

const scheduledAtSchema = z
  .string()
  .max(64)
  .optional()
  .describe(
    "When to send: an ISO 8601 time, or a relative time such as \"in 2 hours\". Omit to send now. Must be the same value in get_cost, confirm_cost and send_broadcast."
  )

const normScheduled = (v?: string) => (v && v.trim() ? v.trim() : null)

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function registerCostTools(server: any, deps: CostToolDeps): void {
  // The low-level Server, for elicitation. McpServer exposes it as .server.
  const lowLevel = (server?.server ?? undefined) as ElicitingServer | undefined

  async function quoteBroadcast(broadcastId: string, scheduledAt: string | null): Promise<CostQuote> {
    const id = validateFormId(broadcastId, "broadcast_id")
    return quoteBroadcastSend(parseAudience(id, await deps.getAudience(id), scheduledAt))
  }

  server.tool(
    "get_cost",
    COST_TOOL_DESCRIPTIONS.get_cost,
    {
      type: z.enum(COST_TYPES).describe("What to price"),
      broadcast_id: z.string().optional().describe("broadcast_send: the draft broadcast's UUID"),
      scheduled_at: scheduledAtSchema,
      plan: z.enum(EMAIL_API_PLAN_IDS).optional().describe("email_api_plan: the plan to price"),
      billing_interval: z.enum(["annual", "monthly"]).optional().describe("email_api_plan: default annual"),
    },
    async (args: {
      type: CostType
      broadcast_id?: string
      scheduled_at?: string
      plan?: string
      billing_interval?: "annual" | "monthly"
    }) => {
      try {
        if (args.type === "email_api_plan") {
          if (!args.plan) return text("❌ plan is required for type \"email_api_plan\".", true)
          return json(quoteEmailApiPlan(args.plan, args.billing_interval ?? "annual"))
        }
        if (!deps.apiKey()) return text(deps.missingKeyText, true)
        if (!args.broadcast_id) return text("❌ broadcast_id is required for type \"broadcast_send\".", true)
        return json(await quoteBroadcast(args.broadcast_id, normScheduled(args.scheduled_at)))
      } catch (error) {
        return failure("get cost", error)
      }
    }
  )

  server.tool(
    "confirm_cost",
    COST_TOOL_DESCRIPTIONS.confirm_cost,
    {
      type: z.enum(COST_TYPES).describe("Same type as get_cost"),
      broadcast_id: z.string().optional().describe("broadcast_send: same broadcast_id as get_cost"),
      scheduled_at: scheduledAtSchema,
      recipients_count: z
        .number()
        .int()
        .min(0)
        .optional()
        .describe("broadcast_send: the recipient count the person approved, from get_cost"),
    },
    async (args: { type: CostType; broadcast_id?: string; scheduled_at?: string; recipients_count?: number }) => {
      try {
        if (!CONFIRMABLE_COST_TYPES.includes(args.type)) {
          return text(
            `❌ "${args.type}" can't be confirmed here yet: no tool can carry it out through the API. Tell the person to make this change in the Paubox dashboard.`,
            true
          )
        }
        const apiKey = deps.apiKey()
        if (!apiKey) return text(deps.missingKeyText, true)
        if (!args.broadcast_id) return text("❌ broadcast_id is required.", true)
        if (args.recipients_count === undefined) {
          return text("❌ recipients_count is required: pass the count the person approved from get_cost.", true)
        }
        // Re-check live so a confirmation can't be issued for a number the
        // person never saw. A smaller audience is fine; a larger one isn't.
        const live = await quoteBroadcast(args.broadcast_id, normScheduled(args.scheduled_at))
        if ((live.quantity ?? 0) > args.recipients_count) {
          return text(
            `❌ The audience is now ${live.quantity} contacts, more than the ${args.recipients_count} the person approved. Tell them the new number and ask again before confirming.\n\n${live.summary}`,
            true
          )
        }
        const issued = issueConfirmation(apiKey, { ...live, quantity: args.recipients_count })
        return json({
          ...issued,
          type: args.type,
          confirmed: { broadcast_id: live.params.broadcast_id, scheduled_at: live.params.scheduled_at, recipients_count: args.recipients_count },
          next_step: "Call send_broadcast with this confirm_cost_id and the same broadcast_id and scheduled_at.",
        })
      } catch (error) {
        return failure("confirm cost", error)
      }
    }
  )

  server.tool(
    "send_broadcast",
    COST_TOOL_DESCRIPTIONS.send_broadcast,
    {
      broadcast_id: z.string().describe("The draft broadcast's UUID"),
      scheduled_at: scheduledAtSchema,
      confirm_cost_id: z
        .string()
        .max(2048)
        .optional()
        .describe("From confirm_cost. Required unless your client shows Paubox's confirmation dialog."),
    },
    async (args: { broadcast_id: string; scheduled_at?: string; confirm_cost_id?: string }) => {
      try {
        const apiKey = deps.apiKey()
        if (!apiKey) return text(deps.missingKeyText, true)
        const id = validateFormId(args.broadcast_id, "broadcast_id")
        const scheduledAt = normScheduled(args.scheduled_at)

        let expectedRecipients: number | null = null

        // A dialog the person answers directly beats a token the model
        // relays, so use it whenever the client supports it.
        const quote = await quoteBroadcast(id, scheduledAt)
        const needsConfirmation = (quote.quantity ?? 0) > BROADCAST_CONFIRMATION_THRESHOLD
        if (needsConfirmation) {
          const outcome = await elicitConfirmation(lowLevel, quote, scheduledAt ? "schedule this broadcast" : "send this broadcast")
          if (outcome === "declined") {
            return text("Not sent: the person did not approve the send in the confirmation dialog.", true)
          }
          if (outcome === "accepted") {
            expectedRecipients = quote.quantity
          } else {
            if (!args.confirm_cost_id) {
              return text(
                `❌ This send needs approval. Tell the person: ${quote.summary}\n\nIf they approve, call confirm_cost (type "broadcast_send", broadcast_id "${id}"${scheduledAt ? `, scheduled_at "${scheduledAt}"` : ""}, recipients_count ${quote.quantity}) and pass the returned confirm_cost_id here.`,
                true
              )
            }
            const verified = verifyConfirmation(args.confirm_cost_id, apiKey, {
              type: "broadcast_send",
              params: { broadcast_id: id, scheduled_at: scheduledAt },
            })
            if (!verified.ok) return text(`❌ ${verified.reason}`, true)
            expectedRecipients = verified.quantity
          }
        }

        const result = await deps.sendBroadcast(id, { scheduledAt, expectedRecipientsCount: expectedRecipients })
        return text(
          `✅ Broadcast ${id} ${scheduledAt ? "scheduled" : "queued to send"}` +
            (expectedRecipients !== null ? ` to about ${expectedRecipients.toLocaleString("en-US")} contacts` : "") +
            `. Its status moves to "sent" on its own.\n\n${JSON.stringify(result, null, 2)}`
        )
      } catch (error) {
        return failure("send broadcast", error)
      }
    }
  )
}
