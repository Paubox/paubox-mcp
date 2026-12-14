// Inbound Security sender rules (the dashboard's Inbound → Rulesets page), served by
// pb_security. Called only with the user's connection token (ADR-054), never an API
// key, so these tools are hosted-only: the stdio build has no connection.
import axios, { type AxiosRequestConfig } from 'axios'
import { z } from 'zod'
import { PAUBOX_API_BASE_URL } from './paubox-api'

// pb_security sits at /security on the API proxy, beside the base's own path
// (pauboxlab's base is /emailapi). api.paubox.com serves only /v1/<product> and
// answers 404 here, so production needs a gateway route before connections go on there.
export const SECURITY_API_BASE_URL = new URL('/security', PAUBOX_API_BASE_URL).toString()

export const SENDER_RULE_ACTIONS = ['allow', 'block'] as const
// pb_security neither lists nor writes Paubox's global rules here.
export const SENDER_RULE_SCOPES = ['customer', 'domain', 'address'] as const
export const SORT_COLUMNS = ['created_at', 'pattern', 'action', 'scope', 'added_by'] as const
// pb_security's MAX_BATCH and MAX_ITEMS.
const MAX_BATCH = 1000
const MAX_ITEMS = 500

type Action = (typeof SENDER_RULE_ACTIONS)[number]
type Scope = (typeof SENDER_RULE_SCOPES)[number]

export const CONNECTIONS_OFF_TEXT =
  'Inbound sender rules are not available on this Paubox MCP server yet.'
export const NO_CONNECTION_TEXT =
  'Inbound sender rules act as you through Sign in with Paubox, not through an API key. Reconnect the Paubox connector in your client and choose Sign in with Paubox.'
export const CONNECTION_ENDED_TEXT =
  'Your Paubox connection was revoked or has expired. Reconnect the Paubox connector in your client and choose Sign in with Paubox.'

type Http = (config: AxiosRequestConfig) => Promise<{ status: number; data: unknown }>

export interface SenderRulesClientOptions {
  connectionToken: string
  iamUrl: string
  baseUrl?: string
  http?: Http
}

export function createSenderRulesClient({
  connectionToken,
  iamUrl,
  baseUrl = SECURITY_API_BASE_URL,
  http = axios.request,
}: SenderRulesClientOptions) {
  // Only IAM's 401 means the connection is gone: pb_security also answers 401 when it
  // can't check the token or refuses the user, and reconnecting wouldn't help then.
  async function send(service: string, config: AxiosRequestConfig, unauthorizedText?: string): Promise<unknown> {
    const res = await http({
      ...config,
      headers: { Authorization: `Bearer ${connectionToken}`, 'Content-Type': 'application/json' },
      timeout: 15000,
      validateStatus: () => true,
    })
    if (res.status >= 200 && res.status < 300) return res.data
    if (res.status === 401 && unauthorizedText) throw new Error(unauthorizedText)
    const message = (res.data as { message?: unknown } | null)?.message
    const detail = typeof message === 'string' ? `: ${message.slice(0, 300)}` : ''
    throw new Error(`${service} answered HTTP ${res.status}${detail}`)
  }

  // A connection acts in one account, which pb_security wants as customer_id. IAM
  // names it; the connection's token alone doesn't.
  async function customerId(): Promise<number> {
    const body = await send(
      'Paubox IAM',
      { method: 'get', url: `${iamUrl}/v1/token_entitlements?connection_tokens=1` },
      CONNECTION_ENDED_TEXT,
    )
    const id = (body as { customer_id?: unknown } | null)?.customer_id
    if (typeof id !== 'number') throw new Error("Paubox IAM did not name your connection's account")
    return id
  }

  async function security(config: AxiosRequestConfig): Promise<unknown> {
    const customer_id = await customerId()
    return send('Paubox Inbound Security', {
      ...config,
      url: `${baseUrl}${config.url}`,
      params: { ...config.params, customer_id },
    })
  }

  return {
    listRules: (filter: ListFilter) =>
      security({
        method: 'get',
        url: '/sender_rules',
        params: {
          page: filter.page,
          items: filter.items,
          search: filter.search,
          scope: filter.scope,
          action: filter.action,
          domain_id: filter.domainId,
          order_by: filter.orderBy,
          order: filter.order,
        },
      }),

    createRules: (rules: { action: Action; patterns: string[]; scope: Scope; domainId?: number }) =>
      security({
        method: 'post',
        url: '/sender_rules',
        data: { action: rules.action, patterns: rules.patterns, scope: rules.scope, domain_id: rules.domainId },
      }),

    updateRule: (rule: { scope: Scope; id: number; action: Action; pattern: string }) =>
      security({
        method: 'patch',
        url: `/sender_rules/${rule.scope}/${rule.id}`,
        data: { action: rule.action, pattern: rule.pattern },
      }),

    deleteRules: (rules: Array<{ scope: Scope; id: number }>) =>
      security({ method: 'post', url: '/sender_rules/batch_delete', data: { rules } }),
  }
}

export type SenderRulesClient = ReturnType<typeof createSenderRulesClient>

type ListFilter = {
  page?: number
  items?: number
  search?: string
  scope?: Scope
  action?: Action
  domainId?: number
  orderBy?: (typeof SORT_COLUMNS)[number]
  order?: 'asc' | 'desc'
}

const SCOPES_TEXT =
  "Scopes: address (one user's own mailbox; anyone may manage their own), customer (the whole account) and domain (one of the account's domains, by domain_id), both admin only. Paubox's own global rules also apply but aren't listed or editable here."
const PATTERN_TEXT =
  'A pattern is a sender address (user@example.com) or a wildcard (*@example.com), with at least 4 characters besides wildcards; patterns are lowercased.'

export const SENDER_RULE_TOOL_DESCRIPTIONS = {
  list_sender_rules: `List the Inbound Security sender rules: the allow and block rules on the Paubox dashboard's Inbound → Rulesets page, newest first. Each rule has a scope, an id, an action (allow or block), a pattern, and who added it. ${SCOPES_TEXT} Admins see every rule in the account; other users see only their own address's rules. Use search to find rules by pattern or by who added them. Runs as the signed-in user, through Sign in with Paubox.`,
  create_sender_rules: `Add Inbound Security sender rules, as the dashboard's Add Rule does: one action and scope for every pattern. An allow rule lets matching senders' mail through; a block rule stops it. When several rules match, the most specific pattern wins, and allow wins a tie. ${PATTERN_TEXT} ${SCOPES_TEXT} Adding a pattern that has the opposite action at the same scope replaces that rule, and the result lists it as created. Returns the patterns created, those that already existed, and those refused with the reason.`,
  update_sender_rule: `Change one Inbound Security sender rule's action or pattern. Takes the rule's scope and id from list_sender_rules. ${PATTERN_TEXT} Customer and domain rules need an admin.`,
  delete_sender_rules: `Delete Inbound Security sender rules, by the scope and id list_sender_rules gives each (up to ${MAX_BATCH} at once). Customer and domain rules need an admin. Returns how many were deleted.`,
}

export interface SenderRuleToolsOptions {
  /** IAM's URL while connections are on (null when off), and the request's connection token. */
  connection: () => { iamUrl: string | null; connectionToken?: string }
  http?: Http
}

const action = z.enum(SENDER_RULE_ACTIONS).describe('allow or block')
const scope = z.enum(SENDER_RULE_SCOPES).describe("The rule's scope: address, customer or domain")
const ruleId = z.number().int().positive().describe('The rule id from list_sender_rules')

type ToolServer = {
  tool(name: string, description: string, schema: Record<string, z.ZodType>, handler: (args: never) => unknown): unknown
}

const textResult = (text: string, isError = false) => ({ content: [{ type: 'text' as const, text }], isError })

/** Registers the sender rule tools. The hosted server only: they need a connection token. */
export function registerSenderRuleTools(server: ToolServer, options: SenderRuleToolsOptions): void {
  const run = async (what: string, call: (client: SenderRulesClient) => Promise<unknown>) => {
    // Checked per call: turning connections off must stop tokens already issued too.
    const { iamUrl, connectionToken } = options.connection()
    if (!iamUrl) return textResult(CONNECTIONS_OFF_TEXT, true)
    if (!connectionToken) return textResult(NO_CONNECTION_TEXT, true)
    try {
      const client = createSenderRulesClient({ connectionToken, iamUrl, http: options.http })
      return textResult(JSON.stringify(await call(client), null, 2))
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown error occurred'
      return textResult(`Failed to ${what}: ${message}`, true)
    }
  }

  server.tool(
    'list_sender_rules',
    SENDER_RULE_TOOL_DESCRIPTIONS.list_sender_rules,
    {
      page: z.number().int().positive().optional().describe('Page number, from 1'),
      items: z.number().int().min(1).max(MAX_ITEMS).optional().describe(`Rules per page (default 50, max ${MAX_ITEMS})`),
      search: z.string().optional().describe('Words that must each match the pattern or who added the rule'),
      scope: z.enum(SENDER_RULE_SCOPES).optional().describe('Only rules of this scope'),
      action: action.optional(),
      domainId: z.number().int().positive().optional().describe("Only rules for this domain id (a domain rule's domain_id)"),
      orderBy: z.enum(SORT_COLUMNS).optional().describe('Sort column (default created_at)'),
      order: z.enum(['asc', 'desc']).optional().describe('Sort order (default desc)'),
    },
    (filter: ListFilter) => run('list sender rules', (client) => client.listRules(filter))
  )

  server.tool(
    'create_sender_rules',
    SENDER_RULE_TOOL_DESCRIPTIONS.create_sender_rules,
    {
      action,
      patterns: z.array(z.string().min(1)).min(1).max(MAX_BATCH).describe('Sender addresses or wildcard patterns'),
      scope,
      domainId: z
        .number()
        .int()
        .positive()
        .optional()
        .describe("Required for scope domain: the account's mail domain id, as on an existing domain rule's domain_id. Ids from other Paubox tools may not match"),
    },
    (rules: { action: Action; patterns: string[]; scope: Scope; domainId?: number }) =>
      run('create sender rules', (client) => client.createRules(rules))
  )

  server.tool(
    'update_sender_rule',
    SENDER_RULE_TOOL_DESCRIPTIONS.update_sender_rule,
    { scope, id: ruleId, action, pattern: z.string().min(1).describe('The new pattern') },
    (rule: { scope: Scope; id: number; action: Action; pattern: string }) =>
      run('update sender rule', (client) => client.updateRule(rule))
  )

  server.tool(
    'delete_sender_rules',
    SENDER_RULE_TOOL_DESCRIPTIONS.delete_sender_rules,
    {
      rules: z
        .array(z.object({ scope, id: ruleId }))
        .min(1)
        .max(MAX_BATCH)
        .describe('The rules to delete'),
    },
    ({ rules }: { rules: Array<{ scope: Scope; id: number }> }) =>
      run('delete sender rules', (client) => client.deleteRules(rules))
  )
}
