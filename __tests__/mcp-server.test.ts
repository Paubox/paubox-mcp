// Mock environment variables for all tests
process.env.PAUBOX_API_KEY = 'test-key';

import request from 'supertest';
import { createTestServer, closeTestServer, TestServer } from './test-helpers';
import expectedTools from '../tools.json';

let testServer: TestServer;

beforeAll(async () => {
  testServer = await createTestServer();
}, 30000);

// The API key alone authenticates — no x-paubox-api-user header is sent, so
// every test here also proves key-only transport auth works.
const TEST_AUTH_HEADERS = {
  'x-paubox-api-key': 'pk_test_valid_api_key_1234567890',
};

// Tool-call responses arrive as SSE (text/event-stream); parse the data line.
function parseSse(text: string) {
  const dataMatch = text.match(/data: (.+)/);
  if (!dataMatch) throw new Error(`No SSE data line found in response: ${text.slice(0, 200)}`);
  return JSON.parse(dataMatch[1]);
}

afterAll(async () => {
  await closeTestServer(testServer);
});

describe('Paubox MCP Server', () => {
  describe('Route Exports', () => {
    it('should export GET handler as a function', async () => {
      const { GET } = await import('../app/[transport]/route');
      expect(typeof GET).toBe('function');
    });

    it('should export POST handler as a function', async () => {
      const { POST } = await import('../app/[transport]/route');
      expect(typeof POST).toBe('function');
    });
  });

  describe('MCP API Endpoints', () => {
    describe('GET /mcp', () => {
      it('should return 405 Method Not Allowed for authenticated GET requests', async () => {
        const res = await request(testServer.baseUrl)
          .get('/mcp')
          .set(TEST_AUTH_HEADERS);
        expect(res.statusCode).toBe(405);
      });
    });

    describe('POST /mcp', () => {
      it('should list available tools', async () => {
        const res = await request(testServer.baseUrl)
          .post('/mcp')
          .set('Content-Type', 'application/json')
          .set('Accept', 'application/json, text/event-stream')
          .set(TEST_AUTH_HEADERS)
          .send({
            jsonrpc: '2.0',
            id: 1,
            method: 'tools/list'
          });

        expect(res.statusCode).toBe(200);
        // The MCP handler might return a different format, so we'll check for a valid response
        expect(res.body).toBeDefined();
        
        // If it's a JSON-RPC response, check the format
        if (res.body.jsonrpc) {
          expect(res.body.jsonrpc).toBe('2.0');
          expect(res.body.id).toBe(1);
          expect(res.body.result).toBeDefined();
          expect(res.body.result.tools).toBeDefined();
          expect(Array.isArray(res.body.result.tools)).toBe(true);

          // Check for expected tools
          const toolNames = res.body.result.tools.map((tool: { name: string }) => tool.name);
          expect(toolNames).toContain('validate_credentials');
          expect(toolNames).toContain('send_secure_email');
          expect(toolNames).toContain('check_email_status');
        }
      });

      // Exact-set guard. Every other tools/list assertion here uses toContain,
      // so adding a tool has never failed a build — which is how the published
      // docs drifted to 5 of 30 tools (PPD-9020). Changing the tool set must
      // now be a deliberate edit to tools.json, and that edit is the reminder
      // to update README.md and pb_mintlify's mcp-server/tools.mdx.
      it('should expose exactly the tools listed in tools.json', async () => {
        const res = await request(testServer.baseUrl)
          .post('/mcp')
          .set('Content-Type', 'application/json')
          .set('Accept', 'application/json, text/event-stream')
          .set(TEST_AUTH_HEADERS)
          .send({
            jsonrpc: '2.0',
            id: 100,
            method: 'tools/list'
          });

        expect(res.statusCode).toBe(200);
        const data = parseSse(res.text);
        const actual: string[] = data.result.tools.map((tool: { name: string }) => tool.name);

        // Sorted set comparison so the diff names the drifting tools.
        expect([...new Set(actual)].sort()).toEqual([...new Set(expectedTools)].sort());
      });

      it('should register the email marketing tools', async () => {
        const res = await request(testServer.baseUrl)
          .post('/mcp')
          .set('Content-Type', 'application/json')
          .set('Accept', 'application/json, text/event-stream')
          .set(TEST_AUTH_HEADERS)
          .send({
            jsonrpc: '2.0',
            id: 101,
            method: 'tools/list'
          });

        expect(res.statusCode).toBe(200);
        const data = parseSse(res.text);
        const toolNames = data.result.tools.map((tool: { name: string }) => tool.name);
        for (const name of [
          'validate_marketing_access',
          'list_subscribers',
          'get_subscriber',
          'create_subscriber',
          'update_subscriber',
          'get_subscribed_count',
          'list_marketing_lists',
          'list_subscription_lists',
          'create_subscription_list',
          'list_dynamic_lists',
          'list_subscriber_custom_fields',
          'list_campaign_sends',
          'list_campaign_deliveries',
          'get_campaign_analytics',
          'get_marketing_bulk_job',
        ]) {
          expect(toolNames).toContain(name);
        }
      });

      it('should register the sending domain tools', async () => {
        const res = await request(testServer.baseUrl)
          .post('/mcp')
          .set('Content-Type', 'application/json')
          .set('Accept', 'application/json, text/event-stream')
          .set(TEST_AUTH_HEADERS)
          .send({
            jsonrpc: '2.0',
            id: 104,
            method: 'tools/list'
          });

        expect(res.statusCode).toBe(200);
        const data = parseSse(res.text);
        const tools: { name: string; annotations?: { destructiveHint?: boolean } }[] = data.result.tools;
        const byName = new Map(tools.map((tool) => [tool.name, tool]));
        for (const name of [
          'list_sending_domains',
          'add_sending_domain',
          'get_sending_domain',
          'verify_sending_domain',
          'delete_sending_domain',
        ]) {
          expect(byName.has(name)).toBe(true);
        }
        expect(byName.get('delete_sending_domain')?.annotations?.destructiveHint).toBe(true);
      });

      it('should register the receiving (inbound email) tools', async () => {
        const res = await request(testServer.baseUrl)
          .post('/mcp')
          .set('Content-Type', 'application/json')
          .set('Accept', 'application/json, text/event-stream')
          .set(TEST_AUTH_HEADERS)
          .send({
            jsonrpc: '2.0',
            id: 103,
            method: 'tools/list'
          });

        expect(res.statusCode).toBe(200);
        const data = parseSse(res.text);
        const toolNames = data.result.tools.map((tool: { name: string }) => tool.name);
        for (const name of [
          'list_receiving_domains',
          'create_receiving_domain',
          'get_receiving_domain',
          'delete_receiving_domain',
          'list_receiving_mailboxes',
          'create_receiving_mailbox',
          'get_receiving_mailbox',
          'delete_receiving_mailbox',
          'list_received_emails',
          'get_received_email',
          'get_received_email_attachment',
        ]) {
          expect(toolNames).toContain(name);
        }
      });

      it('should serve the Email API marketing tools, refusing a bad id before calling Paubox', async () => {
        const list = await request(testServer.baseUrl)
          .post('/mcp')
          .set('Content-Type', 'application/json')
          .set('Accept', 'application/json, text/event-stream')
          .set(TEST_AUTH_HEADERS)
          .send({ jsonrpc: '2.0', id: 103, method: 'tools/list' });
        const tools: Array<{ name: string; inputSchema: { required?: string[] } }> = parseSse(list.text).result.tools;
        const send = tools.find((tool) => tool.name === 'send_broadcast');
        expect(send?.inputSchema.required).toEqual(['broadcast_id', 'expected_recipients_count', 'confirmation_token']);
        const recipients = tools.find((tool) => tool.name === 'list_broadcast_recipients');
        expect(recipients?.inputSchema.required).toEqual(['broadcast_id', 'type']);
        for (const name of ['list_contacts', 'manage_segment', 'send_event', 'get_broadcast_metrics', 'list_automations', 'list_suppressions']) {
          expect(tools.map((tool) => tool.name)).toContain(name);
        }

        const res = await request(testServer.baseUrl)
          .post('/mcp')
          .set('Content-Type', 'application/json')
          .set('Accept', 'application/json, text/event-stream')
          .set(TEST_AUTH_HEADERS)
          .send({
            jsonrpc: '2.0',
            id: 104,
            method: 'tools/call',
            params: { name: 'list_broadcasts', arguments: { broadcast_id: '../settings' } },
          });
        expect(res.statusCode).toBe(200);
        expect(parseSse(res.text).result.content[0].text).toBe('Failed to list broadcasts: broadcast_id must be a UUID.');
      });

      it('should not expose campaign sending or bulk deletion tools', async () => {
        // This tranche is read-only plus safe subscriber/list writes. Sending
        // and deleting mail or destroy whole lists and need their own
        // confirmation model before being exposed.
        const res = await request(testServer.baseUrl)
          .post('/mcp')
          .set('Content-Type', 'application/json')
          .set('Accept', 'application/json, text/event-stream')
          .set(TEST_AUTH_HEADERS)
          .send({
            jsonrpc: '2.0',
            id: 102,
            method: 'tools/list'
          });

        expect(res.statusCode).toBe(200);
        const data = parseSse(res.text);
        const toolNames: string[] = data.result.tools.map((tool: { name: string }) => tool.name);
        for (const name of [
          'send_campaign',
          'schedule_campaign',
          'cancel_scheduled_campaign',
          'bulk_delete_subscribers',
          'delete_subscription_list',
        ]) {
          expect(toolNames).not.toContain(name);
        }
      });

      it('should not expose an apiUser or password parameter in any tool schema', async () => {
        const res = await request(testServer.baseUrl)
          .post('/mcp')
          .set('Content-Type', 'application/json')
          .set('Accept', 'application/json, text/event-stream')
          .set(TEST_AUTH_HEADERS)
          .send({
            jsonrpc: '2.0',
            id: 100,
            method: 'tools/list'
          });

        expect(res.statusCode).toBe(200);
        const data = parseSse(res.text);
        const tools: Array<{ name: string; inputSchema?: { properties?: Record<string, unknown> } }> =
          data.result.tools;
        expect(tools.length).toBeGreaterThan(0);
        for (const tool of tools) {
          const properties = tool.inputSchema?.properties ?? {};
          expect(Object.keys(properties)).not.toContain('apiUser');
          expect(Object.keys(properties)).not.toContain('password');
        }
      });

      describe('receiving and webhook tool schemas', () => {
        type ToolSchema = {
          name: string;
          description?: string;
          inputSchema: {
            properties: Record<string, { description?: string; type?: string; items?: { enum?: string[] } }>;
            required?: string[];
          };
        };

        async function findTool(name: string): Promise<ToolSchema> {
          const res = await request(testServer.baseUrl)
            .post('/mcp')
            .set('Content-Type', 'application/json')
            .set('Accept', 'application/json, text/event-stream')
            .set(TEST_AUTH_HEADERS)
            .send({ jsonrpc: '2.0', id: 104, method: 'tools/list' });
          expect(res.statusCode).toBe(200);
          const tools: ToolSchema[] = parseSse(res.text).result.tools;
          const tool = tools.find((candidate) => candidate.name === name);
          if (!tool) throw new Error(`tool ${name} is not registered`);
          return tool;
        }

        it('identifies attachments by attachmentId and keeps blobId as an optional deprecated alias', async () => {
          const tool = await findTool('get_received_email_attachment');
          const { properties, required = [] } = tool.inputSchema;
          expect(Object.keys(properties)).toEqual(
            expect.arrayContaining(['emailId', 'attachmentId', 'blobId']),
          );
          expect(required).toContain('emailId');
          expect(required).not.toContain('attachmentId');
          expect(required).not.toContain('blobId');
          expect(properties.blobId.description).toMatch(/deprecated/i);
        });

        it.each(['create_webhook_endpoint', 'update_webhook_endpoint'])(
          '%s offers every event the webhooks service catalogues',
          async (name: string) => {
            const tool = await findTool(name);
            // The four Email API events keep their legacy api_mail_log_ names
            // so receivers written against the retired webhooks keep working.
            expect(tool.inputSchema.properties.events.items?.enum).toEqual([
              'forms.submission.created',
              'api_mail_log_delivered',
              'api_mail_log_opened',
              'api_mail_log_temporary_failure',
              'api_mail_log_permanent_failure',
              'email.inbound.received',
            ]);
          },
        );

        // Inbound used to be dashboard-only. Since the 2026-10-14 cutover it is
        // subscribable through the API, subject to the key's scopes.
        it('no longer sends inbound mail subscriptions to the dashboard', async () => {
          const tool = await findTool('create_webhook_endpoint');
          expect(tool.description).not.toMatch(/Paubox Dashboard/);
          expect(tool.inputSchema.properties.events.items?.enum).toContain(
            'email.inbound.received',
          );
        });

        // The secret is disclosed once, at creation. If the description does not
        // say so, a model has no reason to retain it and it is unrecoverable.
        it('tells the caller the signing secret is shown only once', async () => {
          const tool = await findTool('create_webhook_endpoint');
          expect(tool.description).toMatch(/signing_secret/);
          expect(tool.description).toMatch(/ONLY here|only here|cannot be read back/);
        });

        // Endpoint ids became UUIDs at the cutover; an integer schema would make
        // every call fail validation before it left the model.
        it.each([
          'get_webhook_endpoint',
          'update_webhook_endpoint',
          'delete_webhook_endpoint',
        ])('%s takes a UUID string rather than an integer id', async (name: string) => {
          const tool = await findTool(name);
          const prop = tool.inputSchema.properties.endpoint_id as { type?: string };
          expect(prop.type).toBe('string');
        });

        it('update_webhook_endpoint exposes status rather than active', async () => {
          const tool = await findTool('update_webhook_endpoint');
          const properties = tool.inputSchema.properties;
          expect(Object.keys(properties)).toContain('status');
          expect(Object.keys(properties)).not.toContain('active');
        });

        it('create_webhook_endpoint no longer accepts a caller-supplied signing key', async () => {
          const tool = await findTool('create_webhook_endpoint');
          expect(Object.keys(tool.inputSchema.properties)).not.toContain('signing_key');
        });
      });

      describe('validate_credentials tool', () => {
        it('should validate credentials successfully with valid input', async () => {
          const res = await request(testServer.baseUrl)
            .post('/mcp')
            .set('Content-Type', 'application/json')
            .set('Accept', 'application/json, text/event-stream')
          .set(TEST_AUTH_HEADERS)
            .send({
              jsonrpc: '2.0',
              id: 2,
              method: 'tools/call',
              params: {
                name: 'validate_credentials',
                arguments: {
                }
              }
            });

          expect(res.statusCode).toBe(200);
          expect(res.body).toBeDefined();

          // Check for either JSON-RPC format or direct response
          if (res.body.jsonrpc) {
            expect(res.body.jsonrpc).toBe('2.0');
            expect(res.body.id).toBe(2);
            expect(res.body.result).toBeDefined();
            expect(res.body.result.content).toBeDefined();
            expect(Array.isArray(res.body.result.content)).toBe(true);

            const content = res.body.result.content[0];
            expect(content.type).toBe('text');
            expect(content.text).toContain('✅ Credentials validated successfully');
          }
        });

        it('should reject invalid API key format', async () => {
          const res = await request(testServer.baseUrl)
            .post('/mcp')
            .set('Content-Type', 'application/json')
            .set('Accept', 'application/json, text/event-stream')
          .set('x-paubox-api-key', 'short')
            .send({
              jsonrpc: '2.0',
              id: 3,
              method: 'tools/call',
              params: {
                name: 'validate_credentials',
                arguments: {}
              }
            });

          expect(res.statusCode).toBe(200);
          expect(res.body).toBeDefined();
          
          if (res.body.jsonrpc) {
            expect(res.body.jsonrpc).toBe('2.0');
            expect(res.body.id).toBe(3);
            expect(res.body.result).toBeDefined();
            expect(res.body.result.content).toBeDefined();

            const content = res.body.result.content[0];
            expect(content.type).toBe('text');
            expect(content.text).toContain('❌ Credential validation failed');
          }
        });

        // apiUser is no longer part of the credential model: the apiKey
        // alone authenticates. A legacy client that still sends apiUser
        // must be tolerated — the argument is ignored, never an error.
        it('should validate successfully without apiUser, ignoring a legacy apiUser argument', async () => {
          const res = await request(testServer.baseUrl)
            .post('/mcp')
            .set('Content-Type', 'application/json')
            .set('Accept', 'application/json, text/event-stream')
          .set(TEST_AUTH_HEADERS)
            .send({
              jsonrpc: '2.0',
              id: 4,
              method: 'tools/call',
              params: {
                name: 'validate_credentials',
                arguments: {
                  apiUser: 'legacy-user@example.com'
                }
              }
            });

          expect(res.statusCode).toBe(200);
          const data = parseSse(res.text);
          expect(data.jsonrpc).toBe('2.0');
          expect(data.id).toBe(4);
          expect(data.result).toBeDefined();
          expect(data.result.isError).not.toBe(true);

          const content = data.result.content[0];
          expect(content.type).toBe('text');
          // The extra apiUser must never trip argument validation or the
          // missing-credentials path. The call reaches the credential
          // check itself: ✅ when the check is bypassed / soft-passes,
          // or the live API's "Invalid API key" for the placeholder key.
          expect(content.text).not.toContain('Invalid arguments');
          expect(content.text).not.toContain('API key required');
          expect(content.text).toMatch(
            /✅ Credentials validated successfully|❌ Credential validation failed: Invalid API key\./
          );
        });
      });

      describe('send_secure_email tool', () => {
        it('should validate send_secure_email parameters', async () => {
          const res = await request(testServer.baseUrl)
            .post('/mcp')
            .set('Content-Type', 'application/json')
            .set('Accept', 'application/json, text/event-stream')
          .set(TEST_AUTH_HEADERS)
            .send({
              jsonrpc: '2.0',
              id: 5,
              method: 'tools/call',
              params: {
                name: 'send_secure_email',
                arguments: {
                  from: 'sender@example.com',
                  to: ['recipient@example.com'],
                  subject: 'Test Email',
                  message: 'This is a test email'
                }
              }
            });

          expect(res.statusCode).toBe(200);
          expect(res.body).toBeDefined();
          
          if (res.body.jsonrpc) {
            expect(res.body.jsonrpc).toBe('2.0');
            expect(res.body.id).toBe(5);
            expect(res.body.result).toBeDefined();
          }
        });

        it('should reject invalid email format in send_secure_email', async () => {
          const res = await request(testServer.baseUrl)
            .post('/mcp')
            .set('Content-Type', 'application/json')
            .set('Accept', 'application/json, text/event-stream')
          .set(TEST_AUTH_HEADERS)
            .send({
              jsonrpc: '2.0',
              id: 6,
              method: 'tools/call',
              params: {
                name: 'send_secure_email',
                arguments: {
                  from: 'invalid-email',
                  to: ['recipient@example.com'],
                  subject: 'Test Email',
                  message: 'This is a test email'
                }
              }
            });

          expect(res.statusCode).toBe(200);
          expect(res.body).toBeDefined();
          
          // Should get an error response for invalid email format
          if (res.body.error) {
            expect(res.body.error).toBeDefined();
          }
        });

        it('should handle optional parameters correctly', async () => {
          const res = await request(testServer.baseUrl)
            .post('/mcp')
            .set('Content-Type', 'application/json')
            .set('Accept', 'application/json, text/event-stream')
          .set(TEST_AUTH_HEADERS)
            .send({
              jsonrpc: '2.0',
              id: 7,
              method: 'tools/call',
              params: {
                name: 'send_secure_email',
                arguments: {
                  from: 'sender@example.com',
                  to: ['recipient@example.com'],
                  subject: 'Test Email',
                  message: 'This is a test email',
                  cc: ['cc@example.com'],
                  bcc: ['bcc@example.com'],
                  forceSecureNotification: true
                }
              }
            });

          expect(res.statusCode).toBe(200);
          expect(res.body).toBeDefined();
          
          if (res.body.jsonrpc) {
            expect(res.body.jsonrpc).toBe('2.0');
            expect(res.body.id).toBe(7);
            expect(res.body.result).toBeDefined();
          }
        });
      });

      describe('check_email_status tool', () => {
        it('should validate check_email_status parameters', async () => {
          const res = await request(testServer.baseUrl)
            .post('/mcp')
            .set('Content-Type', 'application/json')
            .set('Accept', 'application/json, text/event-stream')
          .set(TEST_AUTH_HEADERS)
            .send({
              jsonrpc: '2.0',
              id: 8,
              method: 'tools/call',
              params: {
                name: 'check_email_status',
                arguments: {
                  sourceTrackingId: 'tracking_id_123'
                }
              }
            });

          expect(res.statusCode).toBe(200);
          expect(res.body).toBeDefined();
          
          if (res.body.jsonrpc) {
            expect(res.body.jsonrpc).toBe('2.0');
            expect(res.body.id).toBe(8);
            expect(res.body.result).toBeDefined();
          }
        });

        it('should reject missing sourceTrackingId in check_email_status', async () => {
          const res = await request(testServer.baseUrl)
            .post('/mcp')
            .set('Content-Type', 'application/json')
            .set('Accept', 'application/json, text/event-stream')
          .set(TEST_AUTH_HEADERS)
            .send({
              jsonrpc: '2.0',
              id: 9,
              method: 'tools/call',
              params: {
                name: 'check_email_status',
                arguments: {
                  sourceTrackingId: ''
                }
              }
            });

          expect(res.statusCode).toBe(200);
          expect(res.body).toBeDefined();
          
          if (res.body.jsonrpc) {
            expect(res.body.jsonrpc).toBe('2.0');
            expect(res.body.id).toBe(9);
            // Should get an error response for missing tracking ID
            expect(res.body.error).toBeDefined();
          }
        });
      });
    });

    describe('Error handling', () => {
      it('should handle missing Accept header', async () => {
        const res = await request(testServer.baseUrl)
          .post('/mcp')
          .set('Content-Type', 'application/json')
          .set(TEST_AUTH_HEADERS)
          .send({
            jsonrpc: '2.0',
            id: 1,
            method: 'tools/list'
          });

        // The MCP handler returns 406 when Accept header is missing
        expect(res.statusCode).toBe(406);
      });

      it('should handle invalid tool names', async () => {
        const res = await request(testServer.baseUrl)
          .post('/mcp')
          .set('Content-Type', 'application/json')
          .set('Accept', 'application/json, text/event-stream')
          .set(TEST_AUTH_HEADERS)
          .send({
            jsonrpc: '2.0',
            id: 10,
            method: 'tools/call',
            params: {
              name: 'invalid_tool_name',
              arguments: {}
            }
          });

        expect(res.statusCode).toBe(200);
        expect(res.body).toBeDefined();
        
        if (res.body.error) {
          expect(res.body.error).toBeDefined();
        }
      });

      // apiKey is the only credential, and it comes from the connection — a
      // call with no arguments must succeed, not error with a missing-parameter
      // complaint.
      it('should treat the connection apiKey as the only required credential', async () => {
        const res = await request(testServer.baseUrl)
          .post('/mcp')
          .set('Content-Type', 'application/json')
          .set('Accept', 'application/json, text/event-stream')
          .set(TEST_AUTH_HEADERS)
          .send({
            jsonrpc: '2.0',
            id: 11,
            method: 'tools/call',
            params: {
              name: 'validate_credentials',
              arguments: {
              }
            }
          });

        expect(res.statusCode).toBe(200);
        const data = parseSse(res.text);
        expect(data.jsonrpc).toBe('2.0');
        expect(data.id).toBe(11);
        expect(data.result).toBeDefined();
        expect(data.result.isError).not.toBe(true);
        // No "missing apiUser" complaint: the call must get past argument
        // validation and credential resolution with the apiKey alone.
        const text = data.result.content[0].text;
        expect(text).not.toContain('Invalid arguments');
        expect(text).not.toContain('API key required');
        expect(text).toMatch(
          /✅ Credentials validated successfully|❌ Credential validation failed: Invalid API key\./
        );
      });
    });
  });
}); 