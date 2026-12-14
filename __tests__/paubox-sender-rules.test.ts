// The inbound sender rule tools against a stub transport: the real axios identity
// interceptor and runTool, so request shapes, the connection-token-only rule and
// the request ID on errors are what the hosted server would produce.
import axios, { AxiosError, type InternalAxiosRequestConfig } from 'axios'
import { z } from 'zod'
import { installAxiosIdentity, runTool } from '../lib/client-identity'
import {
  CONNECTION_ENDED_TEXT,
  CONNECTIONS_OFF_TEXT,
  NO_CONNECTION_TEXT,
  SECURITY_API_BASE_URL,
  registerSenderRuleTools,
} from '../lib/paubox-sender-rules'

const TOKEN = 'pbca_unit_connection_token'
const IAM_URL = 'https://pb-iam.stg.pauboxlab.com'
const ENTITLEMENTS_URL = `${IAM_URL}/v1/token_entitlements?connection_tokens=1`
const RULES_URL = 'https://api.paubox.com/security/sender_rules'

type Sent = { method: string; url: string; headers: Record<string, unknown>; body: unknown }
type Answer = { status: number; data?: unknown } | 'network-error'
type ToolResult = { content: Array<{ type: string; text: string }>; isError?: boolean }
type Tool = { schema: Record<string, z.ZodType>; handler: (args: unknown) => Promise<unknown> }

const sent: Sent[] = []
let answers: Answer[] = []
let connection: { iamUrl: string | null; connectionToken?: string }

const http = axios.create()
installAxiosIdentity(http)
http.defaults.adapter = async (config: InternalAxiosRequestConfig) => {
  sent.push({
    method: String(config.method).toUpperCase(),
    url: http.getUri(config),
    headers: config.headers.toJSON(),
    body: typeof config.data === 'string' ? JSON.parse(config.data) : undefined,
  })
  const answer = answers.shift() ?? { status: 200, data: {} }
  if (answer === 'network-error') throw new AxiosError('socket hang up', 'ECONNRESET', config)
  return { status: answer.status, statusText: '', headers: {}, config, data: answer.data }
}

const tools = new Map<string, Tool>()
registerSenderRuleTools(
  {
    tool: (name, _description, schema, handler) =>
      tools.set(name, { schema, handler: handler as unknown as Tool['handler'] }),
  },
  { connection: () => connection, http: (config) => http.request(config) },
)

async function call(name: string, args: unknown): Promise<ToolResult> {
  const tool = tools.get(name)
  if (!tool) throw new Error(`no tool ${name}`)
  const result = (await runTool(name, () => tool.handler(args))) as ToolResult
  expect(result.content[0].text).not.toContain(TOKEN)
  return result
}

const account = { status: 200, data: { id: 5, customer_id: 42, connection: { id: 3, read_only: false } } }
const requestIdOf = (request: Sent) => request.headers['X-Request-Id'] as string

beforeEach(() => {
  sent.length = 0
  answers = []
  connection = { iamUrl: IAM_URL, connectionToken: TOKEN }
})

const VALID_ARGS: Record<string, unknown> = {
  list_sender_rules: {},
  create_sender_rules: { action: 'block', patterns: ['*@spam.io'], scope: 'customer' },
  update_sender_rule: { scope: 'address', id: 9, action: 'allow', pattern: 'pat@example.com' },
  delete_sender_rules: { rules: [{ scope: 'customer', id: 1 }] },
}

describe('SECURITY_API_BASE_URL', () => {
  it('is /security beside the API base', () => {
    expect(SECURITY_API_BASE_URL).toBe('https://api.paubox.com/security')
  })
})

describe('sender rule tool requests', () => {
  it('list_sender_rules asks IAM for the account, then lists with every filter and the connection token', async () => {
    const page = { data: [{ scope: 'domain', id: 7, action: 'block', pattern: '*@spam.io' }], pageInfo: { count: 1 } }
    answers = [account, { status: 200, data: page }]

    const result = await call('list_sender_rules', {
      page: 2,
      items: 10,
      search: 'spam',
      scope: 'domain',
      action: 'block',
      domainId: 70,
      orderBy: 'pattern',
      order: 'asc',
    })

    expect(sent.map(({ method, url }) => [method, url])).toEqual([
      ['GET', ENTITLEMENTS_URL],
      [
        'GET',
        `${RULES_URL}?page=2&items=10&search=spam&scope=domain&action=block&domain_id=70&order_by=pattern&order=asc&customer_id=42`,
      ],
    ])
    for (const request of sent) {
      expect(request.headers.Authorization).toBe(`Bearer ${TOKEN}`)
      expect(request.headers['X-Paubox-Client-Command']).toBe('list_sender_rules')
      expect(requestIdOf(request)).toMatch(/^pbmcp-/)
    }
    expect(result.isError).toBe(false)
    expect(JSON.parse(result.content[0].text)).toEqual(page)
  })

  it('list_sender_rules with no filters sends only customer_id', async () => {
    answers = [account, { status: 200, data: { data: [] } }]
    await call('list_sender_rules', {})
    expect(sent[1].url).toBe(`${RULES_URL}?customer_id=42`)
  })

  it('create_sender_rules posts every pattern with one action and scope', async () => {
    const outcome = { created: ['*@spam.io'], existing: ['bad@evil.io'], invalid: [{ pattern: 'nope', reason: 'is missing @ symbol' }] }
    answers = [account, { status: 200, data: outcome }]

    const result = await call('create_sender_rules', {
      action: 'block',
      patterns: ['*@spam.io', 'bad@evil.io', 'nope'],
      scope: 'domain',
      domainId: 70,
    })

    expect(sent[1]).toMatchObject({
      method: 'POST',
      url: `${RULES_URL}?customer_id=42`,
      body: { action: 'block', patterns: ['*@spam.io', 'bad@evil.io', 'nope'], scope: 'domain', domain_id: 70 },
    })
    expect(JSON.parse(result.content[0].text)).toEqual(outcome)
  })

  it('update_sender_rule patches the rule by scope and id', async () => {
    answers = [account, { status: 200, data: { updated: true } }]
    await call('update_sender_rule', VALID_ARGS.update_sender_rule)
    expect(sent[1]).toMatchObject({
      method: 'PATCH',
      url: `${RULES_URL}/address/9?customer_id=42`,
      body: { action: 'allow', pattern: 'pat@example.com' },
    })
  })

  it('delete_sender_rules posts the rules to batch_delete', async () => {
    answers = [account, { status: 200, data: { deleted: 2 } }]
    const result = await call('delete_sender_rules', {
      rules: [
        { scope: 'customer', id: 1 },
        { scope: 'address', id: 2 },
      ],
    })
    expect(sent[1]).toMatchObject({
      method: 'POST',
      url: `${RULES_URL}/batch_delete?customer_id=42`,
      body: { rules: [{ scope: 'customer', id: 1 }, { scope: 'address', id: 2 }] },
    })
    expect(JSON.parse(result.content[0].text)).toEqual({ deleted: 2 })
  })

  it("takes no tool to Paubox's global rules, which pb_security neither lists nor writes", () => {
    const accepts = (name: string, args: unknown) => z.object((tools.get(name) as Tool).schema).safeParse(args).success
    expect(accepts('list_sender_rules', { scope: 'global' })).toBe(false)
    expect(accepts('create_sender_rules', { ...(VALID_ARGS.create_sender_rules as object), scope: 'global' })).toBe(false)
    expect(accepts('update_sender_rule', { ...(VALID_ARGS.update_sender_rule as object), scope: 'global' })).toBe(false)
    expect(accepts('delete_sender_rules', { rules: [{ scope: 'global', id: 1 }] })).toBe(false)
    for (const [name, args] of Object.entries(VALID_ARGS)) expect([name, accepts(name, args)]).toEqual([name, true])
  })
})

describe('without a usable connection', () => {
  it.each(Object.keys(VALID_ARGS))('%s refuses without a connection token and sends nothing', async (name: string) => {
    connection = { iamUrl: IAM_URL }
    const result = await call(name, VALID_ARGS[name])
    expect(result).toEqual({ content: [{ type: 'text', text: NO_CONNECTION_TEXT }], isError: true })
    expect(sent).toEqual([])
  })

  it.each(Object.keys(VALID_ARGS))('%s refuses while connections are off, even with a token', async (name: string) => {
    connection = { iamUrl: null, connectionToken: TOKEN }
    const result = await call(name, VALID_ARGS[name])
    expect(result).toEqual({ content: [{ type: 'text', text: CONNECTIONS_OFF_TEXT }], isError: true })
    expect(sent).toEqual([])
  })
})

describe('errors', () => {
  const textOf = (result: ToolResult) => result.content[0].text
  const noteFor = (request: Sent) => `Paubox request ID: ${requestIdOf(request)}`

  it("passes on pb_security's 403 for a read-only connection, with the request ID", async () => {
    answers = [account, { status: 403, data: { message: "this connection is read-only and can't make changes" } }]
    const result = await call('create_sender_rules', VALID_ARGS.create_sender_rules)
    expect(result.isError).toBe(true)
    expect(textOf(result)).toContain(
      "Failed to create sender rules: Paubox Inbound Security answered HTTP 403: this connection is read-only and can't make changes",
    )
    expect(textOf(result)).toContain(noteFor(sent[1]))
  })

  it.each([
    [404, 'sender rule not found'],
    [409, 'a rule with that pattern already exists'],
    [422, 'notanemail is missing @ symbol'],
  ])('passes on a %i with its message and the request ID', async (status: number, message: string) => {
    answers = [account, { status, data: { message } }]
    const result = await call('update_sender_rule', VALID_ARGS.update_sender_rule)
    expect(textOf(result)).toContain(`Paubox Inbound Security answered HTTP ${status}: ${message}`)
    expect(textOf(result)).toContain(noteFor(sent[1]))
  })

  // pb_security also answers 401 when it can't check the token or refuses the user;
  // only IAM's 401 says the connection is gone.
  it("passes on pb_security's 401 without telling the user to reconnect", async () => {
    answers = [account, { status: 401, data: { message: 'unauthorized' } }]
    const result = await call('list_sender_rules', {})
    expect(textOf(result)).toContain('Failed to list sender rules: Paubox Inbound Security answered HTTP 401: unauthorized')
    expect(textOf(result)).not.toContain(CONNECTION_ENDED_TEXT)
    expect(textOf(result)).toContain(noteFor(sent[1]))
  })

  it('asks the user to reconnect, and stops before pb_security, when IAM refuses the token', async () => {
    answers = [{ status: 401, data: { error: 'Invalid or expired token' } }]
    const result = await call('delete_sender_rules', VALID_ARGS.delete_sender_rules)
    expect(sent).toHaveLength(1)
    expect(textOf(result)).toContain(CONNECTION_ENDED_TEXT)
    expect(textOf(result)).toContain(noteFor(sent[0]))
  })

  it('stops before pb_security when IAM is unavailable', async () => {
    answers = [{ status: 503, data: { error: 'Service unavailable' } }]
    const result = await call('list_sender_rules', {})
    expect(sent).toHaveLength(1)
    expect(textOf(result)).toContain('Failed to list sender rules: Paubox IAM answered HTTP 503')
    expect(textOf(result)).toContain(noteFor(sent[0]))
  })

  it("refuses an IAM answer that doesn't name the account", async () => {
    answers = [{ status: 200, data: { id: 5 } }]
    const result = await call('list_sender_rules', {})
    expect(sent).toHaveLength(1)
    expect(textOf(result)).toBe("Failed to list sender rules: Paubox IAM did not name your connection's account")
  })

  it('reports a network failure with the request ID and no token', async () => {
    answers = [account, 'network-error']
    const result = await call('list_sender_rules', {})
    expect(textOf(result)).toContain('Failed to list sender rules: socket hang up')
    expect(textOf(result)).toContain(noteFor(sent[1]))
  })
})
