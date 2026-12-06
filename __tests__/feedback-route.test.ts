// End-to-end through the built Next.js server: the /api/feedback route and
// the hosted submit_feedback tool. Delivery is not configured in tests, so a
// valid submission must come back as unavailable rather than silently dropped.
import request from 'supertest'
import { createTestServer, closeTestServer, TestServer, TEST_AUTH_HEADERS } from './test-helpers'

let testServer: TestServer

beforeAll(async () => {
  testServer = await createTestServer()
}, 30000)

afterAll(async () => {
  await closeTestServer(testServer)
})

function parseSse(text: string) {
  const dataMatch = text.match(/data: (.+)/)
  if (!dataMatch) throw new Error(`No SSE data line found in response: ${text.slice(0, 200)}`)
  return JSON.parse(dataMatch[1])
}

const valid = {
  category: 'bug',
  message: 'check_email_status returned an HTML 404 for a fresh id.',
  source: 'cli',
  client_version: '2.1.1',
}

describe('POST /api/feedback', () => {
  it('returns 400 with every validation error', async () => {
    const res = await request(testServer.baseUrl)
      .post('/api/feedback')
      .set('Content-Type', 'application/json')
      .send({ category: 'nope', message: 'x' })
    expect(res.statusCode).toBe(400)
    expect(res.body.error).toBe('invalid_feedback')
    expect(res.body.errors.length).toBeGreaterThanOrEqual(3)
  })

  it('needs no API key, and answers 503 while delivery is unconfigured', async () => {
    const res = await request(testServer.baseUrl)
      .post('/api/feedback')
      .set('Content-Type', 'application/json')
      .send(valid)
    expect(res.statusCode).toBe(503)
    expect(res.body.error).toBe('feedback_unavailable')
  })
})

describe('submit_feedback tool', () => {
  it('validates input and reports when feedback cannot be delivered', async () => {
    const res = await request(testServer.baseUrl)
      .post('/mcp')
      .set('Content-Type', 'application/json')
      .set('Accept', 'application/json, text/event-stream')
      .set(TEST_AUTH_HEADERS)
      .send({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'submit_feedback',
          arguments: { category: 'docs', message: 'The webhooks page lists an event the API rejects.', tool: 'create_webhook_endpoint' },
        },
      })
    expect(res.statusCode).toBe(200)
    const data = res.body?.result ? res.body : parseSse(res.text)
    expect(data.result.content[0].text).toContain('Feedback was not sent: feedback_unavailable')
  })
})
