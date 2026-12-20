// Every tool must carry a title and a read-only or destructive hint: Claude
// uses them for permissions, and the Anthropic Connectors Directory rejects
// servers without them.
import request from 'supertest'
import { TOOL_ANNOTATIONS, registerAnnotatedTools } from '../lib/tool-annotations'
import { createTestServer, closeTestServer, TestServer, TEST_AUTH_HEADERS } from './test-helpers'
import toolsJson from '../tools.json'

const expectedTools: string[] = toolsJson

function parseSse(text: string) {
  const dataMatch = text.match(/data: (.+)/)
  if (!dataMatch) throw new Error(`No SSE data line found in response: ${text.slice(0, 200)}`)
  return JSON.parse(dataMatch[1])
}

describe('TOOL_ANNOTATIONS table', () => {
  it('classifies exactly the tools in tools.json', () => {
    expect(Object.keys(TOOL_ANNOTATIONS).sort()).toEqual([...expectedTools].sort())
  })

  it.each(Object.entries(TOOL_ANNOTATIONS))('%s has a title and a consistent hint', (_name, a) => {
    expect(a.title.length).toBeGreaterThan(0)
    expect(a.title.length).toBeLessThanOrEqual(64)
    if (a.readOnlyHint) {
      expect(a.destructiveHint).toBe(false)
    } else {
      expect(typeof a.destructiveHint).toBe('boolean')
    }
  })

  it('makes every send, delete and cancel destructive so Claude always asks first', () => {
    for (const name of expectedTools) {
      if (/^(send|schedule|reschedule|cancel|delete)_/.test(name)) {
        expect([name, TOOL_ANNOTATIONS[name].destructiveHint]).toEqual([name, true])
      }
    }
  })

  // OpenAI's directory scan flags a tool that reaches arbitrary destinations but isn't open world.
  it.each(['send_secure_email', 'submit_form', 'create_form', 'update_form'])(
    "marks %s as open world: it reaches people outside the caller's account",
    (name) => {
      expect(TOOL_ANNOTATIONS[name].openWorldHint).toBe(true)
    }
  )

  it.each(['create_contact_import', 'start_contact_import'])(
    'marks %s as open world: trigger_automations can start automations that email the contacts',
    (name) => {
      expect(TOOL_ANNOTATIONS[name].openWorldHint).toBe(true)
    }
  )

  it.each([
    ['create_contact', 'restores a contact deleted in the last 30 days'],
    ['create_subscriber', 'updates an existing subscriber with the same email or phone'],
  ])('makes %s destructive: it %s', (name) => {
    expect(TOOL_ANNOTATIONS[name].destructiveHint).toBe(true)
  })

  it('never marks a list/get/export tool as a write', () => {
    for (const name of expectedTools) {
      if (/^(list|get|export|check|validate)_/.test(name)) {
        expect([name, TOOL_ANNOTATIONS[name].readOnlyHint]).toEqual([name, true])
      }
    }
  })
})

describe('registerAnnotatedTools', () => {
  function fakeServer() {
    const calls: unknown[][] = []
    const server = { tool: (...args: unknown[]) => calls.push(args) }
    registerAnnotatedTools(server)
    return { server, calls }
  }

  it('inserts the annotations before the handler', () => {
    const { server, calls } = fakeServer()
    const handler = () => ({ content: [] })
    server.tool('list_forms', 'List forms', {}, handler)
    expect(calls[0]).toEqual(['list_forms', 'List forms', {}, TOOL_ANNOTATIONS.list_forms, handler])
  })

  it('refuses a tool with no classification', () => {
    const { server } = fakeServer()
    expect(() => server.tool('drop_everything', 'x', {}, () => ({}))).toThrow(/no entry in TOOL_ANNOTATIONS/)
  })

  it('refuses a registration shape it cannot annotate', () => {
    const { server } = fakeServer()
    expect(() => server.tool('list_forms', () => ({}))).toThrow(/must be registered/)
  })
})

describe('hosted server tools/list', () => {
  let testServer: TestServer

  beforeAll(async () => {
    testServer = await createTestServer()
  }, 30000)

  afterAll(async () => {
    await closeTestServer(testServer)
  })

  it('serves every tool with its annotations', async () => {
    const res = await request(testServer.baseUrl)
      .post('/mcp')
      .set('Content-Type', 'application/json')
      .set('Accept', 'application/json, text/event-stream')
      .set(TEST_AUTH_HEADERS)
      .send({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} })
    expect(res.statusCode).toBe(200)
    const data = res.body?.result ? res.body : parseSse(res.text)
    const tools: Array<{ name: string; annotations?: Record<string, unknown> }> = data.result.tools
    expect(tools).toHaveLength(expectedTools.length)
    for (const tool of tools) {
      expect([tool.name, tool.annotations]).toEqual([tool.name, TOOL_ANNOTATIONS[tool.name]])
    }
  })
})
