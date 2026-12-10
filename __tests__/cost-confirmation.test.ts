import { jest } from '@jest/globals'
import {
  CONFIRMATION_TTL_SECONDS,
  elicitConfirmation,
  issueConfirmation,
  parseAudience,
  quoteBroadcastSend,
  quoteEmailApiPlan,
  verifyConfirmation,
  type ElicitingServer,
} from '../src/cost-confirmation'
import { registerCostTools, type CostToolDeps } from '../src/cost-confirmation'
import { TOOL_ANNOTATIONS } from '../src/tool-annotations'

const KEY = 'test-api-key-0123456789'
const OTHER_KEY = 'other-api-key-9876543210'
const BID = '0199d1c3-4e5f-7a6b-9c8d-1e2f3a4b5c6d'
const params = { broadcast_id: BID, scheduled_at: null }

describe('confirm_cost_id tokens', () => {
  const quote = { type: 'broadcast_send' as const, params, quantity: 1200 }

  it('verifies for the same account, type and parameters, and carries the quantity', () => {
    const { confirm_cost_id } = issueConfirmation(KEY, quote)
    expect(confirm_cost_id.startsWith('pbcc_v1.')).toBe(true)
    expect(verifyConfirmation(confirm_cost_id, KEY, { type: 'broadcast_send', params })).toEqual({
      ok: true,
      quantity: 1200,
    })
  })

  it('treats absent and empty optional params the same, in any key order', () => {
    const { confirm_cost_id } = issueConfirmation(KEY, quote)
    const r = verifyConfirmation(confirm_cost_id, KEY, {
      type: 'broadcast_send',
      params: { scheduled_at: undefined, broadcast_id: BID },
    })
    expect(r.ok).toBe(true)
  })

  it('never contains the API key', () => {
    const { confirm_cost_id } = issueConfirmation(KEY, quote)
    const body = Buffer.from(confirm_cost_id.split('.')[1], 'base64url').toString('utf8')
    expect(body).not.toContain(KEY)
  })

  it('rejects another account', () => {
    const { confirm_cost_id } = issueConfirmation(KEY, quote)
    const r = verifyConfirmation(confirm_cost_id, OTHER_KEY, { type: 'broadcast_send', params })
    expect(r).toEqual({ ok: false, reason: expect.stringContaining('different Paubox account') })
  })

  it('rejects a different broadcast or schedule', () => {
    const { confirm_cost_id } = issueConfirmation(KEY, quote)
    expect(
      verifyConfirmation(confirm_cost_id, KEY, {
        type: 'broadcast_send',
        params: { broadcast_id: '0199d1c3-0000-7a6b-9c8d-1e2f3a4b5c6d', scheduled_at: null },
      }).ok
    ).toBe(false)
    expect(
      verifyConfirmation(confirm_cost_id, KEY, {
        type: 'broadcast_send',
        params: { broadcast_id: BID, scheduled_at: 'in 2 hours' },
      }).ok
    ).toBe(false)
  })

  it('rejects a tampered payload (e.g. a raised recipient count)', () => {
    const { confirm_cost_id } = issueConfirmation(KEY, quote)
    const [prefix, body, sig] = confirm_cost_id.split('.')
    const payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'))
    payload.q = 999999
    const forged = `${prefix}.${Buffer.from(JSON.stringify(payload)).toString('base64url')}.${sig}`
    expect(verifyConfirmation(forged, KEY, { type: 'broadcast_send', params })).toEqual({
      ok: false,
      reason: expect.stringContaining('signature'),
    })
  })

  it('expires', () => {
    const issuedAt = Date.now()
    const { confirm_cost_id } = issueConfirmation(KEY, quote, issuedAt)
    const later = issuedAt + (CONFIRMATION_TTL_SECONDS + 1) * 1000
    expect(verifyConfirmation(confirm_cost_id, KEY, { type: 'broadcast_send', params }, later)).toEqual({
      ok: false,
      reason: expect.stringContaining('expired'),
    })
  })

  it('rejects garbage', () => {
    for (const bad of ['', 'abc', 'pbcc_v1.x', 'pbcc_v2.a.b']) {
      expect(verifyConfirmation(bad, KEY, { type: 'broadcast_send', params }).ok).toBe(false)
    }
  })
})

describe('quotes', () => {
  it('quotes a broadcast from its audience', () => {
    const audience = parseAudience(BID, {
      object: 'broadcast_audience',
      segment: { id: 'x', name: 'Newsletter' },
      topic: null,
      recipients_count: 1200,
      excluded: { unsubscribed: 3, topic_opted_out: 0, suppressed: null },
    })
    const q = quoteBroadcastSend(audience)
    expect(q.quantity).toBe(1200)
    expect(q.unit).toBe('recipients')
    expect(q.confirmable).toBe(true)
    expect(q.summary).toContain('1,200 contacts')
    expect(q.summary).toContain('"Newsletter"')
  })

  it('refuses an audience without a count', () => {
    expect(() => parseAudience(BID, { object: 'broadcast_audience' })).toThrow(/recipient count/)
  })

  it('prices Pro annually and monthly from the published table', () => {
    const annual = quoteEmailApiPlan('pro', 'annual')
    expect(annual.quantity).toBe(708)
    expect(annual.recurrence).toBe('year')
    const monthly = quoteEmailApiPlan('pro', 'monthly')
    expect(monthly.quantity).toBe(76.7)
    expect(monthly.recurrence).toBe('month')
    // No billing API yet, so plan quotes are informational.
    expect(annual.confirmable).toBe(false)
  })

  it('does not invent a price for custom plans', () => {
    const q = quoteEmailApiPlan('custom', 'annual')
    expect(q.quantity).toBeNull()
  })
})

describe('elicitConfirmation', () => {
  const quote = quoteBroadcastSend({ broadcastId: BID, recipientsCount: 10 })
  const fakeServer = (
    caps: { elicitation?: unknown } | undefined,
    reply: () => Promise<{ action: 'accept' | 'decline' | 'cancel'; content?: Record<string, unknown> }>
  ): ElicitingServer => ({ getClientCapabilities: () => caps, elicitInput: jest.fn(reply) })

  it('is unavailable when the client did not declare elicitation (hosted, older clients)', async () => {
    const s = fakeServer(undefined, async () => ({ action: 'accept', content: { approve: true } }))
    expect(await elicitConfirmation(s, quote, 'send')).toBe('unavailable')
    expect(s.elicitInput).not.toHaveBeenCalled()
  })

  it('accepts only an explicit yes', async () => {
    expect(
      await elicitConfirmation(fakeServer({ elicitation: {} }, async () => ({ action: 'accept', content: { approve: true } })), quote, 'send')
    ).toBe('accepted')
    expect(
      await elicitConfirmation(fakeServer({ elicitation: {} }, async () => ({ action: 'accept', content: { approve: false } })), quote, 'send')
    ).toBe('declined')
    expect(await elicitConfirmation(fakeServer({ elicitation: {} }, async () => ({ action: 'cancel' })), quote, 'send')).toBe('declined')
  })

  it('falls back when the dialog errors, and when skipped by env', async () => {
    expect(
      await elicitConfirmation(fakeServer({ elicitation: {} }, async () => { throw new Error('timeout') }), quote, 'send')
    ).toBe('unavailable')
    process.env.PAUBOX_MCP_SKIP_ELICITATION = 'true'
    try {
      const s = fakeServer({ elicitation: {} }, async () => ({ action: 'accept', content: { approve: true } }))
      expect(await elicitConfirmation(s, quote, 'send')).toBe('unavailable')
    } finally {
      delete process.env.PAUBOX_MCP_SKIP_ELICITATION
    }
  })
})

describe('cost tools', () => {
  type Handler = (args: Record<string, unknown>) => Promise<{ content: { text: string }[]; isError?: boolean }>

  function setup(opts: { audience?: number; elicit?: ElicitingServer } = {}) {
    let audience = opts.audience ?? 1200
    const handlers: Record<string, Handler> = {}
    const server = {
      server: opts.elicit,
      tool: (name: string, _d: string, _s: unknown, h: Handler) => {
        handlers[name] = h
      },
    }
    const sends: { id: string; opts: unknown }[] = []
    const deps: CostToolDeps = {
      apiKey: () => KEY,
      missingKeyText: 'no key',
      getAudience: async () => ({ recipients_count: audience, segment: { name: 'Newsletter' } }),
      sendBroadcast: async (id, o) => {
        sends.push({ id, opts: o })
        return { object: 'broadcast', id, status: 'scheduled' }
      },
    }
    registerCostTools(server, deps)
    return { handlers, sends, setAudience: (n: number) => { audience = n } }
  }

  const tokenFrom = (text: string) => JSON.parse(text).confirm_cost_id as string

  it('registers three tools, each with annotations', () => {
    const { handlers } = setup()
    expect(Object.keys(handlers).sort()).toEqual(['confirm_cost', 'get_cost', 'send_broadcast'])
    expect(TOOL_ANNOTATIONS.get_cost.readOnlyHint).toBe(true)
    expect(TOOL_ANNOTATIONS.send_broadcast.destructiveHint).toBe(true)
  })

  it('refuses to send without approval and tells the agent what to quote', async () => {
    const { handlers, sends } = setup()
    const r = await handlers.send_broadcast({ broadcast_id: BID })
    expect(r.isError).toBe(true)
    expect(r.content[0].text).toContain('1,200 contacts')
    expect(r.content[0].text).toContain('confirm_cost')
    expect(sends).toHaveLength(0)
  })

  it('runs get_cost -> confirm_cost -> send_broadcast and pins the approved count', async () => {
    const { handlers, sends } = setup()
    const quote = JSON.parse((await handlers.get_cost({ type: 'broadcast_send', broadcast_id: BID })).content[0].text)
    expect(quote.quantity).toBe(1200)
    const confirmed = await handlers.confirm_cost({ type: 'broadcast_send', broadcast_id: BID, recipients_count: 1200 })
    const sent = await handlers.send_broadcast({ broadcast_id: BID, confirm_cost_id: tokenFrom(confirmed.content[0].text) })
    expect(sent.isError).toBeUndefined()
    expect(sends).toEqual([{ id: BID, opts: { scheduledAt: null, expectedRecipientsCount: 1200 } }])
  })

  it('refuses to confirm a count lower than the live audience', async () => {
    const { handlers } = setup({ audience: 5000 })
    const r = await handlers.confirm_cost({ type: 'broadcast_send', broadcast_id: BID, recipients_count: 1200 })
    expect(r.isError).toBe(true)
    expect(r.content[0].text).toContain('now 5000')
  })

  it('refuses a token issued for a different schedule', async () => {
    const { handlers, sends } = setup()
    const confirmed = await handlers.confirm_cost({ type: 'broadcast_send', broadcast_id: BID, recipients_count: 1200 })
    const r = await handlers.send_broadcast({
      broadcast_id: BID,
      scheduled_at: 'in 2 hours',
      confirm_cost_id: tokenFrom(confirmed.content[0].text),
    })
    expect(r.isError).toBe(true)
    expect(sends).toHaveLength(0)
  })

  it('does not issue confirmations for plan changes, which have no API yet', async () => {
    const { handlers } = setup()
    const r = await handlers.confirm_cost({ type: 'email_api_plan' })
    expect(r.isError).toBe(true)
    expect(r.content[0].text).toContain('dashboard')
  })

  it('uses the confirmation dialog when the client supports it, with no token', async () => {
    const elicit: ElicitingServer = {
      getClientCapabilities: () => ({ elicitation: {} }),
      elicitInput: jest.fn(async () => ({ action: 'accept' as const, content: { approve: true } })),
    }
    const { handlers, sends } = setup({ elicit })
    const r = await handlers.send_broadcast({ broadcast_id: BID })
    expect(r.isError).toBeUndefined()
    expect(elicit.elicitInput).toHaveBeenCalledTimes(1)
    expect(sends[0].opts).toEqual({ scheduledAt: null, expectedRecipientsCount: 1200 })
  })

  it('does not send when the person declines the dialog, even with a valid token', async () => {
    const elicit: ElicitingServer = {
      getClientCapabilities: () => ({ elicitation: {} }),
      elicitInput: jest.fn(async () => ({ action: 'decline' as const })),
    }
    const { handlers, sends } = setup({ elicit })
    const confirmed = await handlers.confirm_cost({ type: 'broadcast_send', broadcast_id: BID, recipients_count: 1200 })
    const r = await handlers.send_broadcast({ broadcast_id: BID, confirm_cost_id: tokenFrom(confirmed.content[0].text) })
    expect(r.isError).toBe(true)
    expect(sends).toHaveLength(0)
  })

  it('rejects a broadcast id that is not a UUID', async () => {
    const { handlers } = setup()
    const r = await handlers.get_cost({ type: 'broadcast_send', broadcast_id: '../domains' })
    expect(r.isError).toBe(true)
  })
})
