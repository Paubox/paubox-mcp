# Paubox MCP Server

## After making changes

Always run the linter after editing any file:

```bash
pnpm lint
```

Fix any errors before considering the task complete.

If you added, removed, or renamed a tool, update `tools.json` in the same
change — `__tests__/mcp-server.test.ts` asserts the live `tools/list` matches it
exactly and will fail CI otherwise. Add the tool to `TOOL_ANNOTATIONS` in
`src/tool-annotations.ts` too, with a `title` and the right
`readOnlyHint`/`destructiveHint`: `registerAnnotatedTools` throws at startup for an
unclassified tool, and the Anthropic Connectors Directory rejects tools without
annotations. Sends, deletes and overwrites are destructive (Claude always asks
first); reads are read-only (they run without asking). Then update the tool docs in both places:

- `README.md`, under Available Tools
- `mcp-server/tools.mdx` in [`Paubox/pb_mintlify`](https://github.com/Paubox/pb_mintlify), which publishes to https://docs.paubox.com/mcp-server/tools

The docs site lives in a different repo, so a tool shipped here is undocumented
until that second PR lands. Skipping it is how the published page drifted to 5
of 30 tools (PPD-9020).

## Local development

Copy `.env.example` to `.env.local` and set `JWT_SECRET` before running the dev server:

```bash
cp .env.example .env.local
# edit .env.local and set JWT_SECRET to a random 32+ char string
# generate one with: openssl rand -base64 32
pnpm dev
```

`JWT_SECRET` is required for the OAuth credential flow (`/oauth/authorize`, `/oauth/token`). The server starts without it, but OAuth endpoints will return 500 until it is set.

## Architecture notes

- **MCP tools (HTTP server)**: `app/[transport]/route.ts` — three email tools (`validate_credentials`, `send_secure_email`, `check_email_status`), two credential-free forms tools (`get_form`, `submit_form`), ten forms management tools (`list_forms`, `create_form`, `update_form`, `archive_form`, `unarchive_form`, `copy_form`, `get_form_stats`, `list_form_submissions`, `export_submissions_csv`, `export_submission_pdf`), and fifteen email marketing tools (`validate_marketing_access`, `list_subscribers`, `get_subscriber`, `create_subscriber`, `update_subscriber`, `get_subscribed_count`, `list_marketing_lists`, `list_subscription_lists`, `create_subscription_list`, `list_dynamic_lists`, `list_subscriber_custom_fields`, `list_campaign_sends`, `list_campaign_deliveries`, `get_campaign_analytics`, `get_marketing_bulk_job`)
- **Agent feedback**: `submit_feedback` (both builds) and `POST /api/feedback` (hosted, no API key, rate-limited per IP) take one payload defined in `src/feedback.ts`, which also validates it and scrubs obvious PHI (emails, phones, SSNs, dates, long digit runs, tokens, URL query strings). The stdio tool and paubox-cli's `paubox feedback` scrub locally and POST to `/api/feedback` (`PAUBOX_FEEDBACK_URL` overrides); the hosted tool calls `submitFeedback` in `lib/feedback.ts` directly. Delivery is a Paubox secure email configured by `PAUBOX_FEEDBACK_API_KEY` / `_FROM` / `_TO`; without them the endpoint answers 503 rather than dropping feedback. Feedback text never goes to Sentry, Slack or logs — only its id, category, source and tool. Keep the payload in step with paubox-cli's `src/lib/feedback.ts`
- **MCP tools (stdio / npm package)**: `src/stdio.ts` — same tool set as the HTTP server, less the inbound sender rule tools (they need a connection token); API key from the `PAUBOX_API_KEY` env var; no per-call credential params
- **Email auth**: the email tools authenticate with the API key alone, sent as `Authorization: Bearer <apiKey>` — no API username is required anywhere. (The legacy `Token token=<apiKey>` scheme is still accepted by the API, but Bearer is the documented preference.)
- **Email API client**: `lib/paubox-email.ts` — axios-based client for the Paubox Email API (`https://api.paubox.com/v1/email`); it replaced the `paubox-node` npm package. The `/email` path segment is required — the bare `/v1` prefix is unrouted and returns an HTML 404 from the gateway
- **API base URL**: `lib/paubox-api.ts` exports `PAUBOX_API_BASE_URL` (env, default `https://api.paubox.com`), and every hosted client builds its base from it. It is a base, not a host: pauboxlab serves the Email API at `https://api.stg.pauboxlab.com/emailapi/v1/email`, and forms, marketing and webhooks are not deployed there
- **Forms auth**: the forms management tools authenticate with a scoped Paubox API key carrying the `forms` scope, sent as `Authorization: Bearer <key>` — they reuse the existing `apiKey` credential. `get_form` and `submit_form` remain credential-free (though `get_form` uses the authenticated endpoint when an `apiKey` is available, so inactive/archived forms become retrievable)
- **Forms API client**: `lib/paubox-forms.ts` — typed client for the Paubox Forms API (`https://api.paubox.com/v1/forms`) used by `app/[transport]/route.ts`; `src/stdio.ts` inlines its own minimal fetch-based client because the stdio build cannot import from `lib/`. As with email, the `/v1` prefix is required — a bare `/forms` base is unrouted
- **Marketing auth**: the marketing tools reuse the same `apiKey` as the email tools — no extra scope or credential. They call the *username-less* Marketing API gateway, whose `ApplicationController#token_authenticate_keyless` resolves the customer by asking the Email API's `/v1/paubox_marketing/auth_check` who the Bearer token belongs to, then loads the `PauboxMarketingCustomer` by the returned `endpoint_username`. A valid key with no marketing customer yields a 404 `Customer Not Found`, which the client maps to an explicit "Marketing is not provisioned for this account" message rather than a generic not-found
- **Marketing API client**: `lib/paubox-marketing.ts` — typed client for the Paubox Marketing API (`https://api.paubox.com/v1/marketing`) used by `app/[transport]/route.ts`; `src/stdio.ts` inlines its own fetch-based equivalent, same as forms. The `/v1` prefix is required here too. Notes that bit us and are encoded in the client:
  - Responses are `fast_jsonapi` documents (`{data: [{id, type, attributes}], total_count, page_info}`); `flattenDocument` collapses them to `{id, ...attributes}` so the model sees flat records
  - ID types are inconsistent upstream: subscribers, subscription lists, dynamic lists, and custom field types key on **uuid**; campaign mailings and campaign sends key on integer **id**. `subscriptionListId` was an integer until list ids turned out to be uuids (list_subscription_lists returns them and the API accepts them), which made every named-list call fail validation
  - `/lists`, `/subscription_lists`, and `/dynamic_lists` ignore `page`/`items` unless `use_pagination` is also set
  - `SubscriberSerializer` gates statistics on the literal string `"true"`, not a boolean
  - `EmailMarketingAnalyticsController#index` derives the report from the **last path segment**, and `request_types.fetch` raises on an unknown key (an opaque 500) — hence the closed `ANALYTICS_REPORTS` enum. Bare `/analytics` is not a valid report
  - Bulk operations return a job id (`jid`/`bid`) rather than a result; poll with `get_marketing_bulk_job`
- **Marketing scope (deliberate)**: this tranche is read-only plus safe subscriber/list writes. Campaign sending, scheduling, and bulk deletion are *not* exposed — they mail or destroy entire lists and need a confirmation model first. `__tests__/mcp-server.test.ts` asserts those tool names stay absent
- **Sending-domain tools**: `list_sending_domains`, `add_sending_domain`, `get_sending_domain`, `verify_sending_domain`, `delete_sending_domain` call the Email API's `/v1/email/domains` with the same `apiKey`. Hosted client: `lib/paubox-domains.ts`; stdio inlines `domainsRequest`. Descriptions live once in `src/domain-tools.ts` (re-exported by `lib/domain-tools.ts`) so both builds tell the model the same workflow. Adding and removing need a full-access key; the API's 403 sentence is passed through as is. Errors read the v1 envelope's `details` rather than `title`, because `title` is only "Forbidden" or "Conflict"
- **paubox.toml tools**: `pull_project_config`, `plan_project_config`, `apply_project_config`, in `src/project-config.ts` (re-exported by `lib/project-config.ts`), which holds the parser, the API calls, the planner and `registerProjectTools`, so both builds register identical tools; each build passes only its key, base URL, `pauboxFetch` transport and env (stdio: `process.env`; hosted: none, so an `env(VAR)` mailbox password is a plan error). It mirrors paubox-cli's `src/lib/project/`: keep the file format and planning rules in step so a file pulled by one pushes from the other. The tools exchange a `files` map (path → content) rather than touching disk. `apply_project_config` recomputes the plan and refuses unless its `plan_id` matches; the id hashes the plan, the files and the account state, because a plan line like "body: changed" reads the same whatever the dashboard now says. Templates are keyed by `id`, not name (staging has three named `secure_message_template`): pull writes ids, `templateBodies` is indexed by position, and an id-less entry adopts a remote template by name only when exactly one matches. Listing forms infers the customer from the key but needs the `forms` scope or full access; a 401/403 skips the section. Receiving domains with `capabilities.receiving === false` are filtered out. smol-toml is loaded with a lazy `import()`: its types are ESM-only, stdio compiles to CommonJS, and jest runs ESM, and `import()` is the one form all three accept
- **OAuth endpoints**: `app/oauth/authorize/route.ts` and `app/oauth/token/route.ts` — implement OAuth 2.1 + PKCE so Claude shows a credential form when the connector is added
- **Sign in with Paubox**: `lib/paubox-sign-in.ts` and `app/oauth/callback/route.ts`. Offered on the authorize page only when `PAUBOX_SIGN_IN_APPROVAL_URL` and `PAUBOX_IAM_URL` are both set; the paste-a-key form stays as the fallback. POST `method=sign_in` sends the browser to the approval page on next.paubox.com with our own PKCE challenge and state, and seals the flow into the `__Host-paubox-mcp-sign-in` cookie (JWE, 10 min). next.paubox.com returns to `/oauth/callback`, which redeems IAM's one-time code at `/v2/api_key_grants/redeem` and issues an ordinary auth code for the new key. IAM accepts the redeem from any caller in its AWS account (no role check yet; PKCE protects the code): the `x-aws-auth` header is a presigned STS GetCallerIdentity URL in us-west-2. The client named on the approval page comes from the allowlisted callback, never from `/register`
- **Connection tokens (ADR-054 step 5)**: behind `PAUBOX_CONNECTION_TOKENS=true` (off by default; needs Sign in with Paubox configured). `lib/iam-connections.ts` redeems, refreshes and revokes at IAM's `/oauth/token` and `/oauth/revoke` as client `paubox-mcp` with `x-aws-auth`. On, the authorize page sends the approval page's standard request (`client_id=paubox-mcp`, `mcp_host`, `redirect_uri=<origin>/oauth/callback`) plus today's `client`, so a page whose `mcp_connections` flag is off (or whose Flagr is down) still issues a key; the standard request needs that exact callback configured in paubox-next; the callback redeems `connection_code` after the key's `code`, and either may be missing. IAM's `pbca_`/`pbcr_` tokens are sealed in our JWE access and refresh tokens, which never outlive them, and reach tools only as `connectionToken` in the credential context: never logs, errors or tool output. IAM's refresh token is single use, so the IAM refresh happens only in `/oauth/token` when the client refreshes, never in a tool call; `refreshConnection` answers a retry or race of the same token on this process with IAM's first answer for a minute (another task gets IAM's `invalid_grant`). IAM `invalid_grant` (or a connection ending within a minute) → our `invalid_grant` (sign in again, even with a key beside it); anything else → with a key, a key-only access token and the unused `pbcr_` kept for the next refresh, so key tools never depend on IAM; without one, 503 `temporarily_unavailable`. `/oauth/revoke` (RFC 7009) revokes the connection inside either of our tokens; ours are stateless and lapse at their next refresh
- **Inbound sender rules**: `list_sender_rules`, `create_sender_rules`, `update_sender_rule`, `delete_sender_rules` in `lib/paubox-sender-rules.ts` (client, descriptions and `registerSenderRuleTools`), hosted only. They call pb_security's `/sender_rules` routes with `Authorization: Bearer <connectionToken>` and never fall back to the API key: no connection token, or `PAUBOX_CONNECTION_TOKENS` off, and the tool says to reconnect with Sign in with Paubox. Every pb_security route needs `customer_id`, which a connection token doesn't carry, so each call first asks IAM's `/v1/token_entitlements?connection_tokens=1` for the connection's account. pb_security is at `/security` on the API proxy (`new URL('/security', PAUBOX_API_BASE_URL)`); api.paubox.com 404s everything but `/v1/<product>`, so production needs a gateway route (or apx.paubox.com) before connections go on there. pb_security enforces scope permissions and read-only connections (the latter with its connection-token change); errors carry its `message`. Only IAM's 401 means the connection ended: pb_security also answers 401 when it can't check a token or refuses the user. pb_security's list holds customer, domain and address rules, never global ones. The dashboard's "Rulesets" page is this one list: there is no ruleset entity and no get-one route
- **Discovery**: `app/.well-known/oauth-authorization-server/route.ts` and `app/.well-known/oauth-protected-resource/route.ts`
- **JWT helpers**: `lib/oauth-jwt.ts` — sign/verify auth codes and access tokens using `jose`
- **Client identification (ADR-050)**: `src/client-identity.ts` (shared by both builds; the hosted server reaches it through `lib/client-identity.ts`) adds `User-Agent: paubox-mcp/<v> (node/<v>; <os> <arch>; http|stdio)`, `X-Paubox-Client`, `X-Paubox-Client-Version`, `X-Paubox-Client-Command` (the tool name) and a fresh `X-Request-Id: pbmcp-<uuid>` to every request bound for a Paubox host. Hosted: an interceptor on the global axios instance, installed in `app/[transport]/route.ts`. stdio: every API call goes through `paubox(...)` (`pauboxFetch`), so don't call `fetch` directly there. `instrumentToolRegistration(server)` runs each tool in a context. When a tool call ends on a failed Paubox request, it appends `Paubox request ID: pbmcp-…` to the result text. The hosted server also reports 5xx, no-response and thrown failures to Sentry, tagged `mcp_tool` and `request_id`; 4xx failures are not reported. Never put tool arguments in these headers (HIPAA). Find a request in Graylog with `request_id:"pbmcp-…"`, or all MCP traffic with `paubox_client:paubox-mcp`. Tests set `PAUBOX_SENTRY_DISABLED=true` (jest.setup.js) so simulated failures stay out of the production Sentry project
- **Credential resolution priority** (highest first): `x-paubox-api-key` header → `Authorization: Bearer <token>`. Tools take no `apiKey` parameter, so a key never passes through the model's context; an `apiKey` argument sent by an old client is stripped by the schema and ignored. Only the API key is needed; a legacy `x-paubox-api-user` header or an old OAuth token carrying `apiUser` is tolerated and ignored

## Building the stdio package

```bash
pnpm build:stdio   # compiles src/stdio.ts → dist/stdio.js
```

The compiled binary is what `npx @paubox/mcp@latest` runs. Test it locally:

```bash
PAUBOX_API_KEY=xxx node dist/stdio.js
```

`package.json`'s `files` must stay `["dist"]`, not `["dist/stdio.js"]`. `src/stdio.ts` imports sibling modules (e.g. `./validate-form-id.js`), which `tsc` emits alongside `dist/stdio.js`; narrowing `files` to the single entry point publishes a package that dies at startup with `Cannot find module './validate-form-id.js'`. Verify with:

```bash
npm pack --dry-run   # dist/stdio.js AND its siblings must be listed
```
